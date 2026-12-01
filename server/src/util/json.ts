/**
 * 宽容 JSON 解析。
 * 模型偶尔会输出「三引号 + 说明文字 + 尾逗号 + 中文引号」的混合体，
 * 这里逐级降级修复，尽量把它救回来，救不回来再抛给上层重试。
 */

export function extractBalanced(text: string, open = '{', close = '}'): string | undefined {
  const start = text.indexOf(open)
  if (start < 0) return undefined
  let depth = 0
  let inStr = false
  let quote = ''
  let esc = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === quote) inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      quote = ch
      continue
    }
    if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return undefined
}

function stripFences(raw: string): string {
  let s = raw.trim()
  const fence = /```(?:json|JSON|ts|js)?\s*([\s\S]*?)```/
  const m = s.match(fence)
  if (m) s = m[1]!.trim()
  return s
}

/** 去掉对象/数组末尾的多余逗号 */
function dropTrailingCommas(s: string): string {
  return s.replace(/,\s*([}\]])/g, '$1')
}

/** 单引号转双引号（只处理"键/值"外层的单引号，粗略但够用） */
function normalizeQuotes(s: string): string {
  return s
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/'([^'\\]*)'(?=\s*[:,\]}])/g, (_m, inner: string) => `"${inner.replace(/"/g, '\\"')}"`)
    .replace(/([{,]\s*)'([^'\\]*?)'(\s*:)/g, (_m, a: string, k: string, b: string) => `${a}"${k}"${b}`)
}

/** 无引号的键名加引号 */
function quoteKeys(s: string): string {
  return s.replace(/([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g, (_m, a: string, k: string, b: string) => `${a}"${k}"${b}`)
}

/** 字符串内部未转义的换行 */
function escapeInnerNewlines(s: string): string {
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (inStr) {
      if (esc) {
        out += ch
        esc = false
        continue
      }
      if (ch === '\\') {
        out += ch
        esc = true
        continue
      }
      if (ch === '"') {
        inStr = false
        out += ch
        continue
      }
      if (ch === '\n') {
        out += '\\n'
        continue
      }
      if (ch === '\r') continue
      if (ch === '\t') {
        out += '\\t'
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') inStr = true
    out += ch
  }
  return out
}

const REPAIRS: ((s: string) => string)[] = [
  (s) => s,
  dropTrailingCommas,
  normalizeQuotes,
  quoteKeys,
  escapeInnerNewlines,
]

/**
 * 模型输出被 maxTokens 截断时，补上未闭合的引号/括号，
 * 并把末尾写了一半的键值丢掉，尽量保住已经生成的前缀。
 */
export function closeTruncated(input: string): string {
  let s = input.trim()
  if (!s) return s
  // 末尾是 `,"key":` 这种"有键没值"的半截，直接砍掉
  s = s.replace(/,\s*"[^"]*"\s*:\s*$/, '').replace(/,\s*$/, '')

  const stack: string[] = []
  let inStr = false
  let strStart = -1
  let esc = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      strStart = i
      continue
    }
    if (ch === '{') stack.push('}')
    else if (ch === '[') stack.push(']')
    else if (ch === '}' || ch === ']') stack.pop()
  }

  let out = s
  if (inStr) {
    // 停在半截字符串上：如果这个字符串是紧跟在逗号/冒号后的键或值，整段砍掉；否则补引号
    const before = out.slice(0, strStart).trimEnd()
    if (before.endsWith(',') || before.endsWith(':')) out = before.replace(/,$/, '')
    else out += '"'
  }
  if (/:\s*$/.test(out)) out += 'null'
  out = out.replace(/,\s*$/, '')
  while (stack.length) out += stack.pop()!
  return out
}

export function tryParse<T = unknown>(s: string): T | undefined {
  try {
    return JSON.parse(s) as T
  } catch {
    return undefined
  }
}

/**
 * 从任意文本里解析出 JSON。优先对象，其次数组。
 */
export function parseJsonLoose<T = unknown>(raw: string): T | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  let s = stripFences(raw)

  const direct = tryParse<T>(s)
  if (direct !== undefined) return direct

  // 逐步修复
  let candidate = s
  for (const repair of REPAIRS) {
    candidate = repair(candidate)
  }
  // 交替修复两轮，覆盖"先去逗号再去换行"这类组合
  for (let round = 0; round < 2; round++) {
    for (const repair of REPAIRS) {
      candidate = repair(candidate)
      const parsed = tryParse<T>(candidate)
      if (parsed !== undefined) return parsed
    }
  }

  // 退一步：抓最外层的平衡块
  for (const [o, c] of [
    ['{', '}'],
    ['[', ']'],
  ] as const) {
    const block = extractBalanced(s, o, c)
    if (!block) continue
    let fixed = block
    for (const repair of REPAIRS) fixed = repair(fixed)
    const parsed = tryParse<T>(fixed)
    if (parsed !== undefined) return parsed
  }

  // 最暴力：逐个截断到最后一个闭合
  const greedy = extractGreedyObject(s)
  if (greedy) {
    let fixed = greedy
    for (const repair of REPAIRS) fixed = repair(fixed)
    const parsed = tryParse<T>(fixed)
    if (parsed !== undefined) return parsed
  }

  // 输出被截断：补括号后再试一次
  for (const source of [candidate, s, greedy ?? '']) {
    if (!source) continue
    let fixed = closeTruncated(source)
    for (const repair of REPAIRS) fixed = repair(fixed)
    const parsed = tryParse<T>(fixed)
    if (parsed !== undefined) return parsed
  }

  return undefined
}

/** 从第一个 { 到最后一个 } —— 处理模型在 JSON 后追加解释的情况 */
export function extractGreedyObject(s: string): string | undefined {
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  return s.slice(start, end + 1)
}

/** 取出文本中的 fenced 代码块 */
export function extractFences(raw: string): string[] {
  const out: string[] = []
  for (const m of raw.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) out.push(m[1]!.trim())
  return out
}

export function asString(v: unknown, fallback = ''): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return fallback
}

export function asNumber(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const n = Number(v.replace(/[^\d.+-]/g, ''))
    if (Number.isFinite(n)) return n
  }
  return fallback
}

export function asArray<T = unknown>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[]
  if (v === null || v === undefined) return []
  return [v as T]
}

export function asStringArray(v: unknown): string[] {
  const list = Array.isArray(v)
    ? v.map((x) => asString(x))
    : typeof v === 'string'
      ? v.split(/[、,，;；\n]/)
      : []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    const item = raw.trim()
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

export function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
