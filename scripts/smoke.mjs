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

const inputs = process.argv.slice(3)
const turns = inputs.length ? inputs : ['我推开观星台的门，把灯举过头顶', '我问他：那道钟声是谁敲的？']

for (const [i, input] of turns.entries()) {
  const t1 = Date.now()
  let record = null
  let ending = null
  let tokens = 0
  await readSse(
    `/api/projects/${project.id}/sessions/${sid}/turn`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }) },
    (ev) => {
      if (ev.type === 'token') tokens += ev.text.length
      if (ev.type === 'trace') log(`  · ${ev.trace.agent} ${ev.trace.ms}ms ${ev.trace.ok ? 'ok' : 'FAIL'}`)
      if (ev.type === 'error') log(`  ! ${ev.message}`)
      if (ev.type === 'done') {
        record = ev.record
        ending = ev.ending ?? null
      }
    },
  )
  if (!record) throw new Error(`第 ${i + 1} 回合没有返回 done`)
  log(`✔ 回合 ${record.turn}「${input}」 ${Math.round((Date.now() - t1) / 1000)}s · ${record.narration.length} 字 · ${record.npcs.length} 句台词 · ${tokens} 流式字符`)
  log(`  叙事：${record.narration.replace(/\s+/g, ' ').slice(0, 70)}…`)
  if (record.check)
    log(
      `  检定：${record.check.label} d20=${record.check.roll} +${record.check.total - record.check.roll} = ${record.check.total} vs DC${record.check.dc} → ${record.check.success ? '成功' : '失败'}`,
    )
  if (record.npcs[0]) log(`  ${record.npcs[0].name}：「${record.npcs[0].line.slice(0, 40)}」`)
  log(`  选项：${record.choices.map((c) => c.text).join(' | ').slice(0, 90)}`)
  if (ending) log(`★ 结局：${ending.title} —— ${ending.epilogue.slice(0, 50)}`)
}

const session = await json(`/api/projects/${project.id}/sessions/${sid}`)
log(`✔ 存档：${session.session.turns.length} 回合 · 第 ${session.session.state.turn} 回合 · 场景 ${session.session.state.sceneId}`)
log(`  状态：${JSON.stringify(session.session.state.stats)} 时钟 ${JSON.stringify(session.session.state.clocks)}`)
log(`  背包：${session.session.state.inventory.map((i) => i.itemId).join(',') || '空'}`)
log(`\n✅ 全链路通过，用时 ${Math.round((Date.now() - t0) / 1000)}s · 工程 ${project.id}`)
