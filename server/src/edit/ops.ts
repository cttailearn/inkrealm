/**
 * 关卡编辑器 · 改动落地
 *
 * 编译完成之后，蓝图就是一份普通数据：作者可以自己改分支、加分支、删分支，
 * 拆分/合并/删除场景，也可以让「分支设计师」在一个场景里补几条路。这里只做三件事：
 *   1. 校验（目标场景必须存在、文字不能空、id 不能撞）
 *   2. 落盘（调用方负责 writeBlueprint）
 *   3. 保持不变量（每个场景至少一条 canon，secret 必须有 requires 与 hint）
 *
 * 注意：正文 passage 不在这里改——那是原文，要改只能走编译期的「原文校订者」。
 * 拆分与合并只搬动原文段落的位置与归属，一个字都不改。
 */

import type {
  Blueprint,
  Branch,
  BranchDraft,
  BranchProposal,
  BranchSuggestResult,
  Character,
  Checkpoint,
  Scene,
  ScenePatch,
  StateDelta,
  WorldBible,
} from '../../../shared/types.ts'
import { askJson } from '../agents/role.ts'
import { agentSystem } from '../agents/prompts-store.ts'
import type { Backend } from '../llm/backend.ts'
import { coerceBranches } from '../pipeline/coerce.ts'
import { asRecord, asString, asStringArray } from '../util/json.ts'
import { newId } from '../util/misc.ts'

/** 编辑器里的可读错误：直接展示给用户，不吞掉。 */
export class EditError extends Error {}

const KINDS: Branch['kind'][] = ['canon', 'side', 'secret', 'leave']

function sceneOf(bp: Blueprint, sceneId: string): Scene {
  const found = bp.scenes.find((s) => s.id === sceneId)
  if (!found) throw new EditError('没有这一场（可能刚被重新编译过，刷新一下）')
  return found
}

function cloneBranch(b: Branch): Branch {
  return {
    ...b,
    ...(b.requires ? { requires: { ...b.requires } } : {}),
    ...(b.check ? { check: { ...b.check } } : {}),
    ...(b.effects ? { effects: { ...b.effects } } : {}),
    ...(b.failEffects ? { failEffects: { ...b.failEffects } } : {}),
    ...(b.covers ? { covers: b.covers.slice() } : {}),
  }
}

function cloneCheckpoint(c: Checkpoint): Checkpoint {
  return { ...c, branches: c.branches.map(cloneBranch) }
}

/** 分支 id 要稳定且不撞：br_<scene>_<n>。 */
function nextBranchId(scene: Scene, hint = 'new'): string {
  const used = new Set<string>()
  for (const b of scene.branches) used.add(b.id)
  for (const c of scene.checkpoints ?? []) for (const b of c.branches) used.add(b.id)
  let n = scene.branches.length + 1
  let id = `br_${scene.id}_${hint}${n}`
  while (used.has(id)) {
    n += 1
    id = `br_${scene.id}_${hint}${n}`
  }
  return id
}

/**
 * 修一次数据：早期版本「AI 补分支」可能给同一场补出重复 id，
 * 而游玩期是按 id 找分支的，重复会让选项点不动。这里就地改名，返回是否改过。
 */
export function repairBranchIds(bp: Blueprint): boolean {
  let changed = false
  for (const scene of bp.scenes) {
    const seen = new Set<string>()
    const fix = (branch: Branch, pool: Branch[]): void => {
      if (!seen.has(branch.id)) {
        seen.add(branch.id)
        return
      }
      let n = pool.length + 1
      let id = `br_${scene.id}_dup${n}`
      while (seen.has(id)) {
        n += 1
        id = `br_${scene.id}_dup${n}`
      }
      branch.id = id
      seen.add(id)
      changed = true
    }
    for (const branch of scene.branches) fix(branch, scene.branches)
    for (const cp of scene.checkpoints ?? []) for (const branch of cp.branches) fix(branch, cp.branches)
  }
  return changed
}

