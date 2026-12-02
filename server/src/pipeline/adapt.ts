/**
 * 原文校订：只在用户明确提出改编要求时才动原文。
 *
 * 约束是「在原文中修改」——模型只能提交 from→to 的替换对，且 from 必须是
 * 原文里逐字存在的片段；对不上的一律驳回。因此没被要求改的句子，
 * 一个标点都不会变，也不会出现整段被重写的情况。
 */

import type { Blueprint } from '../../../shared/types.ts'
import { askJson } from '../agents/role.ts'
import { agentSystem } from '../agents/prompts-store.ts'
import type { Backend } from '../llm/backend.ts'

export interface EditPair {
  sceneId: string
  from: string
  to: string
}

/** 模型返回的改动清单：只认三个字段都在、且 from 足够长的条目。 */
export function coerceEdits(raw: Record<string, unknown>): EditPair[] | null {
  const arr = Array.isArray(raw['edits']) ? (raw['edits'] as unknown[]) : []
  const out: EditPair[] = []
  for (const item of arr.slice(0, 60)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const sceneId = String(rec['sceneId'] ?? '').trim()
    const from = String(rec['from'] ?? '').trim()
    const to = String(rec['to'] ?? '').trim()
    if (!sceneId || from.length < 2 || from === to) continue
    out.push({ sceneId, from, to: to.slice(0, 400) })
  }
  return out
}

export interface AdaptResult {
  applied: number
  rejected: number
  scenes: number
  note: string
}

/**
 * 把替换对真正落到段落上：每个 from 只命中一次，命中不上的计入驳回。
 *
 * 这个函数是「在原文中修改」的实际执行者，所以它自己不做任何猜测——
 * 找不到逐字的 from，就什么都不改。
 */
export function applyEdits(blueprint: Blueprint, edits: EditPair[]): { applied: number; rejected: number; scenes: number } {
  const byId = new Map(blueprint.scenes.map((s) => [s.id, s]))
  let applied = 0
  let rejected = 0
  const touched = new Set<string>()
  for (const edit of edits) {
    const target = byId.get(edit.sceneId)
    if (!target) {
      rejected++
      continue
    }
    let hit = false
    target.passage = target.passage.map((para) => {
      if (hit || !para.includes(edit.from)) return para
      hit = true
      return para.replace(edit.from, edit.to)
    })
    if (hit) {
      applied++
      touched.add(target.id)
    } else {
      rejected++
    }
  }
  return { applied, rejected, scenes: touched.size }
}

/**
 * 按用户的要求就地改写原文。返回实际生效的条数，便于编译日志里说清楚改了多少。
 */
export async function adaptPassages(options: {
  blueprint: Blueprint
  adaptation: string
  backend: Backend
  signal?: AbortSignal
}): Promise<AdaptResult> {
  const { blueprint, adaptation, backend, signal } = options
  const scenes = blueprint.scenes.map((s) => ({ id: s.id, title: s.title, passage: s.passage }))

  const res = await askJson<EditPair[]>({
    backend,
    agent: 'adapter',
    system: agentSystem('adapter'),
    user: JSON.stringify({ task: 'adapt', instruction: adaptation, scenes }),
    coerce: (v) => coerceEdits(v),
    retries: 1,
    ...(signal ? { signal } : {}),
  })

  const { applied, rejected, scenes: touched } = applyEdits(blueprint, res.value)

  const localHint = backend.local
    ? '本地编译引擎不改写正文——要真正落地改编要求，请在「模型设置」里接入一个真实模型后重新编译。'
    : '没有可以就地改动的句子，正文保持原样。'

  return {
    applied,
    rejected,
    scenes: touched,
    note: applied
      ? `按你的要求改了 ${applied} 处原文${rejected ? `，另有 ${rejected} 处对不上原文被驳回` : ''}`
      : localHint,
  }
}
