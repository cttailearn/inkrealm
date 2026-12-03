/**
 * 编排原文变体：把模型给出的「谁走这一场会看到不同」的建议，变成可核对的替换对。
 *
 * 和原文校订（adapt.ts）共享同一套纪律：只认逐字存在的 from，
 * 对不上就驳回。区别在于校订是「用户要求改」，变体是「身份不同，读到的侧重不同」——
 * 后者更容易失控，所以这里每条都要过四道闸：
 *
 * 1. sceneId 必须真实存在；
 * 2. when 必须有至少一项条件，且 id 必须来自编译期真实生成的主角/能力/分支；
 * 3. 每一条 from 必须在**原始** passage 里逐字存在（不是在上一条变体改完之后）；
 * 4. 同一条 from 不许被两条同条件的变体同时改（会互相覆盖，最后谁都说不清）。
 */

import type {
  Avatar,
  Blueprint,
  EditPair,
  PassageVariant,
  Scene,
  VariantCondition,
} from '../../../shared/types.ts'
import { askJson } from '../agents/role.ts'
import { agentSystem } from '../agents/prompts-store.ts'
import type { Backend } from '../llm/backend.ts'

/** 模型返回的一条变体（sceneId 在场景上，不在这里）。 */
export interface RawVariant {
  when: VariantCondition
  paras?: number[]
  edits: EditPair[]
  why?: string
}

const MAX_VARIANTS_PER_SCENE = 3
const MAX_EDITS_PER_VARIANT = 3

/** 只认这几类条件键，其余一律丢掉——防止模型写出会静默失效的条件。 */
function coerceWhen(raw: unknown): VariantCondition | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, 80) : '')
  const cond: VariantCondition = {}
  const avatar = str(rec['avatar'])
  const talent = str(rec['talent'])
  const branch = str(rec['branch'])
  if (avatar) cond.avatar = avatar
  if (talent) cond.talent = talent
  if (branch) cond.branch = branch
  if (Array.isArray(rec['flags'])) {
    const flags = (rec['flags'] as unknown[]).map(str).filter(Boolean).slice(0, 3)
    if (flags.length) cond.flags = flags
  }
  /* 空条件等于无条件：那种变体会把原文整场换掉，比不改更糟 */
  if (!cond.avatar && !cond.talent && !cond.branch && !cond.flags?.length) return null
  return cond
}

function coerceEdits(raw: unknown): EditPair[] {
  if (!Array.isArray(raw)) return []
  const out: EditPair[] = []
  for (const item of raw.slice(0, MAX_EDITS_PER_VARIANT)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const from = typeof rec['from'] === 'string' ? rec['from'].trim() : ''
    const to = typeof rec['to'] === 'string' ? rec['to'].trim() : ''
    if (from.length < 4 || from === to || !to) continue
    out.push({ from: from.slice(0, 240), to: to.slice(0, 240) })
  }
  return out
}

/** 一条变体的条件是否引用了真实存在的 id。 */
export function conditionKnown(cond: VariantCondition, ctx: VariantContext): boolean {
  if (cond.avatar && !ctx.avatarIds.has(cond.avatar)) return false
  if (cond.talent && !ctx.talentIds.has(cond.talent)) return false
  if (cond.branch && !ctx.branchIds.has(cond.branch)) return false
  /* flags 由任意分支的 effects 写入，无法穷举，故不做白名单校验 */
  return true
}

export interface VariantContext {
  avatarIds: Set<string>
  talentIds: Set<string>
  branchIds: Set<string>
  variantIdPrefix?: string
}

/**
 * 把一场的原始建议落成 PassageVariant[]。
 *
 * 返回的每一条都保证：条件引用了真实 id、每处 from 都能在**原始 passage** 里找到、
 * 且改动后的段落确实与原段落不同（避免「改了但看起来没改」的噪声）。
 */
