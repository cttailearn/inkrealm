/**
 * 自动通关：把一局从头玩到尾，一边玩一边核对「忠于原文」与「不给死路」。
 *
 * 这个脚本扮演一个**像样的玩家**：默认顺着原典走（那就是这本书本身的路），
 * 每隔几回合拐一次岔路，专门去踩那些不那么常走的分支。它同时也是一台验收器：
 *
 *   1. 正文必须是原文：每一屏的字都要能在 novel.md 里逐字找到
 *      （「原文变体」改过的句子先按记录还原再比对，那种改写是设计的一部分）；
 *   2. 不许有死路：任何时候要么有能点的选项，要么还能往下读；
 *   3. 不许卡在原地：连着很多回合没有新场景，就是设计把人困住了；
 *   4. 最后要走到结局，而不是靠回合数耗尽。
 *
 * 用法：node scripts/playthrough.mjs <projectId> [最大回合] [--verbose] [--explore=0..9]
 */

import fs from 'node:fs'
import path from 'node:path'

const base = process.env.INKREALM_BASE ?? 'http://127.0.0.1:5188'
const projectId = process.argv[2]
const maxTurns = Number(process.argv[3] ?? 400)
const verbose = process.argv.includes('--verbose')
const exploreArg = process.argv.find((a) => a.startsWith('--explore='))
/* 拐岔路的频率：0 = 一直顺着原典，9 = 几乎每回合都拐 */
const exploreRate = exploreArg ? Math.max(0, Math.min(9, Number(exploreArg.split('=')[1]))) : 3
/* 连着多少回合没见过新场景就算「困住了」 */
const STUCK_TURNS = 24

if (!projectId) {
  console.error('用法：node scripts/playthrough.mjs <projectId> [最大回合] [--verbose] [--explore=0..9]')
  process.exit(2)
}

const j = async (url, init) => {
  const res = await fetch(`${base}${url}`, init)
  const text = await res.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`${url} 返回的不是 JSON（${res.status}）：${text.slice(0, 200)}`)
  }
  if (!res.ok) throw new Error(`${url} → ${res.status}：${body.error ?? text.slice(0, 200)}`)
  return body
}
const post = (url, body) => j(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })

const problems = []
const notes = []
const fail = (m) => {
  problems.push(m)
  console.log(`  ✖ ${m}`)
}

/* ── 底本：磁盘上的 novel.md ──
 * 不能用蓝图里的 passage 当底本，那是自己核对自己：passage 本来就是从小说切出来的。
 * 只有拿原始小说文件比对，才抓得到「编译时把这一句改写了」这类真问题。 */
const project = await j(`/api/projects/${projectId}`)
const blueprint = project.blueprint
const novelPath = path.join('data', 'projects', projectId, 'novel.md')
const source = fs.existsSync(novelPath) ? fs.readFileSync(novelPath, 'utf8') : ''
const flat = source.replace(/\s+/g, '')
const hasSource = flat.length > 0
const totalScenes = blueprint?.scenes?.length ?? 0
console.log(`工程 ${projectId}：原文 ${flat.length} 字，蓝图 ${totalScenes} 场${hasSource ? '' : '（找不到 novel.md，跳过逐字核对）'}`)

const avatars = (await j(`/api/projects/${projectId}/avatars`)).avatars ?? []
const pick = avatars[0]
if (!pick) throw new Error('这本书没有可扮演的人')
const session = await post(`/api/projects/${projectId}/sessions`, {
  title: '自动通关',
  avatarId: pick.avatar.id,
  talentId: pick.avatar.talents[0]?.id,
})
const sid = session.session.id
console.log(`存档 ${sid}：${pick.name} / ${pick.avatar.talents[0]?.name ?? '无能力'}（拐岔路频率 ${exploreRate}/9）`)

/* ── 正文核对 ── */
const seenInVisit = new Set()
let totalChars = 0
let variantParas = 0
let reRead = 0
const seenEver = new Set()

function checkPassage(paras, where, edits) {
  const undo = (text) => {
    let out = text
    for (const e of edits ?? []) {
      if (typeof e?.to === 'string' && typeof e?.from === 'string' && out.includes(e.to)) out = out.split(e.to).join(e.from)
    }
    return out
  }
  for (const raw of paras) {
    totalChars += raw.length
    const p = undo(raw)
    if (p !== raw) variantParas += 1
    const key = p.replace(/\s+/g, '')
    if (hasSource && !flat.includes(key)) fail(`${where} 屏幕上出现了原文里没有的一段：「${p.slice(0, 40)}」`)
    /* 同一次「在场」里重复打印同一段，才是真问题（游标倒着走了） */
    if (key.length > 24) {
      if (seenInVisit.has(key)) fail(`${where} 这一段在同一次阅读里被打印了两遍：「${p.slice(0, 30)}」`)
      seenInVisit.add(key)
      /* 跨场重读不是错：玩家自己选了「回去看看」，当然会再读一遍。只记账。 */
      if (seenEver.has(key)) reRead += 1
      seenEver.add(key)
    }
  }
}

let state = session.session.state
checkPassage(session.opening.passage, '开场')
let choices = session.opening.choices ?? []
let remaining = session.opening.remaining ?? 0

