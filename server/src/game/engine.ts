/**
 * 玩法引擎（纯函数 + 少量状态辅助）
 *
 * 这里没有智能体：只有状态、数值、检定与结局判定。智能体负责决定「发生了什么」，
 * 这一层负责决定「这件事在数值上意味着什么，以及什么时候算结束」。
 * 把两者分开，才能让规则可预测、可测试。
 */

import type {
  Avatar,
  AvatarOption,
  AvatarPick,
  Blueprint,
  Branch,
  BranchRequirement,
  Character,
  CheckOutcome,
  Checkpoint,
  Choice,
  Ending,
  GameLocation,
  GameState,
  NpcLine,
  Scene,
  StateDelta,
  Talent,
  WorldBible,
} from '../../../shared/types.ts'
import { talentSummary } from '../../../shared/types.ts'
import { clamp, seeded } from '../util/misc.ts'
import { evaluateCondition } from './conditions.ts'
import type { RosterChar } from './conditions.ts'

/** 人物卡上的四维 → 玩法数值。角色卡写的是汉语，玩法用英文 key。 */
const STAT_MAP: Record<string, string> = { 武略: 'vigor', 心性: 'will', 识见: 'insight', 机变: 'guile' }

export const MAX_TURNS = 240

/**
 * 开局。
 *
 * `pick` 是玩家在书店里挑的那个人与那项能力。它决定两件事：
 * 一开始你手里有多少本事（人物卡 + 主角加成 + 能力的一次性加成），
 * 以及这台机器知道「你是谁」——之后所有人的专属选项都靠这个判断。
 *
 * 不传 `pick` 时退回老行为（扮演人物表里那个 role === 'player' 的人），
 * 这样旧存档和没铸出主角的书都还能玩。
 */
export function initState(bible: WorldBible, blueprint: Blueprint, pick?: AvatarPick): GameState {
  const opening = blueprint.scenes.find((s) => s.id === blueprint.opening.sceneId) ?? blueprint.scenes[0]
  const stats: Record<string, number> = {}
  /* start 缺席时按 0 起：模型给的属性表未必每一条都写了起始值，
     留成 undefined 会让左栏显示成「undefined/10」，也会让后面所有加法变成 NaN。 */
  for (const def of blueprint.systems.stats) stats[def.key] = def.start ?? 0
  const clocks: Record<string, number> = {}
  for (const def of blueprint.systems.clocks) clocks[def.key] = def.start ?? 0

  const avatar = pick ? (blueprint.avatars ?? []).find((a) => a.id === pick.avatarId) : undefined
  const talent = avatar ? avatar.talents.find((t) => t.id === pick?.talentId) : undefined
  const player = playerCharacter(bible, blueprint, { avatarId: avatar?.id })

  if (player) {
    for (const [cn, key] of Object.entries(STAT_MAP)) {
      const def = blueprint.systems.stats.find((s) => s.key === key)
      if (!def) continue
      const sheet = player.stats[cn]
      if (typeof sheet === 'number') {
        stats[key] = clamp(Math.round(def.min + (sheet / 9) * (def.max - def.min)), def.min, def.max)
      }
    }
  }
  /* 主角加成：同一个配角被写成主角时，该有他的一点底子 */
  for (const [key, value] of Object.entries(avatar?.stats ?? {})) {
    const def = blueprint.systems.stats.find((s) => s.key === key)
    if (def) stats[key] = clamp((stats[key] ?? def.start) + value, def.min, def.max)
  }

  const agenda = opening ? [opening.objective] : []
  const state: GameState = {
    turn: 0,
    actId: opening?.actId ?? blueprint.acts[0]?.id ?? 'act_1',
    sceneId: opening?.id ?? blueprint.scenes[0]?.id ?? 'scene_1',
    locationId: opening?.locationId ?? bible.locations[0]?.id ?? 'loc_1',
    stats,
    clocks,
    inventory: [],
    flags: {},
    relations: {},
    agenda,
    foreshadow: [],
    visitedScenes: opening ? [opening.id] : [],
    cursor: 0,
    ...(avatar ? { avatarId: avatar.id } : {}),
    ...(talent ? { talentId: talent.id } : {}),
  }

  /* 主角自带的物件与「非要走不可」的那件事 */
  for (const id of avatar?.items ?? []) state.inventory.push({ itemId: id, qty: 1 })
  if (avatar?.drive) state.agenda = [avatar.drive, ...state.agenda].slice(0, 5)

  /* 能力的一次性加成在这里落地——只落一次，所以只在开局算 */
  const granted = talent?.grant ? applyDelta(state, talent.grant, blueprint) : state
  return granted
}

