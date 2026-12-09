/** 看一眼编译跑到哪一步了。用法：node scripts/compile-status.mjs [projectId] */
const base = process.env['INKREAL_BASE'] ?? 'http://127.0.0.1:5188'

const get = async (p) => {
  const res = await fetch(base + p)
  return res.json()
}

const projects = (await get('/api/projects')).projects
const wanted = process.argv[2]
const list = wanted ? projects.filter((p) => p.id === wanted) : projects.filter((p) => p.status === 'compiling' || p.status === 'ready')
if (!list.length) {
  console.log('没有匹配的工程')
  process.exit(0)
}

for (const p of list) {
  console.log(`\n${p.title} · ${p.id} · ${p.status}`)
  const detail = await get(`/api/projects/${p.id}`)
  const steps = detail.project.steps ?? []
  for (const s of steps) {
    const mark = s.status === 'done' ? '✓' : s.status === 'error' ? '✗' : s.status === 'running' ? '…' : '·'
    const ms = typeof s.ms === 'number' ? ` ${(s.ms / 1000).toFixed(1)}s` : ''
    console.log(`  ${mark} ${s.id.padEnd(12)} ${s.label ?? ''}${ms}${s.note ? ` — ${s.note}` : ''}`)
  }
  console.log(`  进度 ${Math.round((steps.filter((s) => s.status === 'done').length / Math.max(1, steps.length)) * 100)}%`)
}
