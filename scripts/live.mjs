/**
 * 真实小说 + 真实模型的实测脚本
 *
 *   node scripts/live.mjs [--chapters 3] [--novel <path>] [--title 书名] [--adapt "改编要求"]
 *
 * 做的事：配置模型 → 取原文前 N 章建档 → 跑编译（逐步打印耗时与日志）→
 * 校验每一段正文都能在原文里逐字查到 → 连玩若干回合 → 回读存档。
 */

import { readFile } from 'node:fs/promises'
import { appendFileSync, writeFileSync } from 'node:fs'

const BASE_URL = process.env['INKREAL_BASE'] ?? 'http://127.0.0.1:5188'
// 端点与密钥都只从环境变量来：别把任何人的地址和 key 写进仓库
const MODEL_BASE = process.env['MODEL_BASE'] ?? ''
const MODEL_KEY = process.env['MODEL_KEY'] ?? ''
const MODEL_ID = process.env['MODEL_ID'] ?? ''

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const NOVEL = arg('novel', process.env.NOVEL ?? '')
const WANT = Number(arg('chapters', '3'))
const TITLE = arg('title', '九千万亿舔狗金')
const ADAPT = arg('adapt', '')

const cjk = (s) => s.replace(/[^\u4e00-\u9fa5]/g, '')
const clock = () => new Date().toISOString().slice(11, 19)

if (!MODEL_KEY || !MODEL_ID) {
  console.error(
    [
      '这条链路要接真实模型：请先给一个可用的密钥与模型名。',
      '',
      '  MODEL_KEY=sk-...  MODEL_BASE=https://your-endpoint/v1  MODEL_ID=your-model \\',
      '    node scripts/live.mjs --chapters 100 --novel "C:/path/to/novel.txt"',
      '',
      '（地址与密钥只放在环境变量里，不会被写进仓库。MODEL_BASE 留空时用供应商默认地址。）',
    ].join('\n'),
  )
  process.exit(2)
}

async function api(path, init) {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = { raw: text }
  }
  if (!res.ok) throw new Error(`${path} → ${res.status} ${text.slice(0, 300)}`)
  return data
}

async function sse(path) {
  const res = await fetch(`${BASE_URL}${path}`)
  if (!res.ok || !res.body) throw new Error(`${path} → ${res.status}`)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const out = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[done]') return out
        try {
          out.push(JSON.parse(payload))
        } catch {
          /* 忽略空帧 */
        }
      }
    }
  }
  return out
}

function chaptersOf(text, want) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const starts = []
  lines.forEach((line, i) => {
    if (/^[ \t　]*第\s*[0-9一二三四五六七八九十百千零两]{1,6}\s*[章回节幕卷篇]/.test(line)) starts.push(i)
  })
  if (!starts.length) return { text: text.slice(0, 20000), count: 1 }
  const picked = Math.min(want, starts.length)
  const end = picked < starts.length ? starts[picked] : lines.length
  return { text: lines.slice(starts[0], end).join('\n'), count: picked }
}