/**
 * 修一次数据：章末选项的 to 指向本场。返回改了几条。
 *
 * 「to 指向本场」在段内选择点里是合法的（那是「读完这一场再选」）。
 * 但章末选项是在本场最后一个字读完之后才出现的：选了它，游标已经在末尾，
 * 读出来的是空段落、选项原样再出现一遍、场景也不换——玩家点下去什么都不会发生。
 *
 * 智能体写章末选项时很容易犯这个错：它想写的是「先做这件事，然后接着往下读」，
 * 却把 to 填成了本场。这里把这类分支改成本场主线接下去的那一场
 * （优先取本场 canon 分支指向的场景，没有就取蓝图里的下一场），
 * 语义就变成「在本场末尾做了这件事，然后接着往下读」。
 *
 * 用户在编辑器里亲手写的分支（by === 'author'）一律不动——
 * 他可能真的想要一个「留在原地再想想」的选项。
 * 最后一场没有下一场，也保持原样：那里本来就只剩结局。
 */
export function repairSelfLoops(bp: Blueprint): number {
  let fixed = 0
  bp.scenes.forEach((scene, index) => {
    /*
     * 接去哪里：主线的下一场。
     *
     * 蓝图的 scenes 数组就是阅读顺序，所以默认取数组里的下一场；
     * 如果这一场的 canon 指向更后面的一场（跨幕、跳章），以 canon 为准。
     * 两者都没有——也就是最后一场——就不改：那里本来就只剩结局。
     * 特别注意不能拿「canon 指向前面」当目标：那是回环，玩家会被送回开头。
     */
    const at = new Map(bp.scenes.map((s, i) => [s.id, i]))
    const canon = scene.branches.find((b) => b.kind === 'canon' && b.to && b.to !== scene.id)
    const canonAt = canon ? (at.get(canon.to) ?? -1) : -1
    const next = canonAt > index ? bp.scenes[canonAt] : bp.scenes[index + 1]
    if (!next || next.id === scene.id) return
    for (const branch of scene.branches) {
      if (branch.to !== scene.id) continue
      if (branch.by === 'author') continue
      branch.to = next.id
      fixed += 1
    }
    /*
     * 段内选择点也可能压在本场最后一段上——那时它和章末选项是同一个位置：
     * 本场正文已经读完，选一条「留在本场」只会推进一个空游标，
     * 屏幕上没有新字、选项原样再来一遍。这类分支同样改成「接着往下读」。
     * 早于末段的段内选择点不动：那里「留在本场」是真的还有下一段可读。
     */
    const last = scene.passage.length - 1
    for (const cp of scene.checkpoints ?? []) {
      if (cp.para < last) continue
      for (const branch of cp.branches) {
        if (branch.to !== scene.id) continue
        if (branch.by === 'author') continue
        branch.to = next.id
        fixed += 1
      }
    }
  })
  return fixed
}

/**
 * 读蓝图时顺手做的一次性修复，返回是否改过。
 *
 * 两类历史遗留：重复的分支 id（点不动）与指向本场的章末选项（点了没反应）。
 * 都是智能体写出来的东西、都有唯一正确的修法，所以不值得让作者手工改。
 */
export function repairBlueprint(bp: Blueprint): boolean {
  const ids = repairBranchIds(bp)
  const loops = repairSelfLoops(bp) > 0
  return ids || loops
}

function cleanItems(raw: unknown): { itemId: string; qty: number }[] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  const out: { itemId: string; qty: number }[] = []
  for (const entry of list) {
    if (typeof entry === 'string') {
      const itemId = entry.trim()
      if (itemId) out.push({ itemId, qty: 1 })
      continue
    }
    const rec = asRecord(entry)
    const itemId = asString(rec['itemId']) || asString(rec['id'])
    if (!itemId) continue
    out.push({ itemId, qty: Math.max(1, Math.min(9, Math.trunc(Number(rec['qty']) || 1))) })
  }
  return out
}

function cleanDelta(raw: unknown): StateDelta | undefined {
  const rec = asRecord(raw)
  const out: StateDelta = {}
  const stats = asRecord(rec['stats'])
  if (Object.keys(stats).length) out.stats = Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, Math.trunc(Number(v) || 0)]))
  const clocks = asRecord(rec['clocks'])
  if (Object.keys(clocks).length) out.clocks = Object.fromEntries(Object.entries(clocks).map(([k, v]) => [k, Math.trunc(Number(v) || 0)]))
  const add = cleanItems(rec['inventoryAdd'])
  if (add.length) out.inventoryAdd = add
  const rm = cleanItems(rec['inventoryRemove'])
  if (rm.length) out.inventoryRemove = rm
  const flags = asRecord(rec['flags'])
  if (Object.keys(flags).length) out.flags = Object.fromEntries(Object.entries(flags).map(([k, v]) => [k, Boolean(v)]))
  const note = asString(rec['note'])
  if (note) out.note = note
  return Object.keys(out).length ? out : undefined
}

