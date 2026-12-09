/**
 * 游玩期引擎：纯计算，不调用任何模型。
 *
 * 一本书在编译期就已经把场景、原文段落、选项、阈值、结局全部定好；
 * 玩家每做一个选择，这里只做三件事：判定 → 结算 → 往下读一段原文。
 * 因此「忠于原文」是结构性的——正文永远是 compile 阶段装订进去的小说原句。
 *
 * 阅读是分段的：一口气读到下一个「段内选择点」为止，读到那一句就能选，
 * 不必等把整章两万字读完。读本身不消耗回合、不掷骰、不改数值。
 */

import type {
  Blueprint,
  Checkpoint,
  Choice,
  Ending,
  GameState,
  NpcLine,
  SessionData,
  StateDelta,
  TurnRecord,
  WorldBible,
  Beat,
} from '../../../shared/types.ts'
import { newId, nowIso } from '../util/misc.ts'
import { scriptOf } from '../pipeline/beats.ts'
import {
  advanceReading,
  applyDelta,
  branchChoices,
  checkEnding,
  currentScene,
  findBranch,
  moveTo,
  requirementGap,
  roll,
  scene as sceneOf,
  talentBonus,
} from './engine.ts'
import { viewScene, type VariantNames } from '../pipeline/variants.ts'

/**
 * 变体条件里存的是 id，界面上要的是名字。
 *
 * 只在这一处做换算，别处一律用 id —— 变体的判定必须只看 id，
 * 否则改一个角色名就会让所有变体失效。
 */
function variantNames(blueprint: Blueprint, bible: WorldBible): VariantNames {
  const avatar: Record<string, string> = {}
  const talent: Record<string, string> = {}
  for (const av of blueprint.avatars ?? []) {
    const person = bible.characters.find((c) => c.id === av.characterId)
    avatar[av.id] = person?.name ?? av.id
    for (const t of av.talents) talent[t.id] = t.name
  }
  return { avatar, talent }
}

/** 玩家点了走不通的选项时抛出，API 层翻成 400。 */
export class PlayError extends Error {}

export interface PlayOptions {
  session: SessionData
  bible: WorldBible
  blueprint: Blueprint
  choiceId: string
  /** 一局最多走多少回合；不传用引擎默认值（设置面板里可改） */
  maxTurns?: number
}

export interface PlayResult {
  record: TurnRecord
  state: GameState
  ending?: Ending
  /** 读完这一回合后站在哪个段内选择点上 */
  checkpoint?: Checkpoint
  /** 本场还剩多少段没读 */
  remaining: number
}

export interface ReadOptions {
  session: SessionData
  bible: WorldBible
  blueprint: Blueprint
  /** 一局最多走多少回合；不传用引擎默认值。读这一口也要按同一个预算判结局 */
  maxTurns?: number
}

export interface ReadResult {
  state: GameState
  /** 这一口气新读到的原文（已套用身份变体） */
  passage: string[]
  beats: Beat[]
  npcs: NpcLine[]
  checkpoint?: Checkpoint
  remaining: number
  choices: Choice[]
  /**
   * 读到这一口刚好把终幕读完。
   *
   * 「先读下去」不进 playTurn，所以原来那条路完全不判结局：玩家把最后一屏读完，
   * 屏幕上是空白，剩下三个选项又都指向本场——只能原地打转，永远拿不到结局。
   * 结局判定跟着「读」一起走，才不会漏。
   */
  ending?: Ending
}

/** 这一段读到的原文里有哪些台词与分镜（按段落区间裁出来）。 */
function chunkLines(blueprint: Blueprint, bible: WorldBible, sceneId: string, state: GameState, from: number, upto: number, text: string): { beats: Beat[]; npcs: NpcLine[] } {
  const here = sceneOf(blueprint, sceneId)
  const npcs = (here?.lines ?? []).filter((l) => text.includes(l.line))
  const beats = scriptOf(blueprint, sceneId, bible.characters).filter((b) =>
    typeof b.para === 'number' ? b.para >= from && b.para < upto : text.includes(b.text.slice(0, 8)),
  )
  void state
  return { beats, npcs }
}

/**
 * 往下读一口气：读到下一个段内选择点，或一口气读到本场末尾。
 *
 * 不消耗回合、不掷骰、不改数值——只是把阅读游标往前推。
 */
export function readOn({ session, bible, blueprint, maxTurns }: ReadOptions): ReadResult {
  const step = advanceReading(blueprint, session.state)
  let state = step.state
  const here = currentScene(blueprint, state)
  const view = viewScene(here, state, undefined, variantNames(blueprint, bible))
  const passage = view.passage.slice(step.from, step.upto)
  const { beats, npcs } = chunkLines(blueprint, bible, here.id, state, step.from, step.upto, passage.join(''))

  /* 「先读下去」也要判结局：终幕读完的那一口就是收尾，不能把玩家留在空屏上。 */
  const hit = checkEnding(blueprint, state, maxTurns, bible.characters)
  const ending = hit ? hit.ending : undefined
  if (ending) state = { ...state, endingId: ending.id }

  session.state = state
  session.updatedAt = nowIso()
  return {
    state,
    passage,
    beats,
    npcs,
    ...(step.checkpoint ? { checkpoint: step.checkpoint } : {}),
    remaining: step.remaining,
    /* 已经收尾就不再给选项：点下去也没有下一屏了 */
    choices: ending ? [] : branchChoices(blueprint, state),
    ...(ending ? { ending } : {}),
  }
}