let ending = null
let turns = 0
let reads = 0
const visited = new Map()
visited.set(state.sceneId, 1)
let currentVisit = state.sceneId
let lastNewSceneTurn = 0
let stuckReported = false

const statLine = () => {
  const s = Object.entries(state.stats ?? {}).map(([k, v]) => `${k}=${v}`).join(' ')
  const c = Object.entries(state.clocks ?? {}).map(([k, v]) => `${k}=${v}`).join(' ')
  return `${s}${c ? ` | ${c}` : ''}`
}

/** 像样的玩家怎么选：多数时候顺着原典，偶尔拐一条没走过的岔路。 */
function choose(choices, turn) {
  const usable = choices.filter((c) => !c.locked)
  if (!usable.length) return null
  const canon = usable.find((c) => c.kind === 'canon')
  const side = usable.filter((c) => c.kind !== 'canon')
  /* 前几回合先拐岔路，好让每条路都有人踩；之后就跟着书走，偶尔再拐。 */
  const wantExplore = turn <= side.length || turn % 10 < exploreRate
  if (wantExplore && side.length) return side[(turn * 7) % side.length]
  return canon ?? usable[0]
}

while (!ending && turns < maxTurns) {
  if (!choices.length) {
    if (remaining <= 0) {
      fail(`第 ${turns} 回合后卡死：没有选项，也没有段落可读（场景 ${state.sceneId}）`)
      break
    }
    const r = await post(`/api/projects/${projectId}/sessions/${sid}/read`, {})
    reads++
    state = r.state
    checkPassage(r.passage, `读第 ${reads} 口（${state.sceneId}）`, r.variantEdits)
    choices = r.choices ?? []
    remaining = r.remaining ?? 0
    if (!r.passage.length) {
      fail(`第 ${reads} 口没有读到任何正文，服务器却说还剩 ${remaining} 段`)
      break
    }
    continue
  }

  const choice = choose(choices, turns)
  if (!choice) {
    fail(`第 ${turns} 回合全是锁着的选项：${choices.map((c) => c.text).join(' / ')}`)
    break
  }

  const res = await post(`/api/projects/${projectId}/sessions/${sid}/turn`, { choiceId: choice.id })
  turns++
  const switched = res.state.sceneId !== currentVisit
  if (switched) {
    currentVisit = res.state.sceneId
    seenInVisit.clear()
    visited.set(currentVisit, (visited.get(currentVisit) ?? 0) + 1)
    if (!stuckReported) lastNewSceneTurn = turns
  }
  state = res.state
  checkPassage(res.record.passage, `第 ${turns} 回合（${state.sceneId}）`, res.record.variantEdits)
  ending = res.ending ?? null
  choices = res.record.choices ?? []
  remaining = res.remaining ?? 0

  if (verbose) {
    console.log(
      `[${String(turns).padStart(3)}] ${state.sceneId.padEnd(12)} cp=${(res.checkpoint?.id ?? '-').padEnd(14)} rem=${String(remaining).padStart(3)} 「${choice.text}」 ${statLine()}`,
    )
  }
  if (res.record.sceneAfter && res.record.sceneAfter !== state.sceneId) {
    fail(`第 ${turns} 回合记录里翻到 ${res.record.sceneAfter}，存档却停在 ${state.sceneId}`)
  }
  if (stuckReported) {
    /* 报过一次就够了，不刷屏 */
  } else if (turns - lastNewSceneTurn >= STUCK_TURNS) {
    fail(`从第 ${lastNewSceneTurn} 回合起 ${turns - lastNewSceneTurn} 个回合没有走到新场景，一直困在 ${state.sceneId} 一带`)
    stuckReported = true
  }
}

if (!ending) {
  fail(`跑了 ${turns} 回合（读了 ${reads} 口）还没走到结局`)
}

const save = (await j(`/api/projects/${projectId}/sessions/${sid}`)).session
const kind = ending ? `（${ending.kind}）` : ''
console.log('\n── 结果 ──')
console.log(`回合 ${turns}，读了 ${reads} 口，屏幕上一共 ${totalChars} 字`)
console.log(`走过 ${visited.size}/${totalScenes} 场，其中 ${[...visited.values()].filter((n) => n > 1).length} 场被重访`)
console.log(`结局：${ending ? `${ending.title}${kind}` : '未到达'}`)
console.log(`属性：${statLine()}`)
if (variantParas) console.log(`读过 ${variantParas} 段「原文变体」（换身份读到的另一版，已按记录还原核对）`)
if (reRead) console.log(`跨场重读到 ${reRead} 段原文（玩家自己选的路，不算错）`)

const unvisited = (blueprint?.scenes ?? []).filter((s) => !visited.has(s.id))
if (unvisited.length) {
  notes.push(`这一局有 ${unvisited.length} 场没走到：${unvisited.slice(0, 8).map((s) => s.id).join('、')}${unvisited.length > 8 ? ' …' : ''}`)
}

for (const n of notes) console.log(`\n· ${n}`)

if (problems.length) {
  console.log(`\n✖ ${problems.length} 个问题：`)
  for (const p of problems.slice(0, 30)) console.log(`  - ${p}`)
  if (problems.length > 30) console.log(`  … 另外 ${problems.length - 30} 条`)
  process.exit(1)
}
console.log('\n✔ 通过：正文逐字来自原文，没有死路，走到了结局')
