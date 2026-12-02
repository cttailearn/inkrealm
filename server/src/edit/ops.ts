/**
 * 关卡编辑器 · 改动落地
 *
 * 编译完成之后，蓝图就是一份普通数据：作者可以自己改分支、加分支、删分支，
 * 也可以让「分支设计师」在一个场景里补几条路。这里只做三件事：
 *   1. 校验（目标场景必须存在、文字不能空、id 不能撞）
 *   2. 落盘（调用方负责 writeBlueprint）
 *   3. 保持不变量（每个场景至少一条 canon，secret 必须有 requires 与 hint）
 *
 * 注意：正文 passage 不在这里改——那是原文，要改只能走编译期的「原文校订者」。
 */

import type {
  Blueprint,
  Branch,
  BranchDraft,
  BranchSuggestResult,
  Character,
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

/** 编辑器里的可读错误：直接展示给用户，不吞掉。 */
export class EditError extends Error {}

const KINDS: Branch['kind'][] = ['canon', 'side', 'secret', 'leave']

function sceneOf(bp: Blueprint, sceneId: string): Scene {
  const found = bp.scenes.find((s) => s.id === sceneId)
  if (!found) throw new EditError('没有这一场（可能刚被重新编译过，刷新一下）')
  return found
}

/** 分支 id 要稳定且不撞：br_<scene>_<n>。 */
function nextBranchId(scene: Scene, hint = 'new'): string {
  const used = new Set(scene.branches.map((b) => b.id))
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
    for (const branch of scene.branches) {
      if (!seen.has(branch.id)) {
        seen.add(branch.id)
        continue
      }
      let n = scene.branches.length + 1
      let id = `br_${scene.id}_dup${n}`
      while (seen.has(id)) {
        n += 1
        id = `br_${scene.id}_dup${n}`
      }
      branch.id = id
      seen.add(id)
      changed = true
    }
  }
  return changed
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

/** 把一次提交整理成合法分支；不合法就抛可读错误，不做静默丢弃。 */
export function normalizeBranch(bp: Blueprint, scene: Scene, draft: Partial<BranchDraft>, id: string): Branch {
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
  const requires =
    draft.requires && (draft.requires.stat || draft.requires.flag || draft.requires.item || draft.requires.visited)
      ? {
          ...(draft.requires.stat ? { stat: String(draft.requires.stat) } : {}),
          ...(typeof min === 'number' && Number.isFinite(min) ? { min: Math.max(0, Math.min(30, Math.trunc(min))) } : {}),
          ...(draft.requires.flag ? { flag: String(draft.requires.flag) } : {}),
          ...(draft.requires.item ? { item: String(draft.requires.item) } : {}),
          ...(draft.requires.visited ? { visited: String(draft.requires.visited) } : {}),
        }
      : undefined
  if (kind === 'secret' && !requires) {
    throw new EditError('隐秘分支要有条件（属性下限 / 印记 / 道具），否则它就不隐秘了')
  }
  const branch: Branch = {
    id,
    text,
    intent: String(draft.intent ?? '').trim().slice(0, 40) || text.slice(0, 24),
    kind,
    to,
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
  const branch = normalizeBranch(bp, scene, draft, nextBranchId(scene))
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
  }
  const next = normalizeBranch(bp, scene, merged, cur.id)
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

/** AI 补分支的 payload：只给需要的信息，正文只给摘句。 */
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
      passageExcerpt: scene.passage.slice(0, 2).join('').slice(0, 240),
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
      ...(b.requires ? { requires: b.requires } : {}),
      ...(b.check ? { check: b.check } : {}),
      ...(b.effects ? { effects: b.effects } : {}),
      ...(b.failEffects ? { failEffects: b.failEffects } : {}),
      ...(b.hint ? { hint: b.hint } : {}),
    }
    if (branch.kind === 'secret' && !branch.hint) branch.hint = '条件还不够，这条路现在走不通'
    seenText.add(branch.text)
    out.push(branch)
  }
  return out.slice(0, 4)
}

/**
 * 让「分支设计师」在某个场景补几条路。
 *
 * 这条链路是**编辑期**的：只有作者点「AI 补分支」时才调用模型，
 * 游玩的时候依旧没有任何智能体参与。本地引擎也有一版确定性的实现，没密钥也能用。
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
  if (scene.branches.length >= 6) {
    return { branches: [], note: '这一场已经有 6 条选项了，再多玩家反而不知道选哪个。' }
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
  scene.branches.push(...branches)
  const note = branches.length
    ? value.note || `补了 ${branches.length} 条路：${branches.map((b) => b.text).join(' / ')}`
    : dropped > 0
      ? `补出来的 ${dropped} 条和已有选项撞了字，或者指向了不存在的场景，所以一条都没加。`
      : '这次没有给出可用分支（可能这一场的路已经够了）。'
  return { branches, note }
}
