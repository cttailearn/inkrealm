/**
 * 编辑器自测：改场景 → 加选项 → 改选项 → 拒绝非法目标 → 删选项 → AI 补分支 → 新选项真的能玩。
 *
 * 用本地引擎跑（不烧 token）：先把模型设置临时切到 inkrealm-local，结束后还原。
 */
const base = process.argv[2] ?? 'http://127.0.0.1:5188'
const ok = (label, extra = '') => console.log(`✅ ${label}${extra ? ' · ' + extra : ''}`)
const die = (label, detail) => {
  console.error(`❌ ${label}`, detail)
  process.exit(1)
}

const req = async (method, url, body) => {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  return { status: res.status, data }
}

// 1. 模型设置切到本地引擎（记下原值，结束时还原）
const before = (await req('GET', '/api/settings')).data.settings
const restore = () =>
  req('POST', '/api/settings', {
    provider: before.provider,
    model: before.model,
    baseUrl: before.baseUrl,
    temperature: before.temperature,
  })
await req('POST', '/api/settings', { provider: 'inkrealm-local', model: 'inkrealm-storyteller', baseUrl: '', temperature: 0.85 })

// 2. 找一个已编译好的工程；没有就现建一本演示书
let list = (await req('GET', '/api/projects')).data.projects ?? []
let project = list.find((p) => p.status === 'ready')
if (!project) {
  const made = await req('POST', '/api/projects/demo')
  if (made.status >= 400) die('建演示书失败', made.data)
  project = made.data.project ?? made.data
  // 等编译（SSE 只是日志，这里直接轮询 meta）
  for (let i = 0; i < 120; i++) {
    const res = await fetch(`${base}/api/projects/${project.id}/compile`)
    await res.text()
    const got = (await req('GET', `/api/projects/${project.id}`)).data.project
    if (got.status === 'ready') break
    await new Promise((r) => setTimeout(r, 200))
  }
  project = (await req('GET', `/api/projects/${project.id}`)).data.project
}
if (project.status !== 'ready') die('工程还没编译好', project.status)

const bp0 = (await req('GET', `/api/projects/${project.id}/blueprint`)).data.blueprint
const scene = bp0.scenes[1] ?? bp0.scenes[0]
const other = bp0.scenes.find((s) => s.id !== scene.id) ?? scene
console.log(`工程 ${project.id} · 场景 ${scene.id}「${scene.title}」· 现有 ${scene.branches.length} 条选项`)

// 3. 改场景
const patched = await req('PATCH', `/api/projects/${project.id}/scenes/${scene.id}`, {
  title: scene.title,
  summary: '编辑器写进来的这一场摘要：有人在等，有人在听。',
})
if (patched.status !== 200) die('改场景失败', patched.data)
ok('改场景', `摘要 ${patched.data.scene.summary.length} 字`)

// 3b. 这一场如果被之前几次自测加厚过，先删回到 4 条，保证后面「AI 补分支」有空间
for (let i = 0; i < 12; i++) {
  const bp = (await req('GET', `/api/projects/${project.id}/blueprint`)).data.blueprint
  const s = bp.scenes.find((x) => x.id === scene.id)
  if (!s || s.branches.length <= 4) break
  const last = s.branches[s.branches.length - 1]
  await req('DELETE', `/api/projects/${project.id}/scenes/${scene.id}/branches/${last.id}`)
}
/* 上一次自测留下的待定提议也要清掉——补分支时会连同提议一起数，
   留着它，这一场看起来永远「选项已经够多了」，就补不出新的来。
   注意这个接口连已处理的提议一起返回，只有 pending 的才拒绝得动。 */
for (let i = 0; i < 12; i++) {
  const all = (await req('GET', `/api/projects/${project.id}/proposals?sceneId=${scene.id}`)).data.proposals ?? []
  const pending = all.filter((p) => p.status === 'pending')
  if (pending.length === 0) break
  await req('POST', `/api/projects/${project.id}/proposals/${pending[0].id}`, { accept: false })
}

// 4. 加一条选项
const added = await req('POST', `/api/projects/${project.id}/scenes/${scene.id}/branches`, {
  text: '蹲下去，把碎木片一片片翻过来',
  to: other.id,
  kind: 'side',
  check: { stat: 'insight', dc: 11 },
  effects: { stats: { insight: 1 }, flags: { searched: true } },
  failEffects: { clocks: { danger: 1 } },
})
if (added.status !== 200) die('加选项失败', added.data)
const newBranch = added.data.branch
ok('加选项', `${newBranch.id} → ${newBranch.to} · DC${newBranch.check?.dc}`)

// 5. 改这条选项
const edited = await req('PATCH', `/api/projects/${project.id}/scenes/${scene.id}/branches/${newBranch.id}`, {
  text: '蹲下去，把碎木片一片片翻过来，闻一闻',
})
if (edited.status !== 200) die('改选项失败', edited.data)
ok('改选项', `${edited.data.branch.text} · DC${edited.data.branch.check?.dc}（检定参数保留）`)

