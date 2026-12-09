/**
 * 「接着往下读」的黑箱验证。
 *
 * 要证明的事只有一件：长章节不必一口气读完才能做选择——
 * 读一口就停下、停下就能选，而且读这一步不许动任何数值。
 */
const base = process.argv[2] ?? 'http://127.0.0.1:5188'

const call = async (path, init) => {
  const res = await fetch(base + path, { headers: { 'content-type': 'application/json' }, ...init })
  const text = await res.text()
  if (!res.ok) throw new Error(`${path} ${res.status}: ${text.slice(0, 200)}`)
  return text ? JSON.parse(text.replace(/^\uFEFF/, '')) : null
}

const projects = (await call('/api/projects')).projects.filter((p) => p.status === 'ready')
if (!projects.length) throw new Error('书架里没有已编译的书，先跑 pnpm seed')
const project = projects[0]
console.log(`书：${project.title}（${project.stats.chapters} 章 / ${project.stats.scenes} 场）`)

const detail = await call(`/api/projects/${project.id}`)
const blueprint = detail.blueprint
const long = blueprint.scenes
  .filter((s) => (s.checkpoints ?? []).length > 0)
  .sort((a, b) => (b.checkpoints?.length ?? 0) - (a.checkpoints?.length ?? 0))
console.log(`带段内选择点的场次：${long.length} / ${blueprint.scenes.length}`)
for (const s of blueprint.scenes.slice(0, 6)) {
  const cp = s.checkpoints ?? []
  console.log(`  ${s.id} ${s.title}：${s.passage.length} 段，${cp.length} 个选择点${cp.length ? `（第 ${cp.map((c) => c.para + 1).join('/')} 段后）` : ''}`)
}
if (!long.length) {
  console.log('⚠ 这本书没有段内选择点——本地引擎可能没写出 checkpoints，先确认编译日志')
  process.exit(0)
}

/* 开一局，一路点最长的路子，把游标推到选择点上 */
const { session, opening } = await call(`/api/projects/${project.id}/sessions`, { method: 'POST', body: '{}' })
console.log(`\n开场：读到 ${opening.passage.length} 段，剩 ${opening.remaining} 段，${opening.checkpoint ? `停在选择点 ${opening.checkpoint.id}` : '没有段内选择点'}`)

let sid = session.id
let state = opening.state ?? session.state
const before = JSON.stringify({ stats: state.stats, clocks: state.clocks, turn: state.turn })

/* 连着读几口：每读一次都核对「回合数没变、数值没变」 */
let reads = 0
let seenCheckpoint = Boolean(opening.checkpoint)
let last = opening
for (let i = 0; i < 8; i++) {
  if ((last.remaining ?? 0) <= 0) break
  const res = await call(`/api/projects/${project.id}/sessions/${sid}/read`, { method: 'POST', body: '{}' })
  reads += 1
  seenCheckpoint = seenCheckpoint || Boolean(res.checkpoint)
  const after = JSON.stringify({ stats: res.state.stats, clocks: res.state.clocks, turn: res.state.turn })
  if (after !== before) throw new Error(`读第 ${reads} 口动了数值：${before} → ${after}`)
  console.log(
    `  读第 ${reads} 口：${res.passage.length} 段${res.checkpoint ? `，停在 ${res.checkpoint.id}（第 ${res.checkpoint.para + 1} 段后）` : ''}，还剩 ${res.remaining} 段，选项 ${res.choices.length} 条`,
  )
  last = res
  if (res.checkpoint) break
}

if (!seenCheckpoint) throw new Error('整场读完了也没踩到段内选择点')
if (!last.choices?.length) throw new Error('踩到选择点了却没给选项')

/* 选一条，确认能接着玩下去。
   挑哪条不重要，重要的是「这一条该不该算一回合」得照引擎的规矩来：
   留在本场、不检定、不给数值的那条是翻页；其余（挥拳、追问、掏钱）都是抉择。 */
const pick = last.choices.find((c) => !c.locked) ?? last.choices[0]
const pickedBranch = blueprint.scenes
  .flatMap((s) => [...(s.branches ?? []), ...(s.checkpoints ?? []).flatMap((cp) => cp.branches ?? [])])
  .find((b) => b.id === pick.id)
const turn = await call(`/api/projects/${project.id}/sessions/${sid}/turn`, {
  method: 'POST',
  body: JSON.stringify({ choiceId: pick.id }),
})
console.log(`\n选了「${pick.text}」→ 回合 ${turn.state.turn}，${turn.record.passage.length} 段，选项 ${turn.record.choices.length} 条`)
/* 「先读下去」只是接着读，不该被算成一回合；真正的抉择才推进回合数。
   判据和引擎一致：留本场 + 无检定 + 无 effects/failEffects 才是翻页。 */
const staying = turn.record.sceneBefore === turn.record.sceneAfter
const pureReading = Boolean(pickedBranch) && staying && !pickedBranch.check && !pickedBranch.effects && !pickedBranch.failEffects
const expected = pureReading ? 0 : 1
if (turn.state.turn !== expected) {
  throw new Error(
    `回合数不对：${pureReading ? '翻页' : '抉择'}（留在本场=${staying}，有检定=${Boolean(pickedBranch?.check)}，有 effects=${Boolean(pickedBranch?.effects || pickedBranch?.failEffects)}），期望 ${expected}，实际 ${turn.state.turn}`,
  )
}
console.log(`\n✅ 读了 ${reads} 口都没消耗回合、没动数值；选择点上有选项可点，选完正常往下走。`)
console.log(
  `   这一条是「${pureReading ? '翻页' : '抉择'}」：${pureReading ? '回合仍是 0' : '回合进到 1'}——翻页不算行动，抉择才作数。`,
)