/**
 * 把一次提交整理成合法分支；不合法就抛可读错误，不做静默丢弃。
 *
 * `requires` 必须原样带走 avatar / talent：这两项是「这条支线只给某个主角」
 * 的唯一依据，早期版本把它们漏掉了，于是作者一保存，身份门槛就被悄悄抹平，
 * 连带「隐秘分支必须有条件」这条校验也会把合法的隐秘支线拒之门外。
 */
export function normalizeBranch(bp: Blueprint, scene: Scene, draft: Partial<BranchDraft>, id: string, by: Branch['by'] = 'author'): Branch {
  const text = String(draft.text ?? '').trim().slice(0, 60)
  if (!text) throw new EditError('选项文字不能为空')
  const to = String(draft.to ?? '').trim()
  if (!to) throw new EditError(`「${text}」还没选它通向哪一场`)
  if (!bp.scenes.some((s) => s.id === to)) throw new EditError(`「${text}」指向的场景不存在：${to}`)
  const kind = (KINDS.includes(draft.kind as Branch['kind']) ? draft.kind : 'side') as Branch['kind']
  const check = draft.check && String(draft.check.stat ?? '').trim()
    ? { stat: String(draft.check.stat).trim(), dc: Math.max(2, Math.min(30, Math.trunc(Number(draft.check.dc) || 10))) }
    : undefined
  const min = draft.requires?.min
  const req = draft.requires
  const requires =
    req && (req.stat || req.flag || req.item || req.visited || req.avatar || req.talent)
      ? {
          ...(req.stat ? { stat: String(req.stat) } : {}),
          ...(typeof min === 'number' && Number.isFinite(min) ? { min: Math.max(0, Math.min(30, Math.trunc(min))) } : {}),
          ...(req.flag ? { flag: String(req.flag) } : {}),
          ...(req.item ? { item: String(req.item) } : {}),
          ...(req.visited ? { visited: String(req.visited) } : {}),
          ...(req.avatar ? { avatar: String(req.avatar) } : {}),
          ...(req.talent ? { talent: String(req.talent) } : {}),
        }
      : undefined
  if (kind === 'secret' && !requires) {
    throw new EditError('隐秘分支要有条件（属性下限 / 印记 / 道具 / 只给某个主角 / 只给某项能力），否则它就不隐秘了')
  }
  const evidence = String(draft.evidence ?? '').trim().slice(0, 160)
  const branch: Branch = {
    id,
    text,
    intent: String(draft.intent ?? '').trim().slice(0, 40) || text.slice(0, 24),
    kind,
    to,
    by,
    ...(evidence ? { evidence } : {}),
    ...(requires ? { requires } : {}),
    ...(check ? { check } : {}),
    ...(draft.effects ? { effects: cleanDelta(draft.effects) } : {}),
    ...(draft.failEffects ? { failEffects: cleanDelta(draft.failEffects) } : {}),
    ...(draft.hint ? { hint: String(draft.hint).trim().slice(0, 80) } : {}),
  }
  if (branch.kind === 'secret' && !branch.hint) {
    branch.hint = '条件还不够，这条路现在走不通'
  }
  return branch
}

/** 改场景本身的几个字段（正文 passage、原文出处不在此列）。 */
export function patchScene(bp: Blueprint, sceneId: string, patch: ScenePatch): Scene {
  const scene = sceneOf(bp, sceneId)
  if (patch.title !== undefined) {
    const title = String(patch.title).trim().slice(0, 40)
    if (!title) throw new EditError('场景标题不能为空')
    scene.title = title
  }
  if (patch.summary !== undefined) scene.summary = String(patch.summary).trim().slice(0, 400)
  if (patch.objective !== undefined) scene.objective = String(patch.objective).trim().slice(0, 200)
  if (patch.atmosphere !== undefined) scene.atmosphere = String(patch.atmosphere).trim().slice(0, 60)
  if (patch.mustEvents !== undefined) {
    scene.mustEvents = asStringArray(patch.mustEvents).map((x) => x.slice(0, 120)).slice(0, 6)
  }
  return scene
}

