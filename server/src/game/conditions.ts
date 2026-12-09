/**
 * 结局条件的解析与求值。
 *
 * 模型写出来的条件是人话：「guile >= 13 且 danger <= 2 且 expose <= 1」、
 * 「flags.exposed == false 且 赵玉琪好感度 >= 60」、「clocks.danger >= 8 或 flags.exposed == true」。
 * 以前这些字只是印在结局卡片上的装饰——真正决定结局的只有 kind，
 * 于是「露馅的那一夜」会在 expose=0 的时候发下来。这里把它变成真的判定。
 *
 * 认得的形式（刻意做窄，认不出来就明说认不出来，不瞎猜）：
 *   比较   <数> / <属性> / flags.x / clocks.x / relations.x 五种左值，接 >= <= > < == != ，右边是数或 true/false
 *   连接   且 / 并且 / && / 以及   ；   或 / 或者 / ||   ；   不 / ! 取反
 *   括号   （ ） ( )
 * 认不出来的一律当作「无法判定」，由调用方决定怎么退让。
 */

import type { GameState } from '../../../shared/types.ts'

export type Tri = true | false | 'unknown'

interface Token {
  t: 'num' | 'ident' | 'op' | 'and' | 'or' | 'not' | 'lparen' | 'rparen'
  v: string
}

const CMP = new Set(['>=', '<=', '==', '!=', '>', '<', '=', '≥', '≤', '＝', '≠'])
const AND_WORDS = ['并且', '而且', '同时', '以及', '且', '和']
const OR_WORDS = ['或者', '或是', '或']
const NOT_WORDS = ['不是', '不', '非']

function tokenize(src: string): Token[] | null {
  const out: Token[] = []
  let i = 0
  const s = src.replace(/[，,；;]/g, ' ').replace(/[\u3000]/g, ' ')
  while (i < s.length) {
    const ch = s[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '(' || ch === '（') {
      out.push({ t: 'lparen', v: ch })
      i++
      continue
    }
    if (ch === ')' || ch === '）') {
      out.push({ t: 'rparen', v: ch })
      i++
      continue
    }
    /* 多字连接词优先于单字，否则「并且」会被切成「并」和「且」 */
    const andW = AND_WORDS.find((w) => s.startsWith(w, i))
    if (andW) {
      out.push({ t: 'and', v: andW })
      i += andW.length
      continue
    }
    const orW = OR_WORDS.find((w) => s.startsWith(w, i))
    if (orW) {
      out.push({ t: 'or', v: orW })
      i += orW.length
      continue
    }
    const notW = NOT_WORDS.find((w) => s.startsWith(w, i))
    if (notW) {
      out.push({ t: 'not', v: notW })
      i += notW.length
      continue
    }
    if (s.startsWith('&&', i)) {
      out.push({ t: 'and', v: '&&' })
      i += 2
      continue
    }
    if (s.startsWith('||', i)) {
      out.push({ t: 'or', v: '||' })
      i += 2
      continue
    }
    if (ch === '&') {
      out.push({ t: 'and', v: '&' })
      i++
      continue
    }
    if (ch === '|') {
      out.push({ t: 'or', v: '|' })
      i++
      continue
    }
    if (ch === '!' && s[i + 1] !== '=') {
      out.push({ t: 'not', v: '!' })
      i++
      continue
    }
    /*
     * 三个字符的比较符先拎出来：模型很爱写 `===` / `!==`（它把条件当成 JS 写），
     * 而两张表里没有它们——不先认，`=` 会在下一轮把 `===` 切成两个 `=`，
     * 于是 `flags.replied_xu === true` 变成两个比较连在一起的怪句子，永远求不出值。
     * 语义上和 `==` / `!=` 完全一样，这里直接归一。
     */
    if (s.startsWith('===', i)) {
      out.push({ t: 'op', v: '==' })
      i += 3
      continue
    }
    if (s.startsWith('!==', i)) {
      out.push({ t: 'op', v: '!=' })
      i += 3
      continue
    }
    const two = s.slice(i, i + 2)
    if (CMP.has(two)) {
      out.push({ t: 'op', v: two })
      i += 2
      continue
    }
    if (CMP.has(ch)) {
      out.push({ t: 'op', v: ch })
      i++
      continue
    }
    /* 数字（含小数） */
    const num = /^\d+(\.\d+)?/.exec(s.slice(i))
    if (num) {
      out.push({ t: 'num', v: num[0] })
      i += num[0].length
      continue
    }
    /* 标识符：属性名、flags.x、clocks.x、relations.x，以及中文人名（后面跟「好感度」） */
    const ident = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(s.slice(i))
    if (ident) {
      out.push({ t: 'ident', v: ident[0] })
      i += ident[0].length
      continue
    }
    /* 中文标识符：一直吃到空白、运算符或连接词为止 */
    const zh = /^[^\s()&|!<>=（）≥≤＝≠，,；;]+/.exec(s.slice(i))
    if (zh) {
      const word = zh[0]
      if (word === 'true' || word === 'false') out.push({ t: 'ident', v: word })
      else out.push({ t: 'ident', v: word })
      i += word.length
      continue
    }
    return null
  }
  return out.length ? out : null
}