export function coerceVariants(
  raw: unknown,
  scene: Scene,
  ctx: VariantContext,
  startIndex = 0,
): { variants: PassageVariant[]; rejected: number } {
  const list = Array.isArray(raw) ? raw : []
  const out: PassageVariant[] = []
  let rejected = 0
  /* 同一个条件组合下，同一条 from 只许改一次 */
  const seen = new Set<string>()

  for (const item of list.slice(0, MAX_VARIANTS_PER_SCENE)) {
    if (!item || typeof item !== 'object') {
      rejected++
      continue
    }
    const rec = item as Record<string, unknown>
    const when = coerceWhen(rec['when'])
    if (!when || !conditionKnown(when, ctx)) {
      rejected++
      continue
    }

    const declaredParas = Array.isArray(rec['paras']) && (rec['paras'] as unknown[]).length > 0
    const paras = Array.isArray(rec['paras'])
      ? (rec['paras'] as unknown[])
          .map((v) => (typeof v === 'number' ? Math.trunc(v) : Number.NaN))
          .filter((i) => Number.isInteger(i) && i >= 0 && i < scene.passage.length)
          .slice(0, 8)
      : []
    /* 模型点名了段落、但这些下标一个都不存在：说明它记错了这一场的分段。
       此时**不能**退化成「全场可改」——它说的是「只改第 10 段」，放宽等于替它下了一个它没做的决定。 */
    if (declaredParas && !paras.length) {
      rejected++
      continue
    }

    /* 逐条核对 from 是否真的在**原始**原文里：对不上就丢掉这一条，而不是放弃整份建议 */
    const edits: EditPair[] = []
    const scope = paras.length ? new Set(paras) : null
    let dropped = 0
    for (const edit of coerceEdits(rec['edits'])) {
      const key = `${conditionKey(when)}|${edit.from}`
      if (seen.has(key)) {
        dropped++
        continue
      }
      const idx = scene.passage.findIndex((para, i) => (!scope || scope.has(i)) && para.includes(edit.from))
      if (idx < 0) {
        dropped++
        continue
      }
      seen.add(key)
      edits.push(edit)
    }
    /* 一条建议只扣一次：整条都建不起来时记「这条被驳回」，
       而不是把它里面的每一处失败又各记一遍——否则日志里的数字会比建议本身还多。 */
    if (!edits.length) {
      rejected++
      continue
    }
    rejected += dropped

    const why = typeof rec['why'] === 'string' ? rec['why'].trim().slice(0, 80) : ''
    const variant: PassageVariant = {
      id: `${ctx.variantIdPrefix ?? scene.id}_v${startIndex + out.length + 1}`,
      when,
      edits,
      ...(paras.length ? { paras } : {}),
      ...(why ? { why } : {}),
    }
    out.push(variant)
  }
  return { variants: out, rejected }
}

function conditionKey(cond: VariantCondition): string {
  return [cond.avatar ?? '', cond.talent ?? '', cond.branch ?? '', (cond.flags ?? []).join('+')].join('/')
}

export interface VariantResult {
  variants: number
  edits: number
  scenes: number
  rejected: number
  note: string
}

/**
 * 给整本书编排变体。只在真实模型下运行——本地引擎没有这种判断力，
 * 硬凑出来的「变体」只会是换皮。
 */