/** 手动加一条分支。 */
export function addBranch(bp: Blueprint, sceneId: string, draft: Partial<BranchDraft>): Branch {
  const scene = sceneOf(bp, sceneId)
  const branch = normalizeBranch(bp, scene, draft, nextBranchId(scene), 'author')
  if (scene.branches.some((b) => b.text === branch.text)) {
    throw new EditError(`「${branch.text}」已经在选项里了`)
  }
  scene.branches.push(branch)
  return branch
}

/** 改一条已有的分支（id 不变，指向的场景会重新校验）。 */
export function updateBranch(bp: Blueprint, sceneId: string, branchId: string, draft: Partial<BranchDraft>): Branch {
  const scene = sceneOf(bp, sceneId)
  const idx = scene.branches.findIndex((b) => b.id === branchId)
  if (idx < 0) throw new EditError('这条分支已经不在了，刷新一下再改')
  const cur = scene.branches[idx]!
  const merged: Partial<BranchDraft> = {
    text: draft.text ?? cur.text,
    to: draft.to ?? cur.to,
    kind: draft.kind ?? cur.kind,
    intent: draft.intent ?? cur.intent,
    requires: draft.requires ?? cur.requires,
    check: draft.check ?? cur.check,
    effects: draft.effects ?? cur.effects,
    failEffects: draft.failEffects ?? cur.failEffects,
    hint: draft.hint ?? cur.hint,
    evidence: draft.evidence ?? cur.evidence,
  }
  /* 出处不因为作者动过就变成「作者」——它仍然是编译期那条支线，体检照样要求它有依据 */
  const next = normalizeBranch(bp, scene, merged, cur.id, cur.by ?? 'author')
  if (scene.branches.some((b) => b.id !== cur.id && b.text === next.text)) {
    throw new EditError(`「${next.text}」已经在选项里了`)
  }
  scene.branches[idx] = next
  return next
}

export function removeBranch(bp: Blueprint, sceneId: string, branchId: string): Branch {
  const scene = sceneOf(bp, sceneId)
  const idx = scene.branches.findIndex((b) => b.id === branchId)
  if (idx < 0) throw new EditError('这条分支已经不在了，刷新一下再改')
  const [gone] = scene.branches.splice(idx, 1)
  return gone!
}

/* ─────────────────────────── 场景拆分 / 合并 / 删除 ─────────────────────────── */

function uniqueStrings(list: string[]): string[] {
  return list.filter((x, i) => x && list.indexOf(x) === i)
}

function rewire(bp: Blueprint, fromId: string, toId: string | null, skipSceneId?: string): void {
  for (const s of bp.scenes) {
    if (s.id === skipSceneId) continue
    const fix = (b: Branch): Branch | null => {
      if (b.to !== fromId) return b
      return toId ? { ...b, to: toId } : null
    }
    s.branches = s.branches.map(fix).filter((b): b is Branch => b !== null)
    s.exits = s.exits.map((e) => (e.to === fromId ? (toId ? { ...e, to: toId } : null) : e)).filter((e): e is Scene['exits'][number] => e !== null)
    if (s.checkpoints?.length) {
      s.checkpoints = s.checkpoints.map((c) => ({
        ...c,
        branches: c.branches.map(fix).filter((b): b is Branch => b !== null),
      }))
    }
  }
}

/**
 * 把一场从第 atPara 段切开：前半留在原处，后半变成一场新的。
 *
 * 原文段落只是被分到两处，一个字都不改；分镜、台词、变体、段内选择点按段落序号跟着走。
 * 前半自动补一条「接着往下读」通往后半，所以不会因为拆开而多出一次选择。
 */
