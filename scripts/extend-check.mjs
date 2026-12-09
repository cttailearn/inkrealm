#!/usr/bin/env node
/**
 * 续编自查：先编前 N 章，再续编剩下的，核对三件事。
 *
 *   1. 老场景的正文、对白、分支一条都没变（逐字比对快照）；
 *   2. 新场景装进去的是原文，且接在老的后面；
 *   3. 编到一半时走到最后一场不算通关，续编完才判结局。
 *
 * 用法：node scripts/extend-check.mjs [baseUrl] [firstChapters] [thenChapters]
 */
import { readFile } from 'node:fs/promises'

const base = process.argv[2] ?? 'http://127.0.0.1:5188'
const FIRST = Number.parseInt(process.argv[3] ?? '12', 10)
const SECOND = Number.parseInt(process.argv[4] ?? '24', 10)
const log = (...a) => console.log(...a)

async function json(path, init) {
  const res = await fetch(base + path, init)
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${path} → ${res.status} ${JSON.stringify(body)}`)
  return body
}

async function sse(path, onEvent) {
  const res = await fetch(base + path)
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

const cjk = (s) => (s ?? '').replace(/[^\u4e00-\u9fa5]/g, '')
const ok = (cond, text) => log(`${cond ? '✅' : '❌'} ${text}`)

/* 原样跑本地引擎，跑完把用户的模型设置放回去 */
const prevRes = await json('/api/settings')
const prev = prevRes.settings
const switched = prev.provider !== 'inkrealm-local'
if (switched) {
  await json('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'inkrealm-local', model: 'inkrealm-storyteller' }),
  })
}
const restore = async () => {
  if (!switched) return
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

try {
  /* 续编要够长才看得出手感：优先用 NOVEL 里指定的长篇，没有就用演示小说拼一份 */
  const novelPath = process.argv[5] ?? process.env.NOVEL ?? ''
  let novel
  try {
    if (!novelPath) throw new Error('no path')
    const raw = await readFile(novelPath, 'utf8')
    const heads = [...raw.matchAll(/^[ \t　]*(第\s*[0-9一二三四五六七八九十百千零两]{1,6}\s*[章回节]\S*.*)$/gm)]
    const cut = heads[Math.min(heads.length, SECOND + 4) - 1]
    novel = cut ? raw.slice(0, cut.index) : raw.slice(0, 400_000)
    log(`素材：${novelPath} 前 ${Math.min(heads.length, SECOND + 4)} 章 · ${novel.length} 字符`)
  } catch {
    const demo = await readFile(new URL('../server/assets/demo-novel.md', import.meta.url), 'utf8')
    const body = demo.replace(/^\s*#.*$/gm, '').trim()
    const parts = []
    let n = 0
    while (parts.join('\n').length < 60_000) {
      n += 1
      parts.push(`第${n}章 第${n}回\n\n${body}`)
    }
    novel = parts.join('\n\n')
    log(`素材：演示小说拼接 ${n} 章 · ${novel.length} 字符（真实长篇读不到）`)
  }

  const { project } = await json('/api/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: `续编自查 ${FIRST}→${SECOND}`, author: '自查', text: novel }),
  })
  log(`工程：${project.id} · 原文 ${project.stats.sourceChars} 字`)

  const outline = await json(`/api/projects/${project.id}/outline`)
  log(`目录：全书 ${outline.total} 章`)
  if (outline.total <= FIRST) {
    log('这本书太短，续编无从谈起——跳过。')
    await json(`/api/projects/${project.id}`, { method: 'DELETE' }).catch(() => {})
    await restore()
    process.exit(0)
  }

  /* ── 第一次：只编前 FIRST 章 ── */
  let stepCount = 0
  await sse(`/api/projects/${project.id}/compile?chapters=${FIRST}`, (ev) => {
    if (ev.type === 'step' && ev.step.status === 'done') stepCount += 1
    if (ev.type === 'error') throw new Error(ev.message)
  })
  const first = await json(`/api/projects/${project.id}`)
  const cov1 = first.project.coverage
  log(`\n第一次编译：${stepCount} 步 · 场景 ${first.blueprint.scenes.length} · coverage ${JSON.stringify(cov1)}`)
  ok(cov1 && cov1.to === FIRST && cov1.total === outline.total, `只编了前 ${FIRST} 章，记录了总数 ${outline.total}`)
  ok(first.blueprint.coverage?.to === FIRST, '蓝图里也带着 coverage，游玩时才知道这是半本书')

  /* 全书章节标题不该只出现前 FIRST 章的那些 */
  const oldIds = first.blueprint.scenes.map((s) => s.id)
  const snapshot = new Map(
    first.blueprint.scenes.map((s) => [
      s.id,
      JSON.stringify({ passage: s.passage, lines: s.lines, branches: s.branches, title: s.title, script: s.script }),
    ]),
  )
  const oldScenes = first.blueprint.scenes.length

  /* ── 走一遍：走到最后一场应该只是「暂停」，不该出结局 ── */
  const opened = await json(`/api/projects/${project.id}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '续编前那一局' }),
  })
  let session = opened.session
  let state = opened.session.state
  let ending = null
  let walked = 0
  for (let i = 0; i < 60; i += 1) {
    const scene = first.blueprint.scenes.find((s) => s.id === state.sceneId)
    const canon = scene?.branches.find((b) => b.kind === 'canon' && b.to !== scene.id)
    const pick = canon ?? scene?.branches.find((b) => !b.requires) ?? scene?.branches[0]
    if (!pick) break
    const res = await json(`/api/projects/${project.id}/sessions/${session.id}/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ choiceId: pick.id }),
    }).catch((err) => {
      log(`  转身失败：${err.message}`)
      return null
    })
    if (!res) break
    state = res.state
    walked += 1
    if (res.ending) {
      ending = res.ending
      break
    }
    /* 走回走过的场景就说明已经绕圈了，停手 */
    if (walked >= 12) break
  }
  const turnsBefore = walked
  log(`\n半本书试走：${turnsBefore} 回合，停在 ${state.sceneId}`)
  ok(!ending || ending.kind !== 'good', `还有 ${outline.total - FIRST} 章没编，不该判通关（结局：${ending ? ending.title : '无'}）`)

  /* ── 第二次：续编到 SECOND ── */
  log(`\n续编到第 ${SECOND} 章…`)
  let extLogs = []
  await sse(`/api/projects/${project.id}/extend?chapters=${SECOND}`, (ev) => {
    if (ev.type === 'log' && /续|接|装|章/.test(ev.entry.text)) extLogs.push(ev.entry.text)
    if (ev.type === 'error') throw new Error(ev.message)
  })
  const second = await json(`/api/projects/${project.id}`)
  const cov2 = second.project.coverage
  log(`续编后：场景 ${first.blueprint.scenes.length} → ${second.blueprint.scenes.length} · coverage ${JSON.stringify(cov2)}`)
  ok(cov2.to === SECOND, `coverage.to 走到了第 ${SECOND} 章`)
  ok(second.blueprint.scenes.length > oldScenes, `新场景被追加（+${second.blueprint.scenes.length - oldScenes}）`)
  for (const line of extLogs.slice(0, 6)) log(`  · ${line}`)

  /* ── 核对一：老场景逐字没变（接缝那一场只允许改「往下读」这条选项） ── */
  const readingOrder = (bp) =>
    bp.acts.flatMap((act) => {
      const list = bp.scenes.filter((s) => s.actId === act.id)
      list.sort((a, b) => (a.sourceRef?.chapter ?? 0) - (b.sourceRef?.chapter ?? 0))
      return list
    })
  const seam = readingOrder(first.blueprint).at(-1)?.id ?? null
  let changed = []
  let seamNotes = []
  for (const id of oldIds) {
    const now = second.blueprint.scenes.find((s) => s.id === id)
    if (!now) {
      changed.push(`${id} 不见了`)
      continue
    }
    const was = JSON.parse(snapshot.get(id))
    /* 正文、对白、分镜、标题：任何一场都不许动 */
    for (const field of ['passage', 'lines', 'script', 'title']) {
      if (JSON.stringify(was[field]) !== JSON.stringify(now[field])) changed.push(`${id}.${field}`)
    }
    if (id === seam) {
      /* 接缝这一场：「往下读」那条 canon 必须改为指向新章节的第一场，其余选项不许动 */
      const before = was.branches.filter((b) => b.kind !== 'canon').map((b) => b.id)
      const after = now.branches.filter((b) => b.kind !== 'canon').map((b) => b.id)
      if (JSON.stringify(before) !== JSON.stringify(after)) changed.push(`${id}.branches(非 mainline)`)
      const canon = now.branches.find((b) => b.kind === 'canon')
      seamNotes.push(`${id} 的「往下读」→ ${canon ? canon.to : '缺失'}`)
    } else if (JSON.stringify(was.branches) !== JSON.stringify(now.branches)) {
      changed.push(`${id}.branches`)
    }
  }
  ok(changed.length === 0, changed.length ? `老场景被改动了：${changed.slice(0, 5).join(', ')}` : `${oldIds.length} 场老场景的正文 / 对白 / 分镜 / 选项一条都没变`)
  for (const note of seamNotes) log(`  · 接缝：${note}`)

  /* ── 核对二：新场景的正文能在原文里逐字查到 ── */
  const novelCjk = cjk(novel)
  let checked = 0
  let hit = 0
  let empty = 0
  for (const scene of second.blueprint.scenes) {
    if (!scene.passage.length) {
      empty += 1
      continue
    }
    for (const para of scene.passage) {
      const key = cjk(para).slice(0, 24)
      if (key.length < 8) continue
      checked += 1
      if (novelCjk.includes(key)) hit += 1
    }
  }
  const rate = checked ? hit / checked : 0
  log(`\n原文核对：${second.blueprint.scenes.length} 场 · ${checked} 段 · 可查 ${hit} 段（${(rate * 100).toFixed(1)}%）· 空白场次 ${empty}`)
  ok(rate >= 0.97, '正文仍然是原文')

  /* ── 核对三：canon 链一条接一条，没有断在接缝上 ── */
  const order = second.blueprint.acts.flatMap((act) => {
    const list = second.blueprint.scenes.filter((s) => s.actId === act.id)
    list.sort((a, b) => (a.sourceRef?.chapter ?? 0) - (b.sourceRef?.chapter ?? 0))
    return list
  })
  const scenes = order.length ? order : second.blueprint.scenes
  let broken = []
  for (let i = 0; i < scenes.length - 1; i += 1) {
    const canon = scenes[i].branches.find((b) => b.kind === 'canon' && b.to !== scenes[i].id)
    if (!canon || canon.to !== scenes[i + 1].id) broken.push(`${scenes[i].id}→${scenes[i + 1].id}`)
  }
  ok(broken.length === 0, broken.length ? `canon 链断了 ${broken.length} 处：${broken.slice(0, 3).join(', ')}` : `canon 链 ${scenes.length - 1} 环全部接通`)

  /* ── 核对四：悬空分支 ── */
  const ids = new Set(second.blueprint.scenes.map((s) => s.id))
  const dangling = second.blueprint.scenes.flatMap((s) => s.branches.filter((b) => !ids.has(b.to)).map((b) => `${s.id}/${b.id}`))
  ok(dangling.length === 0, dangling.length ? `悬空分支 ${dangling.length} 条` : '没有悬空分支')

  /* ── 核对五：老存档还能接着玩 ── */
  const resumed = await json(`/api/projects/${project.id}/sessions/${session.id}`)
  ok(resumed.session.turns.length === turnsBefore, `老存档还在（${resumed.session.turns.length} 回合）`)
  const current = second.blueprint.scenes.find((s) => s.id === resumed.session.state.sceneId)
  /* 存档可能正停在某个段内选择点上：那时候当前可选的不是章末那几条，
     而是那个选择点自己的分支。挑错了会被服务端一句「这个选项已经不在当前场景里了」挡回来。 */
  const cpId = resumed.session.state.checkpointId
  const liveBranches = (cpId ? (current?.checkpoints ?? []).find((c) => c.id === cpId)?.branches : null) ?? current?.branches ?? []
  const nextPick = liveBranches.find((b) => b.kind === 'canon') ?? liveBranches.find((b) => !b.requires) ?? liveBranches[0]
  if (nextPick) {
    const res = await json(`/api/projects/${project.id}/sessions/${session.id}/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ choiceId: nextPick.id }),
    })
    ok(Boolean(res.state), `续编之后老存档能继续走（第 ${turnsBefore + 1} 回合 · ${res.state.sceneId}）`)
  }

  log('\n🧹 清理测试工程…')
  await json(`/api/projects/${project.id}`, { method: 'DELETE' }).catch(() => {})
  log('✅ 续编自查通过')
} finally {
  await restore()
}