/**
 * 同一个概念被起了两个名字时，认得出是同一个。
 *
 * 模型写条件时会把「露馅」写成 flags.exposed，而它的分叉效果里记的是 clocks.expose；
 * 结局写 flags.zhengbin_grudge，分支里记的却是 clocks.suspicion。
 * 这不是判据的错，是命名漂移——把常见的那几组同义词归到一起，
 * 就能让本来是同一个量的条件真的算得出来。
 *
 * 只在**精确名不存在**时才做别名回退：真有人写过这个确切的名字，就以那个为准。
 */
const ALIASES: Record<string, string[]> = {
  exposed: ['expose', 'exposure', 'revealed', 'exposed_flag'],
  expose: ['exposed', 'exposure', 'revealed', 'exposed_flag'],
  exposure: ['expose', 'exposed', 'revealed'],
  revealed: ['expose', 'exposed', 'exposure'],
  grudge: ['suspicion', 'resentment', 'displeasure', 'anger'],
  suspicion: ['grudge', 'suspect', 'doubt'],
  secret_leaked: ['leaked', 'secret_out', 'secretrevealed'],
  leaked: ['secret_leaked', 'secret_out'],
}

export { ALIASES as CONDITION_ALIASES }

/** 在四张表里按名字找；找不到就用别名再找一遍。 */
function lookup(key: string, state: GameState): number | boolean | string | undefined {
  for (const n of [key, ...(ALIASES[key] ?? [])]) {
    if (Object.prototype.hasOwnProperty.call(state.flags ?? {}, n)) return state.flags[n]
    if (Object.prototype.hasOwnProperty.call(state.clocks ?? {}, n)) return state.clocks[n]
    if (Object.prototype.hasOwnProperty.call(state.relations ?? {}, n)) return state.relations[n]
    if (Object.prototype.hasOwnProperty.call(state.stats ?? {}, n)) return state.stats[n]
  }
  return undefined
}

/**
 * 把「赵玉琪」翻成关系表里真正的键。
 *
 * 关系表用人物 id 记（char_2），而条件是人写的，写的是名字。
 * 顺序：就是这个名字 → 人物表里对得上的人 id → 表里包含这个名字的键。
 * 全都对不上就返回 undefined：宁可判「不知道」，也不瞎认一个人。
 */
function relationOf(who: string, state: GameState, roster: RosterChar[] | undefined): number | undefined {
  if (!who) return undefined
  const direct = state.relations?.[who]
  if (typeof direct === 'number') return direct

  for (const c of roster ?? []) {
    const names = [c.name, ...(c.aliases ?? [])].filter(Boolean)
    if (!names.some((n) => n === who || n.includes(who) || who.includes(n))) continue
    const byId = state.relations?.[c.id]
    if (typeof byId === 'number') return byId
  }
  /* 最后按关系表里的键做包含匹配 */
  const fuzzy = Object.entries(state.relations ?? {}).find(([k]) => k.includes(who) || who.includes(k))
  return fuzzy ? fuzzy[1] : undefined
}

/** 求值需要的那一点人物信息：只要 id / 名字 / 别名。 */
export interface RosterChar {
  id: string
  name: string
  aliases?: string[]
}

/** 把一个左值解析成状态里的数，或一个布尔的字符串表示。解析不出来返回 undefined。 */
function resolveValue(name: string, state: GameState, roster?: RosterChar[]): number | boolean | string | undefined {
  const raw = name.trim()
  const lower = raw.toLowerCase()

  /* 直接读 state 里的三张表 */
  const dotted = /^(flags|clocks|relations|stats)\.(.+)$/i.exec(raw)
  if (dotted) {
    const table = dotted[1]!.toLowerCase()
    const key = dotted[2]!
    if (table === 'flags') return lookup(key, state)
    if (table === 'clocks') return lookup(key, state)
    if (table === 'relations') return lookup(key, state)
    return lookup(key, state)
  }

  if (lower === 'true') return true
  if (lower === 'false') return false

  /* 裸属性键：guile / danger / expose。同样允许别名回退。 */
  const bare = lookup(raw, state)
  if (bare !== undefined) return bare

  /* 「赵玉琪好感度」这种人话：去掉尾巴上的「好感度」，按人名去找关系值。
     关系表的键是人物 id（char_2），不是人名——所以要靠人物表把名字翻成 id。
     找不到就是找不到，绝不猜一个数出来。 */
  const rel = /^(.+?)(好感度|关系|信任|好感)$/.exec(raw)
  if (rel) {
    const v = relationOf(rel[1]!.trim(), state, roster)
    if (v !== undefined) return v
  }
  /* 「好感度」写在前面（好感度：赵玉琪）也认 */
  const rel2 = /^(?:好感度|关系|信任)[:：]?(.+)$/.exec(raw)
  if (rel2) {
    const v = relationOf(rel2[1]!.trim(), state, roster)
    if (v !== undefined) return v
  }
  return undefined
}

