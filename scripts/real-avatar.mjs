/**
 * 用真实模型编译一本小书，检查两个新智能体的产出是否立得住。
 *
 *   node scripts/real-avatar.mjs [章节数]
 */
const BASE = 'http://127.0.0.1:5188'

const api = async (path, init) => {
  const r = await fetch(BASE + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const t = await r.text()
  if (!r.ok) throw new Error(`${path} → ${r.status} ${t.slice(0, 400)}`)
  return t ? JSON.parse(t) : null
}

const sse = (path, onEvent) =>
  new Promise(async (resolve, reject) => {
    try {
      const res = await fetch(BASE + path)
      if (!res.ok || !res.body) return reject(new Error(`${path} → ${res.status}`))
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let at
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, at)
          buf = buf.slice(at + 2)
          const line = chunk.split('\n').find((l) => l.startsWith('data:'))
          if (!line) continue
          const raw = line.slice(5).trim()
          if (raw === '[done]') continue
          try {
            onEvent(JSON.parse(raw))
          } catch {
            /* 忽略 */
          }
        }
      }
      resolve()
    } catch (e) {
      reject(e)
    }
  })

const settings = await api('/api/settings')
console.log(`模型：${settings.settings.provider} · ${settings.settings.model}`)

for (const p of (await api('/api/projects')).projects) await api(`/api/projects/${p.id}`, { method: 'DELETE' })
const { project } = await api('/api/projects/demo', { method: 'POST' })
console.log(`工程 ${project.id}`)

const t0 = Date.now()
const agents = new Set()
await sse(`/api/projects/${project.id}/compile`, (ev) => {
  if (ev.type === 'step') {
    if (ev.step?.id === 'avatar' || ev.step?.id === 'threads') {
      console.log(`  [${ev.step.id}] ${ev.step.status} ${ev.step.ms ? `${ev.step.ms}ms` : ''}`)
    }
  }
  if (ev.type === 'log') {
    const m = /^([^：]{2,8})：/.exec(ev.text ?? '')
    if (m) agents.add(m[1])
    if (/主角|支线|能力|铸形/.test(ev.text ?? '')) console.log(`  · ${ev.text}`)
  }
  if (ev.type === 'error') console.log(`  ! ${ev.message}`)
})
console.log(`编译 ${((Date.now() - t0) / 1000).toFixed(1)}s · 出过手的智能体：${[...agents].join('、')}`)

const { avatars } = await api(`/api/projects/${project.id}/avatars`)
console.log(`\n═══ 主角 ${avatars.length} 位 ═══`)
for (const o of avatars) {
  console.log(`\n  ${o.name}${o.title ? `（${o.title}）` : ''}`)
  console.log(`    处境：${o.avatar.situation}`)
  console.log(`    想要：${o.avatar.drive}`)
  for (const t of o.talents) console.log(`    · ${t.name}：${t.blurb}`)
  const ids = new Set(o.talents.map((t) => t.id))
  if (ids.size !== o.talents.length) console.log('    ! 同一人身上有重复的能力 id')
}
const allTalents = avatars.flatMap((o) => o.talents.map((t) => t.name))
if (new Set(allTalents).size < allTalents.length) console.log(`\n! 不同主角之间有重名能力：${allTalents.join(' / ')}`)

const { blueprint } = await api(`/api/projects/${project.id}/blueprint`)
const branches = blueprint.scenes.flatMap((s) => s.branches)
const owner = branches.filter((b) => b.requires?.avatar)
const locked = branches.filter((b) => b.requires?.talent)
console.log(`\n═══ 支线 ═══`)
console.log(`  场景 ${blueprint.scenes.length} · 选项 ${branches.length} · 某个人专属 ${owner.length} · 某项能力专属 ${locked.length}`)
const orphan = owner.filter((b) => !avatars.some((o) => o.avatar.id === b.requires.avatar))
if (orphan.length) console.log(`  ! ${orphan.length} 条支线挂在不存在的主角上`)
const tally = new Map()
for (const b of owner) tally.set(b.requires.avatar, (tally.get(b.requires.avatar) ?? 0) + 1)
for (const o of avatars) console.log(`  ${o.name}：专属 ${tally.get(o.avatar.id) ?? 0} 条`)

console.log('\n· 保留工程供人工检查：', project.id)