/** 当前扮演的人：主角铸形给的人优先，否则退回人物表里标了 player 的那个。 */
export function playerCharacter(bible: WorldBible, blueprint: Blueprint, pick?: { avatarId?: string | undefined }): Character | undefined {
  const avatar = pick?.avatarId ? (blueprint.avatars ?? []).find((a) => a.id === pick.avatarId) : undefined
  if (avatar) {
    const found = bible.characters.find((c) => c.id === avatar.characterId)
    if (found) return found
  }
  return bible.characters.find((c) => c.role === 'player') ?? bible.characters[0]
}

/** 存档里记着的主角，取回它的完整定义。 */
export function avatarOf(blueprint: Blueprint, state: GameState): Avatar | undefined {
  if (!state.avatarId) return undefined
  return (blueprint.avatars ?? []).find((a) => a.id === state.avatarId)
}

/** 存档里记着的能力。 */
export function talentOf(blueprint: Blueprint, state: GameState): Talent | undefined {
  const avatar = avatarOf(blueprint, state)
  if (!avatar || !state.talentId) return undefined
  return avatar.talents.find((t) => t.id === state.talentId)
}

/** 能力给某一维检定的常驻加值。 */
export function talentBonus(blueprint: Blueprint, state: GameState, stat: string): number {
  const talent = talentOf(blueprint, state)
  return talent?.bonus && talent.bonus.stat === stat ? talent.bonus.value : 0
}

/**
 * 开局可选的名单：给前端的「选人」页面用。
 *
 * 能力的一句话说明（`summary`）在这里算好，因为前端不该重复实现一遍
 * 「这条能力到底改了什么」——那是规则层的事。
 */
export function avatarOptions(bible: WorldBible, blueprint: Blueprint): AvatarOption[] {
  const avatars = blueprint.avatars ?? []
  return avatars.map((a) => {
    const person = bible.characters.find((c) => c.id === a.characterId)
    return {
      avatar: a,
      name: person?.name ?? a.characterId,
      hue: person?.hue ?? 30,
      title: person?.title ?? '',
      appearance: person?.appearance ?? '',
      talents: a.talents.map((t) => ({
        ...t,
        summary: talentSummary(t, blueprint.systems.stats, blueprint.systems.clocks, bible.items),
      })),
    }
  })
}

export function statDefs(blueprint: Blueprint) {
  return blueprint.systems.stats
}

export function clockDefs(blueprint: Blueprint) {
  return blueprint.systems.clocks
}

export function scene(blueprint: Blueprint, id: string): Scene | undefined {
  return blueprint.scenes.find((s) => s.id === id)
}

export function currentScene(blueprint: Blueprint, state: GameState): Scene {
  return scene(blueprint, state.sceneId) ?? blueprint.scenes[0]!
}

export function location(bible: WorldBible, id: string): GameLocation | undefined {
  return bible.locations.find((l) => l.id === id)
}

export function character(bible: WorldBible, id: string): Character | undefined {
  return bible.characters.find((c) => c.id === id)
}

/** 当前场景的出口，转成可点的选项。 */
export function exitChoices(blueprint: Blueprint, state: GameState): Choice[] {
  const here = currentScene(blueprint, state)
  return here.exits.slice(0, 3).map((exit, i) => {
    const target = scene(blueprint, exit.to)
    const label = (exit.label || '').trim()
    const text = label && target && !label.includes(target.title) ? `${label}——${target.title}` : label || (target ? `前往${target.title}` : '继续往前')
    return {
      id: `exit_${i + 1}`,
      text,
      intent: '移动',
    }
  })
}