export function splitScene(bp: Blueprint, sceneId: string, atPara: number): { first: Scene; second: Scene } {
  const first = sceneOf(bp, sceneId)
  const total = first.passage.length
  const at = Math.trunc(Number(atPara))
  if (!Number.isFinite(at) || at < 1 || at >= total) {
    throw new EditError(`要在第 1 到第 ${Math.max(1, total - 1)} 段之间下刀（这一场一共 ${total} 段）`)
  }
  const headText = first.passage.slice(0, at).join('')
  const tailText = first.passage.slice(at).join('')
  let newId = `${first.id}_b`
  let n = 2
  while (bp.scenes.some((s) => s.id === newId)) {
    newId = `${first.id}_b${n}`
    n += 1
  }

  const originals = first.branches.map(cloneBranch)
  const second: Scene = {
    id: newId,
    actId: first.actId,
    title: `${first.title}·下`.slice(0, 40),
    locationId: first.locationId,
    summary: first.summary,
    atmosphere: first.atmosphere,
    beats: [],
    participants: first.participants.slice(),
    objective: first.objective,
    exits: first.exits.map((e) => ({ ...e })),
    ...(first.check ? { check: { ...first.check } } : {}),
    mustEvents: [],
    ...(first.sourceRef ? { sourceRef: { ...first.sourceRef } } : {}),
    passage: first.passage.slice(at),
    lines: [],
    script: [],
    branches: originals,
    ...(first.variants ? { variants: [] } : {}),
    ...(first.checkpoints ? { checkpoints: [] } : {}),
  }

  /* 关键事件按它出现在哪一半归属；两半都找不到就留在前半 */
  const firstEvents: string[] = []
  const secondEvents: string[] = []
  for (const ev of first.mustEvents) {
    const key = ev.slice(0, 6)
    if (key && tailText.includes(key) && !headText.includes(key)) secondEvents.push(ev)
    else firstEvents.push(ev)
  }
  first.mustEvents = firstEvents
  second.mustEvents = secondEvents
  first.beats = firstEvents.map((x) => x.slice(0, 24))
  second.beats = secondEvents.map((x) => x.slice(0, 24))

  /* 分镜与台词按段落序号 / 原文位置跟着走 */
  const allScript = first.script.slice()
  first.script = []
  second.script = []
  for (const beat of allScript) {
    if (typeof beat.para === 'number' && beat.para >= at) second.script.push({ ...beat, para: beat.para - at })
    else first.script.push(beat)
  }
  const allLines = first.lines.slice()
  first.lines = allLines.filter((l) => headText.includes(l.line))
  second.lines = allLines.filter((l) => !headText.includes(l.line))

  if (first.variants?.length) {
    const head: typeof first.variants = []
    const tail: typeof first.variants = []
    for (const v of first.variants) {
      if (!v.paras?.length) {
        head.push(v)
        continue
      }
      const inHead = v.paras.filter((p) => p < at)
      const inTail = v.paras.filter((p) => p >= at).map((p) => p - at)
      if (inHead.length) head.push({ ...v, paras: inHead })
      if (inTail.length) tail.push({ ...v, paras: inTail })
    }
    first.variants = head
    second.variants = tail
  }

  const headCps: Checkpoint[] = []
  const tailCps: Checkpoint[] = []
  for (const cp of first.checkpoints ?? []) {
    if (cp.para < at) headCps.push(cp)
    else tailCps.push({ ...cp, para: cp.para - at })
  }
  first.checkpoints = headCps
  second.checkpoints = tailCps

  first.passage = first.passage.slice(0, at)
  first.branches = [
    ...originals.filter((b) => b.to !== first.id),
    ...originals.filter((b) => b.to === first.id).map((b) => ({ ...b, to: second.id })),
  ]
  first.exits = first.exits.filter((e) => e.to !== first.id)
  if (!first.branches.some((b) => b.to === second.id)) {
    first.branches.unshift({
      id: nextBranchId(first, 'cut'),
      text: '接着往下读',
      intent: '继续',
      kind: 'canon',
      to: second.id,
      by: 'author',
      evidence: '作者把这一场拆成了两段，前半读完接后半',
    })
  }

  const idx = bp.scenes.findIndex((s) => s.id === first.id)
  bp.scenes.splice(idx + 1, 0, second)
  const act = bp.acts.find((a) => a.id === first.actId)
  if (act) {
    const at2 = act.sceneIds.indexOf(first.id)
    if (at2 >= 0) act.sceneIds.splice(at2 + 1, 0, second.id)
    else act.sceneIds.push(second.id)
  }
  /* 拆完之后前一场有了「下一场」：原先无处可接的章末自环现在可以接上了 */
  repairBlueprint(bp)
  return { first, second }
}

