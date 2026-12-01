#!/usr/bin/env node
/**
 * 端到端冒烟：建工程 → 编译 → 开档 → 走两回合 → 校验存档落盘。
 * 用法：node scripts/smoke.mjs [baseUrl]
 */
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

const health = await json('/api/health')
log(`✔ 服务在线：${health.name} v${health.version}`)

const demo = await json('/api/projects/demo', { method: 'POST' })
const project = demo.project
log(`✔ 演示工程：${project.title} (${project.id}) ${project.stats.sourceChars} 字`)

let steps = 0
let logs = 0
let lastArtifact = ''
let compiled = null
const counts = new Map()

await readSse(`/api/projects/${project.id}/compile`, {}, (ev) => {
  counts.set(ev.type, (counts.get(ev.type) ?? 0) + 1)
  if (ev.type === 'step' && ev.step.status === 'done') {
    steps++
    log(`  · 步骤完成 ${ev.step.label} (${ev.step.endedAt - ev.step.startedAt}ms)`)
  }
  if (ev.type === 'log') {
    logs++
    if (ev.entry.level === 'artifact') lastArtifact = ev.entry.text
  }
  if (ev.type === 'error') log(`  ! 错误 ${ev.message}`)
  if (ev.type === 'done') compiled = ev.meta
})

if (!compiled) throw new Error('编译没有返回 done 事件')
log(`✔ 编译完成：${steps} 步 / ${logs} 条日志 / ${Math.round((Date.now() - t0) / 1000)}s`)
log(`  产物：${compiled.stats.chapters} 章 · ${compiled.stats.scenes} 幕 · ${compiled.stats.characters} 人`)
if (lastArtifact) log(`  最后一条产物日志：${lastArtifact}`)

const detail = await json(`/api/projects/${project.id}`)
if (!detail.bible || !detail.blueprint) throw new Error('世界圣经或蓝图缺失')
const bible = detail.bible
const bp = detail.blueprint
log(`✔ 世界：${bible.world.name} · ${bible.world.era}`)
log(`  人物：${bible.characters.map((c) => `${c.name}(${c.role})`).join('、')}`)
log(`  地点：${bible.locations.map((l) => l.name).join('、')}`)
log(`  结局：${bp.endings.map((e) => `${e.title}[${e.kind}]`).join('、')}`)
log(`  开场：${bp.opening.situation.slice(0, 40)}…`)

const created = await json(`/api/projects/${project.id}/sessions`, { method: 'POST' })
const sid = created.session.id
log(`✔ 开档 ${sid}：${created.opening.title} @ ${created.opening.locationId}`)
const showChoices = (list) =>
  list.map((c) => `${c.locked ? '×' : '·'}${c.text}${c.check ? `[${c.check.label} DC${c.check.dc}]` : ''}`).join(' | ')
log(`  开场选项：${showChoices(created.opening.choices ?? [])}`)

const freeInputs = process.argv.slice(3)
/** 优先选某一类分支：canon 跟原著、fresh 走原著没写的岔路、secret 探隐秘 */
function pickChoice(list, mode) {
  const usable = (list ?? []).filter((c) => !c.locked)
  if (!usable.length) return null
  if (mode === 'fresh') return usable.find((c) => c.fresh) ?? null
  if (mode === 'secret') return usable.find((c) => c.kind === 'secret') ?? null
  return usable.find((c) => c.kind === 'canon') ?? usable[0]
}

// 默认走四步：跟原著 → 岔出去（现场写一场）→ 回原著 → 跟原著
const modes = ['canon', 'fresh', 'canon', 'canon']
let list = created.opening.choices ?? []

for (let i = 0; i < (freeInputs.length || modes.length); i++) {
  const choice = freeInputs.length ? null : pickChoice(list, modes[i])
  if (!freeInputs.length && !choice) {
    log(`  ! 第 ${i + 1} 步没有可选分支（${modes[i]}），跳过`)
    continue
  }
  const action = choice ? choice.text : freeInputs[i]
  const body = choice ? { choiceId: choice.id, input: choice.text } : { input: action }
  const t1 = Date.now()
  let record = null
  let ending = null
  let tokens = 0
  let fresh = false
  await readSse(
    `/api/projects/${project.id}/sessions/${sid}/turn`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    (ev) => {
      if (ev.type === 'token') tokens += ev.text.length
      if (ev.type === 'scene' && ev.fresh) fresh = true
      if (ev.type === 'trace') log(`  · ${ev.trace.agent} ${ev.trace.ms}ms ${ev.trace.ok ? 'ok' : 'FAIL'}`)
      if (ev.type === 'error') log(`  ! ${ev.message}`)
      if (ev.type === 'done') {
        record = ev.record
        ending = ev.ending ?? null
      }
    },
  )
  if (!record) throw new Error(`第 ${i + 1} 回合没有返回 done`)
  log(
    `✔ 回合 ${record.turn}${record.branchId ? `[${record.branchId}]` : ''}「${action}」 ${Math.round((Date.now() - t1) / 1000)}s · ${record.narration.length} 字 · ${record.npcs.length} 句台词 · ${tokens} 流式字符${fresh ? ' · 新场景' : ''}`,
  )
  log(`  叙事：${record.narration.replace(/\s+/g, ' ').slice(0, 70)}…`)
  if (record.check)
    log(
      `  检定：${record.check.label} d20=${record.check.roll} +${record.check.total - record.check.roll} = ${record.check.total} vs DC${record.check.dc} → ${record.check.success ? '成功' : '失败'}`,
    )
  if (record.npcs[0]) log(`  ${record.npcs[0].name}：「${record.npcs[0].line.slice(0, 40)}」`)
  if (record.canon) {
    log(`  原典：忠实度 ${record.canon.fidelity} ${record.canon.ok ? '✓' : '×'} ${record.canon.note}`)
    if (record.canon.issues?.length) log(`  ! 出入：${record.canon.issues.join(' / ')}`)
  }
  log(`  下一组选项：${showChoices(record.choices)}`)
  list = record.choices
  if (ending) {
    log(`★ 结局：${ending.title} —— ${ending.epilogue.slice(0, 50)}`)
    break
  }
}

const session = await json(`/api/projects/${project.id}/sessions/${sid}`)
log(`✔ 存档：${session.session.turns.length} 回合 · 第 ${session.session.state.turn} 回合 · 场景 ${session.session.state.sceneId}`)
log(`  状态：${JSON.stringify(session.session.state.stats)} 时钟 ${JSON.stringify(session.session.state.clocks)}`)
log(`  背包：${session.session.state.inventory.map((i) => i.itemId).join(',') || '空'}`)
const finalDetail = await json(`/api/projects/${project.id}`)
const scenes = finalDetail.blueprint.scenes
log(`  场景表：${scenes.length} 场（其中现写岔路 ${scenes.filter((s) => /^scene_x/.test(s.id)).length} 场）`)
log(`  已复现原典事件：${Object.entries(session.session.state.covered).map(([k, v]) => `${k}:${v.length}`).join(' ') || '无'}`)
log(`\n✅ 全链路通过，用时 ${Math.round((Date.now() - t0) / 1000)}s · 工程 ${project.id}`)