/* ─────────────────────────── 分支 ─────────────────────────── */

/** 条件是否满足；不满足时返回一句给玩家看的理由。 */
export function requirementGap(state: GameState, req: BranchRequirement | undefined): string | null {
  if (!req) return null
  if (req.avatar && req.avatar !== state.avatarId) return '你不是那个人'
  if (req.talent && req.talent !== state.talentId) return '你没学过这一手'
  if (req.stat && req.min !== undefined) {
    const value = state.stats[req.stat] ?? 0
    if (value < req.min) return `${statLabel(req.stat)}不足 ${req.min}（你现在 ${value}）`
  }
  if (req.flag && !state.flags[req.flag]) return '你还没有拿到那个把柄'
  if (req.item && !state.inventory.some((i) => i.itemId === req.item)) return '你身上没有那样东西'
  if (req.visited && !state.visitedScenes.includes(req.visited)) return '你还没去过那个地方'
  return null
}

/**
 * 当前场景的选项，附带可用性与检定信息。
 *
 * 两类门槛在界面上的待遇不一样：
 * - `requires.avatar` 不匹配：**这条根本不出现**。你不是那个人，
 *   就不该看见那条路的影子——摆一排灰选项只会让玩家觉得自己玩错了人。
 * - `requires.talent` 不匹配：**灰显 + 说清理由**。能力是自己选的，
 *   取舍必须看得见，否则玩家不知道自己错过了什么。
 */
export function branchChoices(blueprint: Blueprint, state: GameState): Choice[] {
  const here = currentScene(blueprint, state)
  const out: Choice[] = []
  for (const b of activeBranches(here, state)) {
    if (b.requires?.avatar && b.requires.avatar !== state.avatarId) continue
    const gap = requirementGap(state, b.requires)
    out.push({
      id: b.id,
      text: b.text,
      intent: b.intent,
      kind: b.kind,
      locked: Boolean(gap),
      ...(gap ? { hint: b.hint || gap } : b.hint ? { hint: b.hint } : {}),
      ...(b.check ? { check: { stat: b.check.stat, label: statLabel(b.check.stat), dc: b.check.dc } } : {}),
    })
  }
  /* 选项要能一屏读完。原典那条永远留下——读者得知道「顺着书走」是哪一条；
     其余的按「能点的在前、锁着的在后」排，锁着的最多留两条：
     摆一排灰选项只会让人觉得自己玩错了，留两条是提醒「还有别的活法」。 */
  const canon = out.filter((c) => c.kind === 'canon').slice(0, 2)
  const open = out.filter((c) => c.kind !== 'canon' && !c.locked)
  const shut = out.filter((c) => c.kind !== 'canon' && c.locked).slice(0, 2)
  return [...canon, ...open, ...shut].slice(0, 5)
}/**
 * 找到一条选项。
 *
 * 这里也要挡住「不是你的那条路」：`branchChoices` 只是不显示，
 * 但请求是可以伪造的——规则必须在服务端说最后一句。
 */
export function findBranch(blueprint: Blueprint, state: GameState, branchId: string): Branch | undefined {
  const here = currentScene(blueprint, state)
  const branch = activeBranches(here, state).find((b) => b.id === branchId)
  if (!branch) return undefined
  if (branch.requires?.avatar && branch.requires.avatar !== state.avatarId) return undefined
  return branch
}

export interface RollOptions {
  /** 随机种子：同一回合重放结果一致，便于调试与复现 */
  seed: string
  stat: string
  dc: number
  state: GameState
  /** 主角能力带来的常驻加值 */
  bonus?: number
}

