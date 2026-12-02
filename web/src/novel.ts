/**
 * 大文件导入：几百万字的小说不能靠「每次按键都全量扫一遍」来统计字数。
 *
 * 三个要点：
 * 1. 读文件走流式，边读边报进度（FileReader 一次读 8MB 会卡住主线程）；
 * 2. 字数统计挪到空闲时做（requestIdleCallback），并且按 40 万字符分片；
 * 3. 长到一定程度就先给一个估算值，等真的扫完再变成精确值——输入框始终能打字。
 */

/** 超过这个长度，先把文本交给 React，字数稍后补上 */
const DEFER_OVER = 1_000_000
const CHUNK = 400_000

const idle = (fn: () => void): number => {
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number })
    .requestIdleCallback
  if (typeof ric === 'function') return ric(fn, { timeout: 400 })
  return window.setTimeout(fn, 16)
}

const cancelIdle = (handle: number): void => {
  const cic = (window as unknown as { cancelIdleCallback?: (h: number) => void }).cancelIdleCallback
  if (typeof cic === 'function') cic(handle)
  else window.clearTimeout(handle)
}

const yieldToUi = (): Promise<void> =>
  new Promise((resolve) => {
    window.setTimeout(resolve, 0)
  })

/** 非空白字符数（与后端 sourceChars 同口径：去掉所有空白再数）。 */
export function countChars(text: string): number {
  let total = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 0x3000 || code === 0xa0) continue
    total += 1
  }
  return total
}

/** 字节数说人话：6.1 MB / 812 KB。 */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 估算这段文本上传时要多少字节。
 * 中文一字三字节，直接 TextEncoder 跑一遍 600 万字要几十毫秒，
 * 抽样 2 万字符算平均就够了——只用来决定走直传还是 JSON，不需要精确。
 */
export function estimateBytes(text: string): number {
  const sample = text.length <= 20_000 ? text : text.slice(0, 20_000)
  if (sample.length === 0) return 0
  const per = new TextEncoder().encode(sample).length / sample.length
  return Math.round(per * text.length)
}

/**
 * 分片读文件，边读边报进度。8MB 的 txt 大约 40ms 读一块，
 * 每块之间让出事件循环，进度条能真的动、取消键也点得动。
 */
export async function readFileWithProgress(file: File, onProgress?: (pct: number) => void): Promise<string> {
  if (file.size <= 1_500_000 || typeof file.stream !== 'function') {
    onProgress?.(0.05)
    const raw = await file.text()
    onProgress?.(1)
    return raw
  }

  const reader = file.stream().getReader()
  const decoder = new TextDecoder('utf-8')
  const parts: string[] = []
  let loaded = 0
  let lastPct = -1

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    loaded += value.byteLength
    parts.push(decoder.decode(value, { stream: true }))
    const pct = Math.min(0.99, loaded / file.size)
    if (pct - lastPct >= 0.02) {
      lastPct = pct
      onProgress?.(pct)
    }
    await yieldToUi()
  }
  parts.push(decoder.decode())
  onProgress?.(1)
  return parts.join('')
}

/**
 * 大文本的字数：先在空闲时算，算之前先用「按字节估算」的近似值撑住界面。
 * 返回取消函数，文本变了就把上一次的任务撤掉。
 */
export function countCharsLazily(text: string, apply: (chars: number, exact: boolean) => void): () => void {
  if (text.length <= DEFER_OVER) {
    apply(countChars(text), true)
    return () => {}
  }

  // 先给个估值：中文小说 UTF-16 里大多是非空白字符，约等于长度
  apply(Math.round(text.length * 0.97), false)

  let cancelled = false
  const handle = idle(() => {
    if (cancelled) return
    let total = 0
    for (let start = 0; start < text.length; start += CHUNK) {
      total += countChars(text.slice(start, start + CHUNK))
    }
    if (!cancelled) apply(total, true)
  })

  return () => {
    cancelled = true
    cancelIdle(handle)
  }
}
