/**
 * 游玩期引擎：纯计算，不调用任何模型。
 *
 * 一本书在编译期就已经把场景、原文段落、选项、阈值、结局全部定好；
 * 玩家每做一个选择，这里只做三件事：判定 → 结算 → 翻到下一场的原文。
 * 因此「忠于原文」是结构性的——正文永远是 compile 阶段装订进去的小说原句。
 */

import type {
  Blueprint,
  Ending,
  GameState,
  NpcLine,
  SessionData,
  StateDelta,
  TurnRecord,
  WorldBible,
} from '../../../shared/types.ts'
import { newId, nowIso } from '../util/misc.ts'
import { scriptOf } from '../pipeline/beats.ts'
import {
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

  const turn = prev.turn + 1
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
  state = moveTo(state, blueprint, target.id)
  state = { ...state, turn }

  const choices = branchChoices(blueprint, state)
  const hit = checkEnding(blueprint, state, maxTurns)
  const ending = hit ? hit.ending : undefined
  if (ending) state = { ...state, endingId: ending.id }

  const passage = target.passage ?? []
  /* 同一场原文在不同身份/能力/来路下可能读到不同的版本。
     没有变体命中时，这里返回的就是 passage 本身——原文一个字都没变。 */
  const view = viewScene(target, state, branch.id, variantNames(blueprint, bible))
  const npcs: NpcLine[] = target.lines ?? []
  /* 分镜：老工程没有 script 时现拆一份，保证界面永远有旁白与台词可读 */
  const beats = scriptOf(blueprint, target.id, bible.characters)

  const record: TurnRecord = {
    id: newId('turn'),
    turn,
    at: nowIso(),
    choiceId: branch.id,
    choiceText: branch.text,
    passage: view.passage,
    beats,
    narration: view.passage.join('\n\n'),
    npcs,
    ...(check ? { check } : {}),
    delta,
    choices,
    sceneBefore: before.id,
    sceneAfter: target.id,
    ...(view.ids.length ? { variantIds: view.ids, variantEdits: view.edits } : {}),
  }

  session.turns.push(record)
  session.state = state
  session.updatedAt = nowIso()

  return { record, state, ...(ending ? { ending } : {}) }
}

/** 当前场景的原文，用于「重读这一场」。 */
export function currentPassage(blueprint: Blueprint, state: GameState): string[] {
  return currentScene(blueprint, state).passage ?? []
}