/** 20 面骰 + 属性修正 vs 难度。属性越高越稳，但永远有翻车的可能。 */
export function roll({ seed, stat, dc, state, bonus = 0 }: RollOptions): CheckOutcome {
  const rng = seeded(seed)
  const roll = 1 + Math.floor(rng() * 20)
  const value = state.stats[stat] ?? 5
  const total = roll + Math.round(value / 2) + bonus
  const success = roll === 20 ? true : roll === 1 ? false : total >= dc
  const label = statLabel(stat)
  return {
    stat,
    label,
    roll,
    dc,
    total,
    success,
    ...(bonus ? { bonus } : {}),
    note: roll === 20 ? '天命站在你这边。' : roll === 1 ? '最坏的那种可能发生了。' : success ? '勉强撑住。' : '差了一口气。',
  }
}

function statLabel(stat: string): string {
  switch (stat) {
    case 'vigor':
      return '元气'
    case 'will':
      return '心志'
    case 'insight':
      return '洞察'
    case 'guile':
      return '机变'
    default:
      return stat
  }
}

/** 把 delta 落到状态上，返回新状态（不修改入参）。所有数值都会夹到合法区间。 */
export function applyDelta(state: GameState, delta: StateDelta, blueprint: Blueprint): GameState {
  const next: GameState = {
    ...state,
    stats: { ...state.stats },
    clocks: { ...state.clocks },
    inventory: state.inventory.map((i) => ({ ...i })),
    flags: { ...state.flags },
    relations: { ...state.relations },
    agenda: state.agenda.slice(),
    foreshadow: state.foreshadow.slice(),
    visitedScenes: state.visitedScenes.slice(),
  }

  for (const [key, value] of Object.entries(delta.stats ?? {})) {
    const def = blueprint.systems.stats.find((s) => s.key === key)
    const fallback = def ?? { min: 0, max: 10 }
    next.stats[key] = clamp((next.stats[key] ?? 0) + value, fallback.min, fallback.max)
  }
  for (const [key, value] of Object.entries(delta.clocks ?? {})) {
    const def = blueprint.systems.clocks.find((c) => c.key === key)
    next.clocks[key] = clamp((next.clocks[key] ?? 0) + value, 0, def?.max ?? 10)
  }
  for (const add of delta.inventoryAdd ?? []) {
    const found = next.inventory.find((i) => i.itemId === add.itemId)
    if (found) found.qty += add.qty
    else next.inventory.push({ itemId: add.itemId, qty: add.qty })
  }
  for (const rm of delta.inventoryRemove ?? []) {
    const found = next.inventory.find((i) => i.itemId === rm.itemId)
    if (!found) continue
    found.qty -= rm.qty
    if (found.qty <= 0) next.inventory = next.inventory.filter((i) => i.itemId !== rm.itemId)
  }
  for (const [key, value] of Object.entries(delta.flags ?? {})) next.flags[key] = value
  for (const [key, value] of Object.entries(delta.relations ?? {})) {
    /* 关系是一个**累积**的量，不是单次增量的幅度。
       以前这里按 ±5 夹，而结局条件写的是「好感度 >= 60」——60 这个数永远到不了，
       那个结局从数学上就不可能发生。这里改成夹的是**总值**的去向（-100..100），
       单次增量只是往里加的一笔。 */
    next.relations[key] = clamp((next.relations[key] ?? 0) + value, -100, 100)
  }
  if (delta.agendaAdd?.length) {
    for (const item of delta.agendaAdd) if (!next.agenda.includes(item)) next.agenda.push(item)
  }
  if (delta.agendaDone?.length) {
    next.agenda = next.agenda.filter((item) => !delta.agendaDone!.some((done) => item.includes(done) || done.includes(item)))
  }
  if (delta.foreshadowAdd?.length) {
    for (const hook of delta.foreshadowAdd) if (!next.foreshadow.includes(hook)) next.foreshadow.push(hook)
    next.foreshadow = next.foreshadow.slice(-6)
  }
  if (delta.sceneId && scene(blueprint, delta.sceneId)) moveTo(next, blueprint, delta.sceneId)
  if (delta.endingId) next.endingId = delta.endingId
  return next
}

