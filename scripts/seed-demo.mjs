/** 把书架恢复成「只剩一本已编译好的演示书」的状态。 */
const base = process.argv[2] ?? 'http://127.0.0.1:5188'
const call = async (path, init) => {
  const res = await fetch(base + path, { headers: { 'content-type': 'application/json' }, ...init })
  const text = await res.text()
  return text ? JSON.parse(text.replace(/^\uFEFF/, '')) : null
}

const { projects } = await call('/api/projects')
for (const p of projects) {
  await call(`/api/projects/${p.id}`, { method: 'DELETE' })
  console.log('删除', p.id)
}

const created = await call('/api/projects/demo', { method: 'POST' })
const id = created.project.id
console.log('新建演示工程', id, created.project.title)

const res = await fetch(`${base}/api/projects/${id}/compile`)
const reader = res.body.getReader()
const decoder = new TextDecoder()
let buf = ''
while (true) {
  const { done, value } = await reader.read()
  if (done) break
  buf += decoder.decode(value, { stream: true })
  const chunks = buf.split('\n\n')
  buf = chunks.pop() ?? ''
  for (const chunk of chunks) {
    const data = chunk.replace(/^data:\s*/, '').trim()
    if (!data || data === '[done]') continue
    /* 心跳长这样：`data: : keep`——不是 JSON，跳过就好 */
    if (!data.startsWith('{')) continue
    const ev = JSON.parse(data)
    if (ev.type === 'error') console.log('编译错误:', ev.message)
  }
}

const detail = await call(`/api/projects/${id}`)
console.log('状态:', detail.project.status, '｜场景', detail.project.stats.scenes, '｜人物', detail.project.stats.characters)
console.log('书架:', (await call('/api/projects')).projects.map((p) => `${p.title}(${p.status})`).join(', '))