/**
 * 把后一场并进前一场：原文段落首尾相接，分镜/台词/变体/选择点按段号顺延。
 * 其他场景里指向后一场的路改指向前一场，后一场自己指向自己的路也改指向合并后的这一场。
 */
export function mergeScenes(bp: Blueprint, firstId: string, secondId: string): Scene {
  const first = sceneOf(bp, firstId)
  const second = sceneOf(bp, secondId)
  if (first.id === second.id) throw new EditError('不能把一场和自己合并')
  if (first.actId !== second.actId) throw new EditError('两场不在同一幕里，合不了（先改幕归属）')

  const offset = first.passage.length
  first.passage = [...first.passage, ...second.passage]
  first.mustEvents = uniqueStrings([...first.mustEvents, ...second.mustEvents]).slice(0, 8)
  first.beats = uniqueStrings([...first.beats, ...second.beats]).slice(0, 12)
  first.participants = uniqueStrings([...first.participants, ...second.participants])
  first.script = [
    ...first.script,
    ...second.script.map((b) => ({ ...b, ...(typeof b.para === 'number' ? { para: b.para + offset } : {}) })),
  ]
  first.lines = [...first.lines, ...second.lines]
  if (first.variants || second.variants) {
    first.variants = [
      ...(first.variants ?? []),
      ...(second.variants ?? []).map((v) => ({ ...v, ...(v.paras ? { paras: v.paras.map((p) => p + offset) } : {}) })),
    ]
  }
  if (first.checkpoints || second.checkpoints) {
    first.checkpoints = [
      ...(first.checkpoints ?? []),
      ...(second.checkpoints ?? []).map((c) => ({ ...c, para: c.para + offset, branches: c.branches.map(cloneBranch) })),
    ]
  }
  const loops = (list: Branch[]): Branch[] => list.map((b) => (b.to === second.id ? { ...b, to: first.id } : cloneBranch(b)))
  first.branches = [...first.branches.filter((b) => b.to !== second.id), ...loops(second.branches)]
  first.exits = [...first.exits.filter((e) => e.to !== second.id), ...second.exits.map((e) => ({ ...e, to: e.to === second.id ? first.id : e.to }))]
  if (!first.check) first.check = second.check

  rewire(bp, second.id, first.id, first.id)
  bp.scenes = bp.scenes.filter((s) => s.id !== second.id)
  for (const act of bp.acts) act.sceneIds = act.sceneIds.filter((id) => id !== second.id)
  bp.acts = bp.acts.filter((a) => a.sceneIds.length > 0)
  if (bp.opening.sceneId === second.id) bp.opening.sceneId = first.id
  if (bp.proposals?.length) bp.proposals = bp.proposals.map((p) => (p.sceneId === second.id ? { ...p, sceneId: first.id } : p))
  /* 后一场指向自己的路并进来之后成了前一场的章末自环：接到前一场的主线下一场 */
  repairBlueprint(bp)
  return first
}

/**
 * 删掉一场。所有指向它的路改指向它的继任（它的 canon 分支指向的那一场，没有就取相邻一场）；
 * 开场那一场不能删——先把开场改到别处。
 */
export function removeScene(bp: Blueprint, sceneId: string): Scene {
  const target = sceneOf(bp, sceneId)
  if (bp.scenes.length <= 1) throw new EditError('只剩一场了，删掉就没有可玩的了')
  if (bp.opening.sceneId === target.id) throw new EditError('这是开场那一场，不能删——先把开场改到别处')
  const idx = bp.scenes.findIndex((s) => s.id === target.id)
  const canon = target.branches.find((b) => b.kind === 'canon' && b.to !== target.id)
  const successor =
    (canon ? bp.scenes.find((s) => s.id === canon.to) : undefined) ?? bp.scenes[idx - 1] ?? bp.scenes[idx + 1]
  const replacement = successor && successor.id !== target.id ? successor.id : null

  rewire(bp, target.id, replacement, target.id)
  bp.scenes = bp.scenes.filter((s) => s.id !== target.id)
  for (const act of bp.acts) act.sceneIds = act.sceneIds.filter((id) => id !== target.id)
  bp.acts = bp.acts.filter((a) => a.sceneIds.length > 0)
  const actIds = new Set(bp.acts.map((a) => a.id))
  for (const s of bp.scenes) if (!actIds.has(s.actId)) s.actId = bp.acts[0]?.id ?? s.actId
  if (bp.proposals?.length) bp.proposals = bp.proposals.filter((p) => p.sceneId !== target.id)
  return target
}