/** 移动：同步场景 / 幕 / 地点 / 已访记录 / 目标。 */
export function moveTo(state: GameState, blueprint: Blueprint, sceneId: string): GameState {
  const target = scene(blueprint, sceneId)
  if (!target) return state
  state.sceneId = target.id
  state.actId = target.actId
  state.locationId = target.locationId
  /* 新的一场从第一段读起；上一场停在哪一个选择点上不再作数 */
  state.cursor = 0
  delete state.checkpointId
  if (!state.visitedScenes.includes(target.id)) state.visitedScenes.push(target.id)
  if (!state.agenda.includes(target.objective)) state.agenda = [target.objective, ...state.agenda].slice(0, 5)
  return state
}

/* ─────────────────────────── 阅读与段内选择点 ─────────────────────────── */

/** 这一场的段内选择点，按出现位置排序。 */
export function sceneCheckpoints(here: Scene): Checkpoint[] {
  return (here.checkpoints ?? []).slice().sort((a, b) => a.para - b.para)
}

/** 玩家此刻站在哪个选择点上（读到了它那一句之后）。 */
export function activeCheckpoint(here: Scene, state: GameState): Checkpoint | undefined {
  if (!state.checkpointId) return undefined
  return (here.checkpoints ?? []).find((c) => c.id === state.checkpointId)
}

/** 接下来该给哪些选项：站在段内选择点上就是它的，否则是这一场读完后的。 */
export function activeBranches(here: Scene, state: GameState): Branch[] {
  const cp = activeCheckpoint(here, state)
  return cp ? cp.branches : (here.branches ?? [])
}

/** 本场还剩多少段没读。 */
export function remainingParas(here: Scene, state: GameState): number {
  return Math.max(0, here.passage.length - Math.max(0, state.cursor))
}

/** 下一口气读到哪一段为止（含），以及读完后会站在哪个选择点上。 */
function readTarget(here: Scene, state: GameState): { upto: number; checkpoint?: Checkpoint } {
  const total = here.passage.length
  const cursor = Math.min(Math.max(0, state.cursor), total)
  const cp = sceneCheckpoints(here).find((c) => c.para >= cursor && c.id !== state.checkpointId)
  if (cp) return { upto: Math.min(total, cp.para + 1), checkpoint: cp }
  return { upto: total }
}

export interface ReadStep {
  state: GameState
  /** 这一口气新读到的原文段落（未套用身份变体） */
  paras: string[]
  /** 从第几段读起（含）与读到第几段为止（不含）——套变体时按这个区间切片 */
  from: number
  upto: number
  /** 读完后站在哪个选择点上（没有就是读到了本场末尾） */
  checkpoint?: Checkpoint
  /** 本场还剩多少段没读 */
  remaining: number
}

/**
 * 往下读一口气：读到下一个段内选择点为止，或者一口气读到本场末尾。
 *
 * 这一步不改任何数值、不掷骰、不换场——它只推进阅读游标。
 * 段内选择点就是靠它落地的：一章两万字不必等读完全部才做选择，
 * 读到那一句就能选，而且选项仍然锚在原文上。
 */
export function advanceReading(blueprint: Blueprint, state: GameState): ReadStep {
  const here = currentScene(blueprint, state)
  const total = here.passage.length
  const from = Math.min(Math.max(0, state.cursor), total)
  const target = readTarget(here, state)
  const next: GameState = { ...state, cursor: target.upto }
  if (target.checkpoint) next.checkpointId = target.checkpoint.id
  else delete next.checkpointId
  return {
    state: next,
    paras: here.passage.slice(from, target.upto),
    from,
    upto: target.upto,
    ...(target.checkpoint ? { checkpoint: target.checkpoint } : {}),
    remaining: Math.max(0, total - target.upto),
  }
}

export interface EndingHit {
  ending: Ending
  reason: string
}

/**
 * 一局给多少回合。
 *
 * 回合不是按「场」烧的，是按「选择点」烧的：一场里往往有两三个段内选择点，
 * 每个都是一回合。所以固定写死一个数，书一长就会在离结局一两场的地方把人掐断——
 * 这不是「故事该收尾了」，是预算不够。篇幅决定下限，设置值只能往上加。
 */