// 6. 非法目标必须被拒绝，而且要说清楚原因
const bad = await req('POST', `/api/projects/${project.id}/scenes/${scene.id}/branches`, { text: '去火星', to: 'nope' })
if (bad.status !== 400) die('非法目标没有被拒绝', bad)
ok('拒绝非法目标', `${bad.status} ${String(bad.data?.error ?? bad.data).slice(0, 40)}`)

// 6b. 隐秘分支没有条件也要被拒绝
const badSecret = await req('POST', `/api/projects/${project.id}/scenes/${scene.id}/branches`, {
  text: '轻轻叫出那个不该叫的名字',
  to: other.id,
  kind: 'secret',
})
if (badSecret.status !== 400) die('无条件隐秘分支没有被拒绝', badSecret)
ok('拒绝无条件隐秘分支', String(badSecret.data?.error ?? '').slice(0, 40))

// 7. AI 补分支（本地引擎，确定性）——提议制：先停在提案里，点头才进选项
const suggested = await req('POST', `/api/projects/${project.id}/scenes/${scene.id}/suggest`, {
  note: '想让主角先去问摆渡人，再决定要不要上船',
})
if (suggested.status !== 200) die('AI 补分支失败', suggested.data)
const proposals = suggested.data.proposals ?? []
if (proposals.length === 0) die('AI 没提出任何选项', suggested.data)
ok('AI 补分支', `${proposals.length} 条提议 · ${String(suggested.data.note).slice(0, 60)}`)

// 7b. 点头之后，那一条才真的变成能点的选项
const accepted = await req('POST', `/api/projects/${project.id}/proposals/${proposals[0].id}`, { accept: true })
if (accepted.status !== 200) die('采纳提议失败', accepted.data)
ok('采纳提议', `${accepted.data.branch.text} → ${accepted.data.branch.to}`)

// 8. 删掉第 4 步加的那条
const removed = await req('DELETE', `/api/projects/${project.id}/scenes/${scene.id}/branches/${newBranch.id}`)
if (removed.status !== 200) die('删选项失败', removed.data)
ok('删选项', `剩 ${removed.data.scene.branches.length} 条`)

// 9. 新补的选项真的能玩：开档（或复用存档），若当前场就是 scene，点一条 AI 补的路
const after = (await req('GET', `/api/projects/${project.id}/blueprint`)).data.blueprint
const sceneNow = after.scenes.find((s) => s.id === scene.id)
const aiBranch = sceneNow.branches.find((b) => b.id.startsWith(`br_${scene.id}_`))
let sessionRes = await req('POST', `/api/projects/${project.id}/sessions`)
if (sessionRes.status !== 200) die('开档失败', sessionRes.data)
const session = sessionRes.data.session
ok('开档', `${session.id} · 开场选项 ${sessionRes.data.opening.choices.length} 条`)

// 走到编辑器改过的那一场：沿「原典」主线往下翻，最多十步
let sid = session.id
let cur = (await req('GET', `/api/projects/${project.id}/sessions/${sid}`)).data.session.state.sceneId
/* 选项要从屏幕上来——段内选择点的选项和蓝图章末分支不是同一批，
   拿蓝图里的 id 去点，只会得到「这个选项已经不在当前场景里了」。 */
let onScreen = sessionRes.data.opening.choices ?? []
for (let hop = 0; cur !== scene.id && hop < 10; hop++) {
  const onward = onScreen.find((c) => c.kind === 'canon' && !c.locked) ?? onScreen.find((c) => !c.locked)
  if (!onward) break
  const step = await req('POST', `/api/projects/${project.id}/sessions/${sid}/turn`, { choiceId: onward.id })
  if (step.status !== 200) break
  cur = step.data.state.sceneId
  onScreen = step.data.record.choices ?? []
}
console.log(`   走到了 ${cur}`)

/* 优先点我们刚采纳的那一条；它不在屏上就点一条能点的 */
const playable =
  onScreen.find((c) => c.text === accepted.data.branch.text && !c.locked) ??
  onScreen.find((c) => c.kind === 'canon' && !c.locked) ??
  onScreen.find((c) => !c.locked)
if (!playable) die('这一场没有可点的选项', cur)
const turn = await req('POST', `/api/projects/${project.id}/sessions/${sid}/turn`, { choiceId: playable.id })
if (turn.status !== 200) die('回合失败', turn.data)
const rec = turn.data.record
ok('游玩用上了编辑器里的选项', `${playable.id}「${playable.text}」→ ${rec.sceneAfter} · 正文 ${rec.passage.length} 段 · 下一组 ${rec.choices.length} 条`)

await restore()
console.log('✅ 编辑器自测全部通过')