/* ─────────────────────────── AI 补分支：提议制 ─────────────────────────── */

/** AI 补分支的 payload：只给需要的信息，正文给足一段（够判断这一场在写什么）。 */
function suggestPayload(bp: Blueprint, bible: WorldBible, scene: Scene, note: string): string {
  const order = bp.scenes.findIndex((s) => s.id === scene.id)
  const ids = new Set(bp.scenes.map((s) => s.id))
  const pick = (id: string | undefined) => (id && ids.has(id) ? id : '')
  return JSON.stringify({
    task: 'branch',
    note,
    title: bp.opening.situation,
    scene: {
      id: scene.id,
      title: scene.title,
      summary: scene.summary,
      objective: scene.objective,
      atmosphere: scene.atmosphere,
      participants: scene.participants,
      mustEvents: scene.mustEvents,
      passageExcerpt: scene.passage.slice(0, 6).join('').slice(0, 900),
      branches: scene.branches.map((b) => ({ text: b.text, kind: b.kind, to: b.to })),
      nextId: pick(bp.scenes[order + 1]?.id),
      previousId: pick(bp.scenes[order - 1]?.id),
      alternateId: pick(bp.scenes.filter((s) => s.actId === scene.actId && s.id !== scene.id)[0]?.id),
    },
    scenes: bp.scenes.map((s) => ({ id: s.id, title: s.title, actId: s.actId })),
    characters: bible.characters.map((c: Character) => ({ id: c.id, name: c.name, role: c.role })),
    stats: bp.systems.stats.map((s) => ({ key: s.key, label: s.label })),
    clocks: bp.systems.clocks.map((c) => ({ key: c.key, label: c.label })),
  })
}

/** 把模型给的分支过一遍：id 补齐、目标校验、重复文字丢掉。 */
function sanitizeSuggested(bp: Blueprint, scene: Scene, raw: Branch[]): Branch[] {
  const out: Branch[] = []
  const seenText = new Set(scene.branches.map((b) => b.text))
  const takenIds = new Set(scene.branches.map((b) => b.id))
  for (const c of scene.checkpoints ?? []) for (const b of c.branches) takenIds.add(b.id)
  const ids = new Set(bp.scenes.map((s) => s.id))
  let serial = scene.branches.length + 1
  // 一次可能补好几条：id 在「本场已有 + 这次已生成」里统一避重
  const nextId = (): string => {
    let id = `br_${scene.id}_ai${serial}`
    while (takenIds.has(id)) {
      serial += 1
      id = `br_${scene.id}_ai${serial}`
    }
    takenIds.add(id)
    return id
  }
  for (const b of raw) {
    if (!ids.has(b.to)) continue
    if (seenText.has(b.text)) continue
    const branch: Branch = {
      id: nextId(),
      text: b.text,
      intent: b.intent || b.text.slice(0, 24),
      kind: b.kind,
      to: b.to,
      by: 'branchsmith',
      ...(b.evidence ? { evidence: b.evidence } : {}),
      ...(b.requires ? { requires: { ...b.requires } } : {}),
      ...(b.check ? { check: { ...b.check } } : {}),
      ...(b.effects ? { effects: { ...b.effects } } : {}),
      ...(b.failEffects ? { failEffects: { ...b.failEffects } } : {}),
      ...(b.hint ? { hint: b.hint } : {}),
    }
    if (branch.kind === 'secret' && !branch.hint) branch.hint = '条件还不够，这条路现在走不通'
    seenText.add(branch.text)
    out.push(branch)
  }
  return out.slice(0, 4)
}

