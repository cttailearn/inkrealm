/**
 * 断点续编的黑箱验证。
 *
 * 要证明的事：编译跑到一半断掉之后，再点一次「接着编」，
 * 已经编好的卷一条都不重跑——只有这样才能把几十分钟的工作救回来。
 *
 *   node scripts/resume-check.mjs [projectId]
 */

const BASE = process.env.INKREAL_BASE ?? 'http://127.0.0.1:5188'

const call = async (path, init) => {
  const res = await fetch(BASE + path, { headers: { 'content-type': 'application/json' }, ...init })
  const text = await res.text()
  if (!res.ok) throw new Error(`${path} ${res.status}: ${text.slice(0, 300)}`)
  return text ? JSON.parse(text.replace(/^\uFEFF/, '')) : null
}

const id = process.argv[2] ?? (await call('/api/projects')).projects.find((p) => p.status === 'error' && p.resumable)?.id
if (!id) throw new Error('没有可续编的工程：先跑一次会被中断的编译，或者显式给一个 projectId')

const before = (await call(`/api/projects/${id}`)).project
console.log(`工程：${before.title}`)
console.log(`  状态 ${before.status} · 可续编 ${before.resumable} · 断点章数 ${before.resumeChapters ?? '（无）'}`)
if (!before.resumable) throw new Error('这个工程没有可用断点，验证不了续编')

/* 记录续编前的断点，续编后逐项比对：只许变多，不许变少 */
const { readFile } = await import('node:fs/promises')
const cpPath = `data/projects/${id}/checkpoint.json`
const cpBefore = JSON.parse(await readFile(cpPath, 'utf8'))
const volsBefore = Object.keys(cpBefore.level ?? {})
const laterBefore = Object.keys(cpBefore.later ?? {})
console.log(`  断点里已有 ${volsBefore.length} 卷、${laterBefore.length} 个后段步骤`)

/* 走一遍编译流，把事件收下来 */
const res = await fetch(`${BASE}/api/projects/${id}/compile`)
if (!res.ok || !res.body) throw new Error(`compile ${res.status}`)
const reader = res.body.getReader()
const decoder = new TextDecoder()
let buf = ''
const events = []
for (;;) {
  const { done, value } = await reader.read()
  if (done) break
  buf += decoder.decode(value, { stream: true })
  let i
  while ((i = buf.indexOf('\n\n')) >= 0) {
    const chunk = buf.slice(0, i)
    buf = buf.slice(i + 2)
    for (const line of chunk.split('\n')) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[done]') continue
      try {
        events.push(JSON.parse(payload))
      } catch {
        /* 心跳 */
      }
    }
  }
}

const resumed = events.find((e) => e.type === 'resume')
const failed = events.find((e) => e.type === 'error')
const reusedVols = resumed ? resumed.reused.filter((k) => k === 'level').length : 0
console.log(`\n续编事件：resume ${resumed ? `复用了 ${resumed.reused.join('、')}` : '（没有）'}`)
console.log(`  失败：${failed ? failed.message.slice(0, 120) : '无'}`)

const cpAfter = JSON.parse(await readFile(cpPath, 'utf8'))
const volsAfter = Object.keys(cpAfter.level ?? {})
const lost = volsBefore.filter((v) => !volsAfter.includes(v))
const gained = volsAfter.filter((v) => !volsBefore.includes(v))

console.log(`\n断点卷数：${volsBefore.length} → ${volsAfter.length}（新增 ${gained.length}）`)
if (lost.length) throw new Error(`续编弄丢了 ${lost.length} 卷：${lost.join('、')}`)

const after = (await call(`/api/projects/${id}`)).project
console.log(`工程状态：${after.status} · 覆盖第 1–${after.coverage?.to ?? '?'} 章 / 共 ${after.coverage?.total ?? '?'} 章`)
if (after.status === 'ready') {
  console.log(`  场景 ${after.stats.scenes} 场 · 人物 ${after.stats.characters} 个`)
}

if (resumed && reusedVols) console.log(`\n✅ 断点被复用：${volsBefore.length} 卷一条都没重跑`)
else if (resumed) console.log(`\n✅ 续编走了断点（复用了 ${resumed.reused.join('、')}）`)
else console.log('\n⚠ 这次没有复用断点——要么断点被判失效，要么本来就是从头编')

if (after.status === 'ready') {
  const bp = (await call(`/api/projects/${id}`)).blueprint
  const ids = new Set(bp.scenes.map((s) => s.id))
  let dangling = 0
  for (const s of bp.scenes) for (const b of s.branches) if (!ids.has(b.to)) dangling++
  const paras = bp.scenes.reduce((n, s) => n + s.passage.length, 0)
  const cramped = bp.scenes.filter((s) => !s.passage.length).length
  console.log(`蓝图：${bp.scenes.length} 场 · ${paras} 段原文 · 悬空分支 ${dangling} · 空场 ${cramped}`)
  if (dangling) throw new Error(`有 ${dangling} 条分支指向不存在的场景`)
  if (cramped) throw new Error(`有 ${cramped} 场没有任何原文`)
}