export function turnBudget(blueprint: Blueprint, configured = MAX_TURNS): number {
  const sceneCount = blueprint.scenes?.length ?? 0
  /* 一场给三回合：够把这一场的段内选择点走完，再挪到下一场 */
  const floor = Math.max(MAX_TURNS, Math.ceil(sceneCount * 3))
  return Math.max(configured, floor)
}

/** 结局判定：数值崩盘 / 危机满 / 走到终幕 / 超时。 */
export function checkEnding(
  blueprint: Blueprint,
  state: GameState,
  maxTurns = MAX_TURNS,
  roster?: RosterChar[],
): EndingHit | null {
  const budget = turnBudget(blueprint, maxTurns)

  /** 现造一个收尾，用在「书里没有应付得了这个场面」的时候。 */
  const synth = (kind: Ending['kind'], title: string, reason: string): EndingHit => ({
    ending: { id: `ending_${kind}_auto`, title, kind, condition: reason, epilogue: reason },
    reason,
  })

  /**
   * 挑结局：条件成立的那个优先。
   *
   * kinds 是「这个场面下哪几种基调说得通」：数值崩盘只可能是 bad，
   * 读完全书则哪一种都可能。
   *
   * 难点在「条件判断不了」（unknown）这一档，它有两种情况，必须分开处理：
   *   a) 条件纯粹是人话（「走完终幕」「没走完」）——作者拿它当判据，
   *      求值器看不懂是求值器的局限，**照书里写的用**；
   *   b) 条件里有能解析的量、只是**这一次没对上**（「赵玉琪好感度 >= 60」而好感只有 1）
   *      ——这就是不成立，绝不能把「烟总其人」发给一个没到 60 的人。
   * 区分办法：把这个条件按「所有状态量都是 0/false」再算一遍——
   * 只要那一遍能得出 true 或 false，说明它是可解析的（b）；两遍都是 unknown 才是（a）。
   *
   * 但 (a) 还得分清「真的是人话」和「写了一个全书都不存在的量」：
   * `flags.zhengbin_grudge >= 2` 语法上完全可解析，只是这个 flag 从没被写过；
   * 空状态下算它，还是 unknown（flag 不存在 → 解析不出值）。
   * 这种句子里是有 `>=` 比较符的，它不是人话，是一个**永远不会成立的判据**。
   * 所以 (a) 再收一道：句子里出现了比较符或已知表名，就不许当人话放行。
   */
  const looksLikeProse = (condition: string): boolean => {
    const c = (condition ?? '').trim()
    if (!c) return true
    /* 有比较符，或在引用状态表，就不是大白话 */
    if (/[<>=≥≤≠]|==|!=/.test(c)) return false
    if (/\b(flags|clocks|relations|stats)\./.test(c)) return false
    return true
  }
  const verdictOf = (e: Ending) => evaluateCondition(e.condition, state, roster)
  const isComputable = (e: Ending): boolean => {
    const blank: GameState = {
      ...state,
      stats: Object.fromEntries(Object.keys(state.stats ?? {}).map((k) => [k, 0])),
      clocks: Object.fromEntries(Object.keys(state.clocks ?? {}).map((k) => [k, 0])),
      relations: Object.fromEntries(Object.keys(state.relations ?? {}).map((k) => [k, 0])),
      flags: Object.fromEntries(Object.keys(state.flags ?? {}).map((k) => [k, false])),
    }
    return evaluateCondition(e.condition, blank, roster) !== 'unknown'
  }
  const best = (kinds: Ending['kind'][], title: string, reason: string): EndingHit => {
    const pool = blueprint.endings.filter((e) => kinds.includes(e.kind))
    const yes = pool.find((e) => verdictOf(e) === true)
    if (yes) return { ending: yes, reason: `${reason}（${yes.condition}）` }
    /* a) 条件全是人话：照书里写的用 */
    const prose = pool.find((e) => verdictOf(e) === 'unknown' && !isComputable(e) && looksLikeProse(e.condition))
    if (prose) return { ending: prose, reason: `${reason}（按书里的条件：${prose.condition}）` }
    /* b) 条件可解析但没满足、或压根解析不出来：给一个老实的合成结局 */
    return synth(kinds[0] ?? 'neutral', title, reason)
  }

  if (state.endingId) {
    const found = blueprint.endings.find((e) => e.id === state.endingId)
    if (found) return { ending: found, reason: '司命判定故事走到尽头' }
  }

  const burnedStat = blueprint.systems.stats.find((d) => (state.stats[d.key] ?? d.min) <= d.min)
  if (burnedStat) return best(['bad'], '力竭', `${burnedStat.label}耗尽了`)

  const maxedClock = blueprint.systems.clocks.find((d) => (state.clocks[d.key] ?? 0) >= d.max)
  if (maxedClock && blueprint.endings.some((e) => e.kind === 'bad')) {
    return best(['bad'], '危机临头', `${maxedClock.label}积累到了极限`)
  }

  const lastAct = blueprint.acts[blueprint.acts.length - 1]
  if (lastAct) {
    const lastScene = blueprint.scenes.filter((s) => s.actId === lastAct.id).pop()
    /* 半本书：走到末尾只是「读到这儿」，不判通关——续编之后还能接着读 */
    const partial = typeof blueprint.coverage?.total === 'number' && blueprint.coverage.to < blueprint.coverage.total
    /* 是「读完」最后一场，不是「走进」最后一场：
       刚踏进终幕就说通关，等于把这本书的最后几段原文扣下了。 */
    const finished = !!lastScene && lastScene.id === state.sceneId && state.cursor >= (lastScene.passage?.length ?? 0)
    if (lastScene && finished && state.turn >= 4 && !partial) {
      return best(['good', 'secret', 'bad', 'neutral'], '走到最后', '你读完了最后一场')
    }
  }

  if (state.turn >= budget) return best(['neutral'], '到此为止', '故事该收尾了')
  return null
}

