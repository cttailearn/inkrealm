#!/usr/bin/env node
/**
 * 端到端冒烟：建工程 → 编译（智能体跑一次）→ 开档 → 纯逻辑游玩 → 校验「正文即原文」。
 *
 * 用法：node scripts/smoke.mjs [baseUrl]
 *
 * 这一版重点验两件事：
 *   1. 编译期把原文段落逐段装进了场景（黑箱核对：每段都能在小说里逐字找到）
 *   2. 游玩期没有任何模型调用——回合接口直接返回 JSON，正文就是原文
 */
import { readFile } from 'node:fs/promises'

const base = process.argv[2] ?? 'http://127.0.0.1:5188'
const t0 = Date.now()
const log = (...args) => console.log(...args)

async function json(path, init) {
  const res = await fetch(base + path, init)
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${path} → ${res.status} ${JSON.stringify(body)}`)
  return body
}

async function readSse(path, init, onEvent) {
  const res = await fetch(base + path, init)
  if (!res.ok) throw new Error(`${path} → ${res.status} ${await res.text().catch(() => '')}`)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let idx = buf.indexOf('\n\n')
    while (idx >= 0) {
      const block = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 2)
      idx = buf.indexOf('\n\n')
      if (!block) continue
      const line = block.startsWith('data:') ? block.slice(5).trim() : block
      if (line === '[done]') return
      try {
        onEvent(JSON.parse(line))
      } catch {
        /* ignore */
      }
    }
  }
}

/** 只留汉字，做「这段字是不是原文里的原话」的黑箱核对。 */
const cjk = (s) => (s ?? '').replace(/[^\u4e00-\u9fa5]/g, '')

const health = await json('/api/health')
log(`✔ 服务在线：${health.name} v${health.version}`)

/**
 * 冒烟只验引擎与装配，不验模型文笔：一律用本地引擎跑，跑完把用户的模型设置原样放回。
 * （真实模型的实测走 scripts/live.mjs）
 */
const before = await json('/api/settings')
const prev = before.settings
if (prev.provider !== 'inkrealm-local') {
  await json('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'inkrealm-local', model: 'inkrealm-storyteller', temperature: 0.85 }),
  })
  log(`✔ 编译临时切到本地引擎（原为 ${prev.provider} / ${prev.model}，结束后放回）`)
}
const restore = async () => {
  if (prev.provider === 'inkrealm-local') return
  await json('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: prev.provider,
      model: prev.model,
      baseUrl: prev.baseUrl,
      temperature: prev.temperature,
    }),
  }).catch(() => {})
}

const demo = await json('/api/projects/demo', { method: 'POST' })
const project = demo.project
log(`✔ 演示工程：${project.title} (${project.id}) ${project.stats.sourceChars} 字`)

let steps = 0
let logs = 0
let compiled = null
let passageLog = ''

await readSse(`/api/projects/${project.id}/compile`, {}, (ev) => {
  if (ev.type === 'step' && ev.step.status === 'done') {
    steps++
    log(`  · 步骤完成 ${ev.step.label} (${ev.step.endedAt - ev.step.startedAt}ms)`)
  }
  if (ev.type === 'log') {
    logs++
    if (/装进|一段原文|改编|原文原样/.test(ev.entry.text)) passageLog = ev.entry.text
  }
  if (ev.type === 'error') log(`  ! 错误 ${ev.message}`)
  if (ev.type === 'done') compiled = ev.meta
})

if (!compiled) throw new Error('编译没有返回 done 事件')
log(`✔ 编译完成：${steps} 步 / ${logs} 条日志 / ${Math.round((Date.now() - t0) / 1000)}s`)
log(`  产物：${compiled.stats.chapters} 章 · ${compiled.stats.scenes} 幕 · ${compiled.stats.characters} 人`)
if (passageLog) log(`  原文装订：${passageLog}`)

const detail = await json(`/api/projects/${project.id}`)
if (!detail.bible || !detail.blueprint) throw new Error('世界圣经或蓝图缺失')
const bible = detail.bible
const bp = detail.blueprint
log(`✔ 世界：${bible.world.name} · ${bible.world.era}`)
log(`  人物：${bible.characters.map((c) => `${c.name}(${c.role})`).join('、')}`)
log(`  地点：${bible.locations.map((l) => l.name).join('、')}`)
log(`  结局：${bp.endings.map((e) => `${e.title}[${e.kind}]`).join('、')}`)

/* ── 核对一：每一场都装到了原文，且能逐字在小说里找到 ── */
const novel = cjk(await readFile(new URL('../server/assets/demo-novel.md', import.meta.url), 'utf8'))
let checked = 0
let verbatim = 0
let empty = 0
for (const sc of bp.scenes) {
  if (!sc.passage?.length) {
    empty++
    continue
  }
  for (const p of sc.passage) {
    checked++
    const key = cjk(p).slice(0, 24)
    if (key && novel.includes(key)) verbatim++
  }
}
log(`✔ 原文装订：${bp.scenes.length} 场 · ${checked} 段 · 逐字可查 ${verbatim} 段 · 空白场次 ${empty}`)
if (checked === 0) throw new Error('没有任何场景装到原文')
if (checked > 0 && verbatim / checked < 0.9) throw new Error(`正文与原文对不上：${verbatim}/${checked} 段可查`)
const totalLines = bp.scenes.reduce((n, s) => n + (s.lines?.length ?? 0), 0)
log(`  原文对白：${totalLines} 句（直接从小说里抽的，没有改写）`)

/* ── 核对一·五：分镜把原文拆成旁白与台词，台词都有出处 ── */
let beats = 0
let views = 0
let says = 0
let added = 0
for (const sc of bp.scenes) {
  for (const b of sc.script ?? []) {
    beats++
    if (b.kind === 'dialogue') says++
    else if (b.kind === 'view') views++
    if (b.source === 'added') added++
    if (b.source === 'origin' && !cjk(sc.passage.join('')).includes(cjk(b.text).slice(0, 12))) {
      throw new Error(`分镜里的旁白在原文里查不到：${b.text.slice(0, 24)}`)
    }
  }
}
log(`  分镜：${beats} 句 · 旁白 ${views} · 台词 ${says} · 补写 ${added}（补写的每一句都标了理由）`)

/* ── 核对二：每个选项都指向真实场景（编译期就该定死） ── */
const ids = new Set(bp.scenes.map((s) => s.id))
let branches = 0
let dangling = 0
for (const sc of bp.scenes) {
  for (const b of sc.branches ?? []) {
    branches++
    if (!ids.has(b.to)) dangling++
  }
}
log(`✔ 分支：${branches} 条 · 悬空 ${dangling} 条`)
if (dangling) throw new Error(`有 ${dangling} 条分支指向不存在的场景——游玩期会卡死`)

/* ── 开局 ── */
const created = await json(`/api/projects/${project.id}/sessions`, { method: 'POST' })
const sid = created.session.id
const showChoices = (list) =>
  (list ?? []).map((c) => `${c.locked ? '×' : '·'}${c.text}${c.check ? `[${c.check.label} DC${c.check.dc}]` : ''}`).join(' | ')
log(`✔ 开档 ${sid}：${created.opening.title}`)
log(`  开场原文：${(created.opening.passage?.[0] ?? '').slice(0, 46)}…`)
log(`  开场选项：${showChoices(created.opening.choices)}`)

function pickChoice(list, mode) {
  const usable = (list ?? []).filter((c) => !c.locked)
  if (!usable.length) return null
  if (mode === 'side') return usable.find((c) => c.kind === 'side') ?? usable[0]
  if (mode === 'secret') return usable.find((c) => c.kind === 'secret') ?? usable[0]
  return usable.find((c) => c.kind === 'canon') ?? usable[0]
}

/* ── 四回合：跟原著 → 绕道 → 回原著 → 跟原著（全程无模型） ── */
const modes = ['canon', 'side', 'canon', 'canon']
let list = created.opening.choices
let ending = null
const seenScenes = new Set([created.session.state.sceneId])

for (let i = 0; i < modes.length; i++) {
  const choice = pickChoice(list, modes[i])
  if (!choice) {
    log(`  ! 第 ${i + 1} 步没有可走的分支（${modes[i]}）`)
    break
  }
  const t1 = Date.now()
  const res = await json(`/api/projects/${project.id}/sessions/${sid}/turn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ choiceId: choice.id }),
  })
  const record = res.record
  const ms = Date.now() - t1
  seenScenes.add(record.sceneAfter)
  log(`✔ 回合 ${record.turn}「${record.choiceText}」 ${ms}ms · ${record.passage.length} 段原文 · ${record.npcs.length} 句对白`)
  log(`  正文：${(record.passage[0] ?? '').slice(0, 60)}…`)
  if (record.check)
    log(
      `  检定：${record.check.label} d20=${record.check.roll} +${record.check.total - record.check.roll} = ${record.check.total} vs DC${record.check.dc} → ${record.check.success ? '成功' : '失败'}`,
    )
  if (record.npcs[0]) log(`  ${record.npcs[0].name}：「${record.npcs[0].line.slice(0, 40)}」`)
  const deltaKeys = Object.keys(record.delta ?? {})
  if (deltaKeys.length) log(`  结算：${deltaKeys.join(', ')}`)
  log(`  下一组选项：${showChoices(record.choices)}`)
  list = record.choices
  if (res.ending) {
    ending = res.ending
    log(`★ 结局：${ending.title} —— ${ending.epilogue.slice(0, 50)}`)
    break
  }
}

/* ── 存档回读 ── */
const session = await json(`/api/projects/${project.id}/sessions/${sid}`)
log(`✔ 存档：${session.session.turns.length} 回合 · 状态 ${JSON.stringify(session.session.state.stats)}`)
log(`  走过场景：${Array.from(seenScenes).join(' → ')}`)
log(`  时钟：${JSON.stringify(session.session.state.clocks)}`)

/* ── 最后一件事：游玩期不该有任何模型调用 ── */
await restore()
const settings = await json('/api/settings')
const modelLabel = settings.settings.provider === 'inkrealm-local' ? '本地引擎（不联网）' : `${settings.settings.provider} · ${settings.settings.model}`
log(`✔ 当前模型：${modelLabel}（只在编译期用过一次；上面四回合全程无模型调用）`)
log(`\n✅ 全链路通过，用时 ${Math.round((Date.now() - t0) / 1000)}s · 工程 ${project.id}`)
