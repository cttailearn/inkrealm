/**
 * 每个模型的能力画像。
 *
 * pi-ai 目录里带了主流模型的能力，但自定义端点（自建代理、私有网关、本地推理）
 * 目录里没有——这时就靠用户在这里填：上下文多大、最多输出多少、
 * 收不收图片、是不是推理型、推理强度要多高。
 *
 * 没填过的模型回落到 Settings 里的默认值，所以不填也能用。
 */
import type { ModelProfile, ProfileEntry, ReasoningEffort, Settings } from '../../../shared/types.ts'
import { DATA_DIR, readJson, writeJson } from '../util/fsx.ts'
import { nowIso } from '../util/misc.ts'
import path from 'node:path'

const PROFILE_FILE = path.join(DATA_DIR, 'profiles.json')

export const DEFAULT_PROFILE: ModelProfile = {
  contextWindow: 128_000,
  maxTokens: 32_768,
  vision: false,
  reasoning: false,
  effort: 'off',
}

const EFFORTS: ReasoningEffort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function profileKey(provider: string, model: string): string {
  return `${provider}::${model}`
}

export function listProfiles(): ProfileEntry[] {
  const raw = readJson<Record<string, ProfileEntry>>(PROFILE_FILE, {})
  return Object.values(raw).sort((a, b) => profileKey(a.provider, a.model).localeCompare(profileKey(b.provider, b.model)))
}

export function getProfile(provider: string, model: string): ProfileEntry | null {
  const raw = readJson<Record<string, ProfileEntry>>(PROFILE_FILE, {})
  return raw[profileKey(provider, model)] ?? null
}

export function saveProfile(input: Partial<ProfileEntry> & { provider: string; model: string }): ProfileEntry {
  const raw = readJson<Record<string, ProfileEntry>>(PROFILE_FILE, {})
  const key = profileKey(input.provider, input.model)
  const prev = raw[key]
  const next = coerceProfile(input, prev)
  raw[key] = next
  writeJson(PROFILE_FILE, raw)
  return next
}

export function deleteProfile(provider: string, model: string): boolean {
  const raw = readJson<Record<string, ProfileEntry>>(PROFILE_FILE, {})
  const key = profileKey(provider, model)
  if (!raw[key]) return false
  delete raw[key]
  writeJson(PROFILE_FILE, raw)
  return true
}

/**
 * 真正生效的画像：有手填的就用手填的，没有就用 Settings 里的默认值补齐。
 * `catalog` 是 pi-ai 目录里那个模型的声明，用来兜住连默认值都没覆盖的字段。
 */
export function resolveProfile(
  settings: Settings,
  provider: string,
  model: string,
  catalog?: { contextWindow?: number; maxTokens?: number; reasoning?: boolean; input?: string[] },
): ModelProfile {
  const saved = getProfile(provider, model)
  const base: ModelProfile = {
    contextWindow: catalog?.contextWindow || DEFAULT_PROFILE.contextWindow,
    maxTokens: catalog?.maxTokens || DEFAULT_PROFILE.maxTokens,
    vision: Array.isArray(catalog?.input) ? catalog.input.includes('image') : DEFAULT_PROFILE.vision,
    reasoning: Boolean(catalog?.reasoning),
    effort: Boolean(catalog?.reasoning) ? settings.reasoning : 'off',
  }
  const out: ModelProfile = { ...base }
  if (saved?.contextWindow) out.contextWindow = saved.contextWindow
  if (saved?.maxTokens) out.maxTokens = saved.maxTokens
  if (typeof saved?.vision === 'boolean') out.vision = saved.vision
  if (typeof saved?.reasoning === 'boolean') out.reasoning = saved.reasoning
  if (saved?.effort) out.effort = saved.effort
  if (settings.contextWindow > 0) out.contextWindow = settings.contextWindow
  if (settings.maxTokens > 0) out.maxTokens = settings.maxTokens
  if (settings.reasoning !== 'off') {
    out.reasoning = true
    out.effort = settings.reasoning
  }
  if (!out.reasoning) out.effort = 'off'
  return out
}

function coerceProfile(input: Partial<ProfileEntry> & { provider: string; model: string }, prev?: ProfileEntry): ProfileEntry {
  const pick = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = Math.round(Number(value))
    if (!Number.isFinite(n) || n <= 0) return fallback
    return Math.max(min, Math.min(max, n))
  }
  const effort = EFFORTS.includes(input.effort as ReasoningEffort) ? (input.effort as ReasoningEffort) : prev?.effort ?? 'off'
  return {
    provider: input.provider,
    model: input.model,
    contextWindow: pick(input.contextWindow, prev?.contextWindow ?? DEFAULT_PROFILE.contextWindow, 1000, 4_000_000),
    maxTokens: pick(input.maxTokens, prev?.maxTokens ?? DEFAULT_PROFILE.maxTokens, 256, 200_000),
    vision: typeof input.vision === 'boolean' ? input.vision : Boolean(prev?.vision),
    reasoning: typeof input.reasoning === 'boolean' ? input.reasoning : Boolean(prev?.reasoning),
    effort: typeof input.reasoning === 'boolean' && !input.reasoning ? 'off' : effort,
    updatedAt: nowIso(),
  }
}
