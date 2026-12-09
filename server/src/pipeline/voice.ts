/**
 * 台词归因：判断一句对白是谁说的。
 *
 * 正文是一句一句原样切开的。中文小说里最常见的写法是「“……。”顾云桡在廊下煮茶」——
 * 说话人写在引号之后，或者干脆只写动作不写名字。分镜师会用「名字 + 说话动词」这类
 * 硬证据去标，标不出来的就留空（宁可没有名字，也不要安到错的人头上）。
 *
 * 实测下来一本长篇里只有两成台词标得出说话人。剩下八成不是没法认，
 * 而是需要读懂上下文——那是模型擅长的部分，所以单独派一个「台词归因师」来看。
 *
 * 三条界线：
 * 1. 只补 `who`，一个字都不改。台词正文仍然是原文里的那一句。
 * 2. 只从人物表里选人，表外的名字一律不收——那可能是模型编的。
 * 3. 拿不准就不填。一个错名字比一个空白糟得多：玩家会记成「这个人说过」。
 */

import type { AgentKey, Beat, Blueprint, Character } from '../../../shared/types.ts'
import type { Backend } from '../llm/backend.ts'
import { askJson, pMap } from '../agents/role.ts'
import { agentSystem } from '../agents/prompts-store.ts'
import { coerceFail, isCoerceFailure, type CoerceFailure } from '../util/coerce-result.ts'
import { asRecord, asString } from '../util/json.ts'

/** 一批送给模型多少句：太多会说不清上下文，太少又浪费一次调用。 */
const BATCH = 36
/** 每条台词往上/往下各带多少字的上下文。 */
const BEFORE = 90
const AFTER = 50
/** 同时问几批。归因是最不值钱的一类调用（小输出），可以比别的步骤放得宽。 */
const VOICE_CONCURRENCY = 4

export interface VoiceAssignment {
  id: string
  name: string
}

/** 只认人物表里的人名；返回 null 表示这一条不能用。 */
export function coerceVoice(raw: Record<string, unknown>, knownNames: Set<string>): VoiceAssignment[] | CoerceFailure {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw['assignments']) ? raw['assignments'] : []
  const out: VoiceAssignment[] = []
  const bad: string[] = []
  for (const item of list.slice(0, BATCH * 2)) {
    const r = asRecord(item)
    if (!r) continue
    const id = asString(r['id'], '').slice(0, 60)
    const name = asString(r['name'], '').replace(/\s+/g, '').slice(0, 20)
    if (!id) continue
    if (!name) continue
    if (!knownNames.has(name)) {
      bad.push(`「${name}」不在人物表里`)
      continue
    }
    if (out.some((x) => x.id === id)) continue
    out.push({ id, name })
  }
  if (!out.length && bad.length) {
    return coerceFail('assignments 里的人名都不在给定的人物表里', ...bad.slice(0, 3))
  }
  /* 一句都认不出来是正常结果（这一批本来就没人说得出是谁），不是失败 */
  return out
}

export interface VoiceStats {
  /** 补上说话人的台词数 */
  assigned: number
  /** 仍然是空白的台词数 */
  unattributed: number
  /** 还剩多少条一笔都没处理（因为调用失败） */
  skipped: number
}

function beatContext(script: Beat[], index: number): { before: string; after: string } {
  const before: string[] = []
  let len = 0
  for (let i = index - 1; i >= 0 && len < BEFORE; i--) {
    const t = script[i]?.text ?? ''
    before.unshift(t)
    len += t.length
  }
  const after: string[] = []
  len = 0
  for (let i = index + 1; i < script.length && len < AFTER; i++) {
    const t = script[i]?.text ?? ''
    after.push(t)
    len += t.length
  }
  return {
    before: before.join(' ').slice(-BEFORE),
    after: after.join(' ').slice(0, AFTER),
  }
}

/**
 * 给整本书的空台词补上说话人。
 *
 * 返回的统计用来在编译日志里说清楚「补了多少、还剩多少」——
 * 这件事做得好不好，直接影响玩家读对白时的体验，所以不该悄悄进行。
 */