export function playTurn({ session, bible, blueprint, choiceId, maxTurns }: PlayOptions): PlayResult {
  const prev = session.state
  const before = currentScene(blueprint, prev)
  const branch = findBranch(blueprint, prev, choiceId)
  if (!branch) throw new PlayError('这个选项已经不在当前场景里了')
  const gap = requirementGap(prev, branch.requires)
  if (gap) throw new PlayError(`这条路还走不通：${gap}`)
  const target = sceneOf(blueprint, branch.to)
  if (!target) throw new PlayError('这个选项指向的场景不存在，请重新编译这本书')

  /* 「先读下去」不是一次抉择：它不换场、不检定、不给数值，只是让读者接着往下读。
     把它算成一回合，等于说「翻页也算行动」——所以回合数原地不动。 */
  const reading = target.id === before.id && !branch.check && !branch.effects && !branch.failEffects
  const turn = reading ? prev.turn : prev.turn + 1
  /* 检定吃主角能力的常驻加值：这就是「选一项能力」在规则上的重量 */
  const check = branch.check
    ? roll({
        seed: `${session.id}:${turn}:${branch.id}`,
        stat: branch.check.stat,
        dc: branch.check.dc,
        state: prev,
        bonus: talentBonus(blueprint, prev, branch.check.stat),
      })
    : undefined

  let delta: StateDelta = {}
  if (check) {
    delta = check.success ? branch.effects ?? {} : branch.failEffects ?? branch.effects ?? {}
  } else if (branch.effects) {
    delta = branch.effects
  }

  let state = applyDelta(prev, delta, blueprint)
  /* to 指向本场 = 「接着往下读」，不是换场 */
  const staying = target.id === before.id
  if (!staying) state = moveTo(state, blueprint, target.id)
  state = { ...state, turn }

  /* 结算之后才往下读：换场从新一场第一段读起，留在本场就从当前游标接着读 */
  let step = advanceReading(blueprint, state)
  state = step.state
  /*
   * 有一类数据会让玩家点出「空屏」：段内选择点恰好压在本场最后一段上，
   * 而它的某条分支又指回本场。此时本场正文早已读完，游标无处可推——
   * 屏幕上不出现新字，同一批选项原样再来一遍，点了等于没点。
   * 这在语义上和「章末选项指回本场」是同一件事：他就是想接着往下读。
   * 所以这里不丢一条空屏，而是顺着本场的主线接到下一场。
   */
  if (!step.paras.length && step.remaining === 0 && staying) {
    const onward = (before.branches ?? []).find((b) => b.kind === 'canon' && b.to !== before.id)
    const nextScene = onward ? sceneOf(blueprint, onward.to) : undefined
    if (nextScene) {
      state = moveTo(state, blueprint, nextScene.id)
      step = advanceReading(blueprint, state)
      state = step.state
    }
  }
  const here = currentScene(blueprint, state)
  /* 同一段原文在不同身份/能力/来路下可能读到不同的版本。
     没有变体命中时，这里返回的就是 passage 本身——原文一个字都没变。 */
  const view = viewScene(here, state, branch.id, variantNames(blueprint, bible))
  const passage = view.passage.slice(step.from, step.upto)
  const { beats, npcs } = chunkLines(blueprint, bible, here.id, state, step.from, step.upto, passage.join(''))

  const choices = branchChoices(blueprint, state)
  const hit = checkEnding(blueprint, state, maxTurns, bible.characters)
  const ending = hit ? hit.ending : undefined
  if (ending) state = { ...state, endingId: ending.id }

  const record: TurnRecord = {
    id: newId('turn'),
    turn,
    at: nowIso(),
    choiceId: branch.id,
    choiceText: branch.text,
    passage,
    beats,
    narration: passage.join('\n\n'),
    npcs,
    ...(check ? { check } : {}),
    delta,
    choices,
    sceneBefore: before.id,
    sceneAfter: here.id,
    fromPara: step.from,
    ...(step.checkpoint ? { checkpointId: step.checkpoint.id } : {}),
    ...(view.ids.length ? { variantIds: view.ids, variantEdits: view.edits } : {}),
  }

  session.turns.push(record)
  session.state = state
  session.updatedAt = nowIso()

  return {
    record,
    state,
    ...(ending ? { ending } : {}),
    ...(step.checkpoint ? { checkpoint: step.checkpoint } : {}),
    remaining: step.remaining,
  }
}

/** 当前场景的原文，用于「重读这一场」。 */
export function currentPassage(blueprint: Blueprint, state: GameState): string[] {
  return currentScene(blueprint, state).passage ?? []
}
