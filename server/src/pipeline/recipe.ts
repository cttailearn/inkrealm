/**
 * 编译配方
 *
 * 一本书是怎么编出来的，取决于四样东西：模型、参数、提示词、编译算法本身。
 * 少记一样，就会出现「换了模型接着跑断点」这种事——前半本是旧模型写的，
 * 后半本是新模型写的，风格对不上，而且没有任何地方告诉你。
 *
 * 所以每次编译都把配方算成一个指纹，连同断点一起存。指纹不一致，
 * 断点一律作废；一致，才允许「从上次失败的那一步接着跑」。
 */

import { createHash } from 'node:crypto'
import type { CompileRecipe, RoleModel, Settings } from '../../../shared/types.ts'
import { listPrompts } from '../agents/prompts-store.ts'

/**
 * 结构版本：改动了编译算法（步骤顺序、分段方式、提示词注入的结构）就递增。
 * 老断点不会因此报错，只会安静地失效——它本来就该失效。
 */
export const RECIPE_VERSION = 2

/** 提示词指纹：改一个字，指纹就变。 */
export function promptFingerprint(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 12)
}

/** 当前每个角色实际生效的提示词指纹。用的是覆盖之后的文本，不是内置原文。 */
export function promptFingerprints(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const item of listPrompts()) {
    const text = item.customText.trim() ? item.customText : item.defaultText
    out[item.key] = promptFingerprint(text)
  }
  return out
}

function cleanedRoleModels(input: Record<string, RoleModel> | undefined): Record<string, RoleModel> | undefined {
  if (!input) return undefined
  const out: Record<string, RoleModel> = {}
  for (const [key, value] of Object.entries(input)) {
    if (!value || typeof value !== 'object') continue
    const entry: RoleModel = {}
    if (typeof value.provider === 'string' && value.provider.trim()) entry.provider = value.provider.trim()
    if (typeof value.model === 'string' && value.model.trim()) entry.model = value.model.trim()
    if (typeof value.temperature === 'number' && Number.isFinite(value.temperature)) {
      entry.temperature = Math.min(1.5, Math.max(0, value.temperature))
    }
    if (typeof value.maxTokens === 'number' && Number.isFinite(value.maxTokens) && value.maxTokens > 0) {
      entry.maxTokens = Math.trunc(value.maxTokens)
    }
    if (Object.keys(entry).length) out[key] = entry
  }
  return Object.keys(out).length ? out : undefined
}

/** 由当前设置算出这次编译的配方。 */
export function buildRecipe(settings: Settings): CompileRecipe {
  const roleModels = cleanedRoleModels(settings.roleModels)
  return {
    version: RECIPE_VERSION,
    provider: settings.provider,
    model: settings.model,
    temperature: round2(settings.temperature),
    maxTokens: Math.trunc(settings.maxTokens),
    chaptersPerBatch: Math.trunc(settings.chaptersPerBatch),
    scenesPerBatch: Math.trunc(settings.scenesPerBatch),
    levelConcurrency: Math.trunc(settings.levelConcurrency),
    prompts: promptFingerprints(),
    ...(roleModels ? { roleModels } : {}),
  }
}

function round2(v: number): number {
  return Math.round((Number.isFinite(v) ? v : 0) * 100) / 100
}

/** 配方的稳定指纹：字段顺序固定，所以同一份配方永远得到同一个串。 */
export function recipeKey(recipe: CompileRecipe): string {
  const roleModels = recipe.roleModels
    ? Object.fromEntries(Object.entries(recipe.roleModels).sort(([a], [b]) => a.localeCompare(b)))
    : {}
  const prompts = Object.fromEntries(Object.entries(recipe.prompts).sort(([a], [b]) => a.localeCompare(b)))
  return createHash('sha1')
    .update(
      JSON.stringify({
        v: recipe.version,
        provider: recipe.provider,
        model: recipe.model,
        temperature: recipe.temperature,
        maxTokens: recipe.maxTokens,
        chaptersPerBatch: recipe.chaptersPerBatch,
        scenesPerBatch: recipe.scenesPerBatch,
        levelConcurrency: recipe.levelConcurrency,
        prompts,
        roleModels,
      }),
    )
    .digest('hex')
}

/**
 * 两份配方差在哪——说人话，直接显示在编译日志里。
 *
 * 「断点作废」这件事必须给出理由，否则用户只会觉得「怎么又从头跑了」。
 * 返回空数组表示一致。
 */
export function recipeDiff(prev: CompileRecipe, next: CompileRecipe): string[] {
  const out: string[] = []
  if (prev.version !== next.version) out.push(`编译算法升级（v${prev.version} → v${next.version}）`)
  if (prev.provider !== next.provider || prev.model !== next.model) {
    out.push(`换了模型（${prev.provider}/${prev.model} → ${next.provider}/${next.model}）`)
  }
  if (prev.temperature !== next.temperature) out.push(`温度 ${prev.temperature} → ${next.temperature}`)
  if (prev.maxTokens !== next.maxTokens) out.push(`输出上限 ${prev.maxTokens} → ${next.maxTokens}`)
  if (prev.chaptersPerBatch !== next.chaptersPerBatch) out.push(`分卷章数 ${prev.chaptersPerBatch} → ${next.chaptersPerBatch}`)
  if (prev.scenesPerBatch !== next.scenesPerBatch) out.push(`每卷场次 ${prev.scenesPerBatch} → ${next.scenesPerBatch}`)
  if (prev.levelConcurrency !== next.levelConcurrency) out.push(`并发 ${prev.levelConcurrency} → ${next.levelConcurrency}`)

  const changed = Object.keys({ ...prev.prompts, ...next.prompts })
    .filter((k) => prev.prompts[k] !== next.prompts[k])
    .sort()
  if (changed.length) out.push(`${changed.length} 个角色的提示词改过（${changed.slice(0, 4).join('、')}${changed.length > 4 ? ' 等' : ''}）`)

  const prevRoles = prev.roleModels ?? {}
  const nextRoles = next.roleModels ?? {}
  const roleKeys = Object.keys({ ...prevRoles, ...nextRoles }).sort()
  const roleChanged = roleKeys.filter((k) => JSON.stringify(prevRoles[k] ?? null) !== JSON.stringify(nextRoles[k] ?? null))
  if (roleChanged.length) out.push(`角色专属模型变了（${roleChanged.slice(0, 4).join('、')}${roleChanged.length > 4 ? ' 等' : ''}）`)
  return out
}