const main = async () => {
  if (!NOVEL) {
    console.error('请用 --novel <路径> 或环境变量 NOVEL 指定要编译的小说。')
    process.exit(2)
  }
  const raw = await readFile(NOVEL, 'utf8')
  const { text, count } = chaptersOf(raw, WANT)
  console.log(`${clock()} 原文 ${NOVEL}`)
  console.log(`      取前 ${count} 章 · ${cjk(text).length} 汉字 · ${text.length} 字符`)

  await api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({
      provider: 'openai-compatible',
      model: MODEL_ID,
      ...(MODEL_BASE ? { baseUrl: MODEL_BASE } : {}),
      apiKey: MODEL_KEY,
      temperature: 0.85,
    }),
  })
  const s = await api('/api/settings')
  console.log(`      模型：${s.settings.provider} · ${s.settings.model} · ${s.settings.baseUrl} · key ${s.hasKey ? '已配置' : '缺失'}`)

  const created = await api('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ title: `${TITLE}（前${count}章）`, author: '实测', text, adaptation: ADAPT }),
  })
  const id = created.project.id
  console.log(`${clock()} 建档 ${id}`)

  const t0 = Date.now()
  const events = await sse(`/api/projects/${id}/compile`)
  let failed = null
  for (const ev of events) {
    if (ev.type === 'step') {
      const st = ev.step
      if (st.status === 'running') process.stdout.write(`${clock()} · ${st.label} … `)
      if (st.status === 'done') process.stdout.write(`✓ ${st.note}\n`)
      if (st.status === 'error') process.stdout.write(`✗ ${st.note}\n`)
    } else if (ev.type === 'log') {
      const line = ev.entry
      if (line.level !== 'info' || /开始|接入/.test(line.text)) continue
      if (line.level === 'artifact') continue
      console.log(`      ${line.level === 'warn' ? '⚠' : line.level === 'error' ? '✗' : '·'} ${line.text}`)
    } else if (ev.type === 'error') {
      failed = ev.message
    }
  }
  console.log(`${clock()} 编译结束 ${((Date.now() - t0) / 1000).toFixed(1)}s${failed ? ` · 失败：${failed}` : ''}`)
  if (failed) process.exit(1)

  const full = await api(`/api/projects/${id}`)
  const bp = full.blueprint
  const bible = full.bible
  console.log(`\n世界：${bible.world.name} · ${bible.logline}`)
  console.log(`人物：${bible.characters.map((c) => `${c.name}(${c.role})`).join('、')}`)
  console.log(`地点：${bible.locations.map((l) => l.name).join('、') || '（无）'}`)
  console.log(`结构：${bp.acts.length} 幕 · ${bp.scenes.length} 场 · ${bp.endings.length} 结局 · 分支 ${bp.scenes.reduce((n, s) => n + s.branches.length, 0)} 条`)

  const novelCjk = cjk(raw)
  let paras = 0
  let found = 0
  let empty = 0
  for (const scene of bp.scenes) {
    if (!scene.passage.length) empty++
    for (const para of scene.passage) {
      paras++
      const key = cjk(para).slice(0, 24)
      if (key && novelCjk.includes(key)) found++
    }
  }
  console.log(`原文装订：${paras} 段 · 逐字可查 ${found} 段 · 空白场次 ${empty}`)
  console.log(`原文出处：${bp.scenes.map((s) => s.sourceRef?.chapter ?? '-').join(' ')}`)
  console.log(`场次段落数：${bp.scenes.map((s) => s.passage.length).join(' ')}`)

  let dangling = 0
  const ids = new Set(bp.scenes.map((s) => s.id))
  for (const s of bp.scenes) for (const b of s.branches) if (!ids.has(b.to)) dangling++
  console.log(`悬空分支：${dangling}`)

  const sess = await api(`/api/projects/${id}/sessions`, { method: 'POST', body: '{}' })
  const sid = sess.session.id
  console.log(`\n开场：${sess.opening.title} · ${sess.opening.passage.length} 段`)
  for (const c of sess.opening.choices) console.log(`  [${c.kind ?? '-'}] ${c.text}${c.check ? ` · ${c.check.label} DC${c.check.dc}` : ''}`)

  const wanted = arg('turns', 'canon,canon,canon')
  let list = sess.opening.choices
  for (const [i, mode] of wanted.split(',').entries()) {
    const pick =
      list.find((c) => (c.kind ?? 'canon') === mode && !c.locked) ??
      list.find((c) => !c.locked) ??
      list[0]
    if (!pick) break
    const tStart = Date.now()
    const res = await api(`/api/projects/${id}/sessions/${sid}/turn`, {
      method: 'POST',
      body: JSON.stringify({ choiceId: pick.id }),
    })
    const rec = res.record
    console.log(`\n回合 ${i + 1} · ${pick.text} · ${Date.now() - tStart}ms · ${rec.passage.length} 段`)
    console.log(`  ${rec.passage[0]?.slice(0, 60) ?? '（空）'}`)
    if (rec.lines?.length) console.log(`  台词：${rec.lines[0].name}「${rec.lines[0].line.slice(0, 40)}」`)
    if (rec.check) console.log(`  检定：${rec.check.label} d20 ${rec.check.roll} +${rec.check.total - rec.check.roll} = ${rec.check.total} vs DC${rec.check.dc} → ${rec.check.success ? '成功' : '失败'}`)
    console.log(`  选项：${rec.choices.map((c) => c.text).join(' ｜ ')}`)
    list = rec.choices
    if (res.ending) {
      console.log(`  结局：${res.ending.title}`)
      break
    }
  }

  const back = await api(`/api/projects/${id}/sessions/${sid}`)
  console.log(`\n存档：${back.session.turns.length} 回合 · 场景 ${back.session.state.sceneId} · 属性 ${JSON.stringify(back.session.state.stats)}`)
}

main().catch((err) => {
  console.error('✗', err.message)
  process.exit(1)
})
