/** 与后端通信：普通 JSON + 一条 SSE 流（编译过程） */

export async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url)
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `请求失败（${res.status}）`)
  return body as T
}

async function send<T>(url: string, method: 'POST' | 'PATCH' | 'DELETE', payload?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    ...(method === 'DELETE'
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload ?? {}) }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `请求失败（${res.status}）`)
  return body as T
}

export const postJson = <T,>(url: string, payload?: unknown): Promise<T> => send<T>(url, 'POST', payload)
export const patchJson = <T,>(url: string, payload?: unknown): Promise<T> => send<T>(url, 'PATCH', payload)

/**
 * 大文本直传：正文当原始 body 发，元信息塞 query。
 * 几 MB 的长篇用 JSON 要多转义一层、还要在前端拼一个巨大的字符串，
 * 这里直接发原文，浏览器与 Node 都少做一次拷贝。
 */
export async function postRaw<T>(url: string, text: string): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'text/plain; charset=utf-8' },
    body: text,
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `请求失败（${res.status}）`)
  return body as T
}

export async function del<T = unknown>(url: string): Promise<T> {
  return send<T>(url, 'DELETE')
}

/**
 * 读取一条 SSE 流。服务端每条事件都是单行 data: {json}，
 * 结束时发一条 [done]。
 */
export async function* sseStream(url: string, init?: RequestInit): AsyncGenerator<Record<string, unknown>> {
  const res = await fetch(url, init)
  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => ({}))
    throw new Error((body as { error?: string }).error ?? `请求失败（${res.status}）`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    let index = buffer.indexOf('\n\n')
    while (index >= 0) {
      const block = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 2)
      index = buffer.indexOf('\n\n')
      if (!block) continue
      const line = block.startsWith('data:') ? block.slice(5).trim() : block
      if (line === '[done]') return
      try {
        yield JSON.parse(line) as Record<string, unknown>
      } catch {
        /* 忽略心跳/半截数据 */
      }
    }
  }
}