interface Parser {
  toks: Token[]
  i: number
  state: GameState
  roster?: RosterChar[]
}

/** or := and (OR and)* */
function parseOr(p: Parser): Tri {
  let left = parseAnd(p)
  while (p.toks[p.i]?.t === 'or') {
    p.i++
    const right = parseAnd(p)
    left = or3(left, right)
  }
  return left
}

function parseAnd(p: Parser): Tri {
  let left = parseNot(p)
  while (p.toks[p.i]?.t === 'and') {
    p.i++
    const right = parseNot(p)
    left = and3(left, right)
  }
  return left
}

function parseNot(p: Parser): Tri {
  const tok = p.toks[p.i]
  if (tok?.t === 'not') {
    p.i++
    return not3(parseNot(p))
  }
  return parseAtom(p)
}

function parseAtom(p: Parser): Tri {
  const tok = p.toks[p.i]
  if (tok?.t === 'lparen') {
    p.i++
    const v = parseOr(p)
    if (p.toks[p.i]?.t === 'rparen') p.i++
    return v
  }
  /* 左值 比较 右值 */
  const lhs = p.toks[p.i]
  if (!lhs || (lhs.t !== 'ident' && lhs.t !== 'num')) return 'unknown'
  p.i++
  const opTok = p.toks[p.i]
  if (!opTok || opTok.t !== 'op') {
    /* 光写一个名字：当成「这个 flag 为真」 */
    const v = resolveValue(lhs.v, p.state, p.roster)
    if (typeof v === 'boolean') return v
    if (typeof v === 'number') return v > 0
    return 'unknown'
  }
  p.i++
  const rhs = p.toks[p.i]
  if (!rhs || (rhs.t !== 'ident' && rhs.t !== 'num')) return 'unknown'
  p.i++

  const lv = lhs.t === 'num' ? Number(lhs.v) : resolveValue(lhs.v, p.state, p.roster)
  const rv = rhs.t === 'num' ? Number(rhs.v) : resolveValue(rhs.v, p.state, p.roster)
  if (lv === undefined || rv === undefined) return 'unknown'

  const op = opTok.v.replace('≥', '>=').replace('≤', '<=').replace('＝', '==').replace('≠', '!=')
  /* 布尔比较 */
  if (op === '==' || op === '!=') {
    let same: boolean
    if (typeof lv === 'boolean' || typeof rv === 'boolean') same = Boolean(lv) === Boolean(rv)
    else if (typeof lv === 'number' && typeof rv === 'number') same = lv === rv
    else same = String(lv) === String(rv)
    return op === '==' ? same : !same
  }
  /* 大小比较只对有数的两边有意义 */
  if (typeof lv !== 'number' || typeof rv !== 'number') return 'unknown'
  switch (op) {
    case '>=':
      return lv >= rv
    case '<=':
      return lv <= rv
    case '>':
      return lv > rv
    case '<':
      return lv < rv
    case '=':
      return lv === rv
    default:
      return 'unknown'
  }
}

function and3(a: Tri, b: Tri): Tri {
  if (a === false || b === false) return false
  if (a === 'unknown' || b === 'unknown') return 'unknown'
  return true
}

function or3(a: Tri, b: Tri): Tri {
  if (a === true || b === true) return true
  if (a === 'unknown' || b === 'unknown') return 'unknown'
  return false
}

function not3(a: Tri): Tri {
  return a === 'unknown' ? 'unknown' : !a
}

/**
 * 判一个条件字符串。
 *
 * 返回 'unknown' 有明确含义：这句话里有些名字在这个存档里根本没有，
 * 或者句法超出了这个窄解析器的能力。调用方据此退让（当作「还没满足」）。
 */
/**
 * 判一个条件字符串。
 *
 * 返回 'unknown' 有明确含义：这句话里有些名字在这个存档里根本没有，
 * 或者句法超出了这个窄解析器的能力。
 *
 * roster 是人物表：条件里写的是人名（「赵玉琪好感度」），关系表里记的是人物 id，
 * 没有这张表就翻不过去。
 */
export function evaluateCondition(
  condition: string | undefined,
  state: GameState,
  roster?: RosterChar[],
): Tri {
  if (!condition) return 'unknown'
  const text = condition.trim()
  if (!text) return 'unknown'
  /* 模型爱写的空条件 */
  if (/^(无|没有|none|n\/a|-|无条件)$/i.test(text)) return true
  const toks = tokenize(text)
  if (!toks) return 'unknown'
  const p: Parser = { toks, i: 0, state, roster }
  try {
    const v = parseOr(p)
    /* 没吃干净说明有认不出的残留，整句不敢当真 */
    return p.i < toks.length ? 'unknown' : v
  } catch {
    return 'unknown'
  }
}