export async function designVariants(options: {
  blueprint: Blueprint
  avatars: Avatar[]
  backend: Backend
  signal?: AbortSignal
  /** 只处理这些场景（续编时传新场景） */
  sceneIds?: string[]
  /** 最多看多少场，控制成本 */
  limit?: number
}): Promise<VariantResult> {
  const { blueprint, avatars, backend, signal } = options
  const empty: VariantResult = { variants: 0, edits: 0, scenes: 0, rejected: 0, note: '' }
  if (backend.local) {
    return { ...empty, note: '本地编译引擎不编排原文变体——它没有「同一个身份会看见什么」这种判断力。' }
  }
  const avatarsReal = avatars.length ? avatars : blueprint.avatars ?? []
  if (!avatarsReal.length) {
    return { ...empty, note: '这本书没有可选主角，变体无从谈起。' }
  }

  const only = options.sceneIds?.length ? new Set(options.sceneIds) : null
  const targets = blueprint.scenes.filter((s) => (only ? only.has(s.id) : true)).slice(0, options.limit ?? 24)
  if (!targets.length) return empty

  const ctx: VariantContext = {
    avatarIds: new Set(avatarsReal.map((a) => a.id)),
    talentIds: new Set(avatarsReal.flatMap((a) => a.talents.map((t) => t.id))),
    branchIds: new Set(blueprint.scenes.flatMap((s) => s.branches.map((b) => b.id))),
  }

  /* 只给模型它需要的信息：谁是玩家可选的人、每人带什么能力。
     场次信息在下面按批现取——一次把整本书的原文都塞进提示词是这套流程里最容易崩的地方。 */
  const castSheet = avatarsReal.map((a) => ({
    id: a.id,
    drive: a.drive,
    talents: a.talents.map((t) => ({ id: t.id, name: t.name, blurb: t.blurb })),
  }))

  let variants = 0
  let edits = 0
  let scenes = 0
  let rejected = 0
  let failed = 0

  /* 分批问，不一次问完。
     一次把二十四场的整段原文塞进一个请求，是这个流程里最容易崩的地方：
     提示词又长、又要模型逐段读、还要它一次回全——任何一处网络抖动都会让整批作废。
     分成每批三场，一批失败只损失那三场，其余照常。 */
  const batchSize = 3
  const byScene = new Map<string, unknown[]>()
  for (let start = 0; start < targets.length; start += batchSize) {
    if (signal?.aborted) throw new Error('aborted')
    const batch = targets.slice(start, start + batchSize)
    const batchSheet = batch.map((s) => ({
      id: s.id,
      title: s.title,
      summary: s.summary,
      passage: s.passage.map((p, i) => ({ i, text: p })),
      entries: s.branches.map((b) => ({ id: b.id, text: b.text })),
    }))
    try {
      const res = await askJson<{ sceneId: string; raw: unknown }[]>({
        backend,
        agent: 'variantor',
        system: agentSystem('variantor'),
        user: JSON.stringify({ task: 'variant', avatars: castSheet, scenes: batchSheet }),
        /* 模型返回带 sceneId 的扁平数组，这里分派到各场（先按 sceneId 归拢，
           过滤越界的 id 等真正 coerce 时再做，因为它需要拿到那一场的原文） */
        coerce: (v) => {
          const list = Array.isArray(v['variants']) ? (v['variants'] as unknown[]) : []
          const out: { sceneId: string; raw: unknown }[] = []
          for (const item of list) {
            if (!item || typeof item !== 'object') continue
            const rec = item as Record<string, unknown>
            const sceneId = typeof rec['sceneId'] === 'string' ? rec['sceneId'].trim() : ''
            if (!sceneId) continue
            out.push({ sceneId, raw: rec })
          }
          return out
        },
        retries: 1,
        ...(signal ? { signal } : {}),
      })
      for (const item of res.value) {
        const bucket = byScene.get(item.sceneId)
        if (bucket) bucket.push(item.raw)
        else byScene.set(item.sceneId, [item.raw])
      }
    } catch (err) {
      if (signal?.aborted) throw err
      /* 这一批没问出来：记下、继续下一批。整步的失败由调用方决定怎么处理。 */
      failed += batch.length
    }
  }
  if (failed && failed === targets.length) {
    throw new Error(`原文变体师在 ${failed} 场上都没有返回可用结果`)
  }

  for (const scene of targets) {
    const raw = byScene.get(scene.id)
    if (!raw) continue
    const made = coerceVariants(raw, scene, ctx, scene.variants?.length ?? 0)
    rejected += made.rejected
    if (!made.variants.length) continue
    scene.variants = [...(scene.variants ?? []), ...made.variants]
    variants += made.variants.length
    edits += made.variants.reduce((n, v) => n + v.edits.length, 0)
    scenes += 1
  }

  const tail = failed ? `；另有 ${failed} 场没问出结果，保持原文` : ''
  const note = variants
    ? `${scenes} 场变成了「换个身份读出另一版」，共 ${variants} 条变体、${edits} 处替换${rejected ? `，另有 ${rejected} 条对不上原文被驳回` : ''}${tail}`
    : rejected
      ? `原文变体师给的建议里没有一条能落到原文上（${rejected} 条被驳回），正文保持原样${tail}`
      : `原文变体师看过这些场次，觉得没有哪一页值得区分身份——正文保持原样${tail}`
  return { variants, edits, scenes, rejected, note }
}
