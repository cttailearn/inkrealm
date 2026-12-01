/** 通用小工具：id、随机、文本处理 */

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'

export function newId(prefix = 'id'): string {
  const t = Date.now().toString(36)
  let r = ''
  for (let i = 0; i < 6; i++) r += ALPHABET[Math.floor(Math.random() * 36)]
  return `${prefix}_${t}${r}`
}

export function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

export function round(n: number, digits = 0): number {
  const p = 10 ** digits
  return Math.round(n * p) / p
}

/** mulberry32 —— 稳定的字符串种子随机数 */
export function seeded(seed: string): () => number {
  let h = 1779033703 ^ seed.length
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353)
    h = (h << 13) | (h >>> 19)
  }
  let a = h >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function pick<T>(arr: readonly T[], rng: () => number): T {
  return arr[Math.floor(rng() * arr.length) % arr.length]!
}

export function shuffle<T>(arr: readonly T[], rng: () => number): T[] {
  const a = arr.slice()
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[a[i], a[j]] = [a[j]!, a[i]!]
  }
  return a
}

export function truncate(s: string, max: number, tail = '…'): string {
  if (!s) return ''
  return s.length <= max ? s : s.slice(0, Math.max(0, max - tail.length)) + tail
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** 统计汉字数量（用于"编译了多少字"这类指标） */
export function cjkCount(s: string): number {
  const m = s.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g)
  return m ? m.length : 0
}

const SENT_END = /[。！？!?…；;]+|\.(?=\s|$)/g

export function splitSentences(text: string): string[] {
  const out: string[] = []
  let last = 0
  for (const m of text.matchAll(SENT_END)) {
    const end = m.index! + m[0].length
    const piece = text.slice(last, end).trim()
    if (piece) out.push(piece)
    last = end
  }
  const tail = text.slice(last).trim()
  if (tail) out.push(tail)
  return out
}

const PARA_END = /[。！？…”」』.!?]+$/

/**
 * 切成自然段。
 *
 * 中文网文几乎都是「一行一段」，但导出的 txt 也常有硬换行（一句被折成两三行），
 * 所以不能只看空行。这里的判据是：上一行以句末标点收尾、或本行以引号开口，
 * 才算新段落；否则认为是同段被折断，拼回去。
 */
export function paragraphs(text: string): string[] {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^[\s　]+/, '').trimEnd())
    .filter((line) => line.trim().length > 0)

  const out: string[] = []
  let buf = ''
  for (const line of lines) {
    if (!buf) {
      buf = line.trim()
      continue
    }
    const startsQuote = /^[“「『"]/.test(line)
    if (PARA_END.test(buf.trim()) || startsQuote) {
      out.push(buf.trim())
      buf = line.trim()
    } else {
      buf += line.trim()
    }
  }
  if (buf.trim()) out.push(buf.trim())
  return out
}

/** 只保留题名里适合做文件名的字符 */
export function slugify(s: string, fallback = 'item'): string {
  const cleaned = s
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 48) || fallback
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}

export function unique<T>(arr: T[]): T[] {
  return Array.from(new Set(arr))
}

export function sum(nums: number[]): number {
  return nums.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0)
}