export async function attributeVoices(options: {
  blueprint: Blueprint
  characters: Character[]
  backend: Backend
  signal?: AbortSignal
  agent?: AgentKey
  /** 只处理这些场景；不填就全书 */
  sceneIds?: string[]
  /** 最多处理多少批（每一次模型调用算一批） */
  maxBatches?: number
  spend?: (trace: { tokens?: number }) => void
  log?: (level: 'info' | 'warn', text: string) => void
  /** 每归因完一批报一次，用来落进度（几百句台词要跑好几分钟） */
  onBatch?: (done: number, total: number) => void
}): Promise<VoiceStats> {
  const { blueprint, characters, backend, signal } = options
  const agent: AgentKey = options.agent ?? 'voicemaster'
  const log = options.log ?? (() => {})
  const wanted = options.sceneIds ? new Set(options.sceneIds) : null
  const knownNames = new Set(characters.map((c) => c.name.replace(/\s+/g, '')).filter(Boolean))
  const byName = new Map(characters.map((c) => [c.name.replace(/\s+/g, ''), c.id]))

  const stats: VoiceStats = { assigned: 0, unattributed: 0, skipped: 0 }

  /* 收集所有还没标出说话人的台词，连同它在分镜里的位置 */
  interface Slot {
    sceneId: string
    beat: Beat
    before: string
    after: string
  }
  const slots: Slot[] = []
  for (const scene of blueprint.scenes) {
    if (wanted && !wanted.has(scene.id)) continue
    const script = scene.script ?? []
    for (let i = 0; i < script.length; i++) {
      const beat = script[i]!
      if (beat.kind !== 'dialogue') continue
      if (beat.who) continue
      const { before, after } = beatContext(script, i)
      slots.push({ sceneId: scene.id, beat, before, after })
    }
  }
  stats.unattributed = slots.length
  if (!slots.length) return stats

  const batches: Slot[][] = []
  for (let i = 0; i < slots.length; i += BATCH) batches.push(slots.slice(i, i + BATCH))
  const limit = Math.max(1, Math.min(batches.length, options.maxBatches ?? batches.length))

  const roster = characters.map((c) => `${c.name}（${c.title || c.role}）`).join('、')
  let failed = 0

  /**
   * 一批一批问，但几批同时问。
   *
   * 原来是一批接一批串行：百来场、几百句台词切成几十批，每批一次模型调用，
   * 一次慢调用就把这一步拖成半小时。台词归因批与批之间互不相干
   * （每批只回自己那批 id 的说话人），并发不会串味。
   */
  await pMap(
    batches.slice(0, limit),
    VOICE_CONCURRENCY,
    async (batch, b) => {
      if (signal?.aborted) throw new Error('已取消')
      try {
        const res = await askJson<VoiceAssignment[] | CoerceFailure>({
          backend,
          agent,
          system: agentSystem(agent),
          user: JSON.stringify({
            task: 'voice',
            names: characters.map((c) => c.name),
            roster,
            lines: batch.map((slot) => ({
              id: slot.beat.id,
              text: slot.beat.text,
              before: slot.before,
              after: slot.after,
            })),
          }),
          coerce: (v) => coerceVoice(v, knownNames),
          retries: 1,
          ...(signal ? { signal } : {}),
        })
        options.spend?.(res.trace)
        const list = res.value
        if (isCoerceFailure(list)) {
          failed += 1
          return
        }
        const inBatch = new Map(batch.map((slot) => [slot.beat.id, slot]))
        for (const a of list) {
          const slot = inBatch.get(a.id)
          if (!slot) continue
          if (slot.beat.who) continue
          slot.beat.who = a.name
          const id = byName.get(a.name)
          if (id) slot.beat.characterId = id
          slot.beat.by = 'voicemaster'
          stats.assigned += 1
          stats.unattributed -= 1
        }
        options.onBatch?.(b, limit)
      } catch (err) {
        if (signal?.aborted) throw err
        failed += 1
        const msg = err instanceof Error ? err.message.slice(0, 80) : '未知错误'
        log('warn', `第 ${b + 1}/${limit} 批台词没能归因（${msg}），这批先留空`)
      }
    },
  )

  if (failed) stats.skipped = Math.min(slots.length, failed * BATCH)
  return stats
}

/** 统计整本书有多少台词标出了说话人，用来在日志与体检查询里显示。 */
export function voiceCoverage(blueprint: Blueprint): { total: number; named: number } {
  let total = 0
  let named = 0
  for (const scene of blueprint.scenes) {
    for (const beat of scene.script ?? []) {
      if (beat.kind !== 'dialogue') continue
      total += 1
      if (beat.who) named += 1
    }
  }
  return { total, named }
}

/** 只给通过硬证据标出来的那些（分镜师做的），用来决定还要不要再跑一轮归因。 */
export function unattributedCount(blueprint: Blueprint): number {
  let n = 0
  for (const scene of blueprint.scenes) {
    for (const beat of scene.script ?? []) {
      if (beat.kind === 'dialogue' && !beat.who) n += 1
    }
  }
  return n
}