/** 给智能体看的状态摘要：只给决策需要的东西，不给整份存档。 */
export function stateBrief(bible: WorldBible, blueprint: Blueprint, state: GameState) {
  const here = currentScene(blueprint, state)
  const loc = location(bible, here.locationId)
  return {
    turn: state.turn,
    act: blueprint.acts.find((a) => a.id === state.actId)?.title ?? state.actId,
    scene: {
      id: here.id,
      title: here.title,
      summary: here.summary,
      atmosphere: here.atmosphere,
      objective: here.objective,
      location: loc ? `${loc.name}（${loc.atmosphere}）` : here.locationId,
      exits: here.exits.map((e) => ({ to: e.to, label: e.label })),
      participants: here.participants,
    },
    stats: blueprint.systems.stats.map((d) => ({ key: d.key, label: d.label, value: state.stats[d.key] ?? d.start, max: d.max })),
    clocks: blueprint.systems.clocks.map((d) => ({ key: d.key, label: d.label, value: state.clocks[d.key] ?? 0, max: d.max })),
    inventory: state.inventory.map((i) => ({ item: bible.items.find((it) => it.id === i.itemId)?.name ?? i.itemId, qty: i.qty })),
    relations: state.relations,
    agenda: state.agenda,
    foreshadow: state.foreshadow,
    visited: state.visitedScenes.length,
  }
}

/** 参与本回合的 NPC：场景在场者 + 司命点名的人。主角本人不在其中。 */
export function npcPool(bible: WorldBible, blueprint: Blueprint, state: GameState, activated: string[]): Character[] {
  const here = currentScene(blueprint, state)
  const ids = new Set([...here.participants, ...activated])
  const me = playerCharacter(bible, blueprint, { avatarId: state.avatarId })
  if (me) ids.delete(me.id)
  const out: Character[] = []
  for (const id of ids) {
    const c = character(bible, id)
    if (c) out.push(c)
  }
  return out.slice(0, 3)
}

export function npcLineOrFallback(c: Character, reason: string): NpcLine {
  return { characterId: c.id, name: c.name, line: reason, mood: '冷淡' }
}