/**
 * 让「分支设计师」在某个场景补几条路——**只提议，不落库**。
 *
 * 这条链路是编辑期的：只有作者点「AI 补分支」时才调用模型，游玩时依旧没有任何智能体参与。
 * 提议放在 `blueprint.proposals` 里，作者点头（acceptProposal）才真正进入选项；
 * 早期版本是直接 push 进场景的，作者连看都没看到，书里就多出了几条路。
 */
export async function suggestBranches(options: {
  blueprint: Blueprint
  bible: WorldBible
  sceneId: string
  note?: string
  backend: Backend
  signal?: AbortSignal
}): Promise<BranchSuggestResult> {
  const scene = sceneOf(options.blueprint, options.sceneId)
  const pending = (options.blueprint.proposals ?? []).filter((p) => p.sceneId === scene.id && p.status === 'pending')
  if (scene.branches.length + pending.length >= 6) {
    return { proposals: [], note: '这一场已经有 6 条选项（含待定的提议）了，再多玩家反而不知道选哪个。' }
  }
  const payload = suggestPayload(options.blueprint, options.bible, scene, (options.note ?? '').slice(0, 200))
  const { value } = await askJson<{ branches: Branch[]; note: string }>({
    backend: options.backend,
    agent: 'branchsmith',
    system: agentSystem('branchsmith'),
    user: payload,
    coerce: (raw) => {
      const rec = asRecord(raw)
      const branches = coerceBranches(rec['branches'])
      const note = asString(rec['note'])
      return branches.length || note ? { branches, note } : null
    },
    retries: 1,
    signal: options.signal,
  })
  const branches = sanitizeSuggested(options.blueprint, scene, value.branches)
  const dropped = value.branches.length - branches.length
  const proposals: BranchProposal[] = branches.map((branch) => ({
    id: newId('prop'),
    sceneId: scene.id,
    branch,
    ...(branch.evidence ? { evidence: branch.evidence } : {}),
    ...(value.note ? { note: value.note.slice(0, 160) } : {}),
    status: 'pending',
    at: Date.now(),
  }))
  options.blueprint.proposals = [...(options.blueprint.proposals ?? []), ...proposals]
  const note = proposals.length
    ? value.note || `提议了 ${proposals.length} 条路：${proposals.map((p) => p.branch.text).join(' / ')}（点头才会进选项）`
    : dropped > 0
      ? `补出来的 ${dropped} 条和已有选项撞了字，或者指向了不存在的场景，所以一条都没提。`
      : '这次没有给出可用分支（可能这一场的路已经够了）。'
  return { proposals, note }
}

/** 待定/已处理的提议，编辑器面板用。 */
export function listProposals(bp: Blueprint, sceneId?: string): BranchProposal[] {
  const all = bp.proposals ?? []
  return sceneId ? all.filter((p) => p.sceneId === sceneId) : all
}

function proposalOf(bp: Blueprint, proposalId: string): BranchProposal {
  const found = (bp.proposals ?? []).find((p) => p.id === proposalId)
  if (!found) throw new EditError('这条提议已经不在了，刷新一下再决定')
  return found
}

/** 采纳一条提议：重新校验一遍目标与文字，然后才进选项。 */
export function acceptProposal(bp: Blueprint, proposalId: string): Branch {
  const proposal = proposalOf(bp, proposalId)
  if (proposal.status !== 'pending') throw new EditError('这条提议已经处理过了')
  const scene = sceneOf(bp, proposal.sceneId)
  if (scene.branches.some((b) => b.text === proposal.branch.text)) {
    proposal.status = 'rejected'
    throw new EditError(`「${proposal.branch.text}」已经在选项里了，这条提议作废`)
  }
  const branch = normalizeBranch(bp, scene, proposal.branch, nextBranchId(scene, 'ai'), 'branchsmith')
  scene.branches.push(branch)
  proposal.status = 'accepted'
  proposal.branch = branch
  return branch
}

/** 否掉一条提议：留在账上（记着「考虑过」），不进选项。 */
export function rejectProposal(bp: Blueprint, proposalId: string): BranchProposal {
  const proposal = proposalOf(bp, proposalId)
  if (proposal.status !== 'pending') throw new EditError('这条提议已经处理过了')
  proposal.status = 'rejected'
  return proposal
}
