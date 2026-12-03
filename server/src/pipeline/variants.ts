/**
 * 原文变体：同一段原文，在不同身份 / 能力 / 来路下读到不同的版本。
 *
 * 这是「忠于原文」的扩展，而不是对它的松绑。三条纪律：
 *
 * 1. 变体只能由 from→to 的就地替换构成，from 必须在原始 passage 里逐字存在。
 *    对不上的整条驳回——不做模糊匹配，不做整段重写。
 * 2. 没有变体命中时，读到的就是 passage 本身，一个标点都不变。
 * 3. 变体不写回 passage，只在读取时叠加。所以原文永远可查、可核对，
 *    「被改过」也永远说得清改了哪几句（TurnRecord.variantEdits）。
 */

import type { EditPair, GameState, PassageVariant, Scene, VariantCondition } from '../../../shared/types.ts'

/** 变体命中的结果：这一版呈现的段落，以及相对原文改了哪些地方。 */
export interface VariantView {
  passage: string[]
  /** 命中的变体 id（按叠加顺序） */
  ids: string[]
  /** 实际生效的替换（只含真正命中的） */
  edits: EditPair[]
  /** 一句话说明这一版为什么不同（没有命中就是空） */
  note: string
}

/**
 * 一个条件是否成立。
 *
 * 同一条变体里的多个条件之间是「且」：既要是这个人，又要带着这项能力。
 * 这符合直觉——写着「阿箬带着鲛人灯才看得到」的那一版，别人带着灯也不该看到。
 */
export function conditionOk(cond: VariantCondition | undefined, state: GameState, entryBranch?: string): boolean {
  if (!cond) return false
  const keys: (keyof VariantCondition)[] = ['avatar', 'talent', 'branch', 'flags']
  const mentioned = keys.filter((k) => cond[k] !== undefined)
  /* 什么都没写的条件等于没条件——宁可不用，也不要让一条空条件把原文换掉 */
  if (!mentioned.length) return false

  if (cond.avatar && cond.avatar !== state.avatarId) return false
  if (cond.talent && cond.talent !== state.talentId) return false
  if (cond.branch && cond.branch !== entryBranch) return false
  if (cond.flags?.length) {
    for (const flag of cond.flags) {
      if (!state.flags[flag]) return false
    }
  }
  return true
}

/**
 * 把一条变体叠到段落上。
 *
 * 每条 from 只替换一次；命中不上就丢掉，不猜、不模糊。`paras` 限定了作用范围，
 * 越界的下标直接忽略。
 */
export function applyVariant(
  passage: string[],
  variant: PassageVariant,
): { passage: string[]; edits: EditPair[] } {
  const out = passage.slice()
  const hit: EditPair[] = []
  const scope = variant.paras?.length
    ? new Set(variant.paras.filter((i) => Number.isInteger(i) && i >= 0 && i < out.length))
    : null

  for (const edit of variant.edits ?? []) {
    const from = String(edit.from ?? '')
    const to = String(edit.to ?? '')
    if (from.length < 2 || from === to) continue
    let done = false
    for (let i = 0; i < out.length && !done; i++) {
      if (scope && !scope.has(i)) continue
      const para = out[i] ?? ''
      if (!para.includes(from)) continue
      out[i] = para.replace(from, to)
      done = true
    }
    if (done) hit.push({ from, to })
  }
  return { passage: out, edits: hit }
}

/** 变体的一句话说明：谁/什么条件下才有这一版。 */
export function conditionLabel(cond: VariantCondition | undefined, names: VariantNames = {}): string {
  if (!cond) return ''
  const bits: string[] = []
  if (cond.avatar) bits.push(`扮演${names.avatar?.[cond.avatar] ?? cond.avatar}时`)
  if (cond.talent) bits.push(`带着「${names.talent?.[cond.talent] ?? cond.talent}」时`)
  if (cond.branch) bits.push(`从这一步走过来时`)
  if (cond.flags?.length) bits.push(cond.flags.length > 1 ? '满足若干条件后' : '留下那个印记后')
  return bits.join('，')
}

export interface VariantNames {
  avatar?: Record<string, string>
  talent?: Record<string, string>
}

/**
 * 算出这一场此刻该呈现的段落。
 *
 * 多条变体同时成立时按数组顺序依次叠加——后面的可以改前面留下的文字，
 * 这让「这是阿箬」与「这是阿箬且带了灯」可以共存，而不需要穷举组合。
 */
export function viewScene(
  scene: Scene,
  state: GameState,
  entryBranch?: string,
  names: VariantNames = {},
): VariantView {
  const base = scene.passage ?? []
  const variants = scene.variants ?? []
  if (!variants.length) return { passage: base, ids: [], edits: [], note: '' }

  let passage = base
  const ids: string[] = []
  const edits: EditPair[] = []
  const notes: string[] = []

  for (const variant of variants) {
    if (!conditionOk(variant.when, state, entryBranch)) continue
    const res = applyVariant(passage, variant)
    if (!res.edits.length) continue
    passage = res.passage
    ids.push(variant.id)
    edits.push(...res.edits)
    notes.push(conditionLabel(variant.when, names))
  }

  const why = variants.filter((v) => ids.includes(v.id)).map((v) => v.why).filter(Boolean) as string[]
  const note = ids.length
    ? `${notes.filter(Boolean).join('；') || '这一步让你读到了另一版'}——这一版改了 ${edits.length} 处`
    : ''
  return { passage, ids, edits, ...(why.length ? { note: `${note}：${why[0]}` } : { note }) }
}

/** 这一场的变体里，有没有人真的用得上（给编译日志与编辑器判断）。 */
export function variantStats(scene: Scene): { count: number; edits: number; conditions: number } {
  const variants = scene.variants ?? []
  return {
    count: variants.length,
    edits: variants.reduce((n, v) => n + (v.edits?.length ?? 0), 0),
    conditions: variants.filter((v) => Object.keys(v.when ?? {}).length > 0).length,
  }
}
