import path from 'node:path'
import type { AgentKey, ModelProfile, ReasoningEffort, RoleModel, Settings } from '../../../shared/types.ts'
import { AGENT_KEYS } from '../../../shared/types.ts'
import { DATA_DIR, readJson, readJsonOr, writeJson } from '../util/fsx.ts'
import { asRecord, asString } from '../util/json.ts'
import { clearRoleBackends } from './backend.ts'
import { presetOf, PROVIDER_PRESETS } from './providers.ts'

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')
const PROFILE_FILE = path.join(DATA_DIR, 'profiles.json')

export const DEFAULT_SETTINGS: Settings = {
  provider: 'inkrealm-local',
  model: 'inkrealm-storyteller',
  apiKey: '',
  baseUrl: '',
  temperature: 0.85,
  lang: 'zh-CN',
  speed: 'full',
  verbosity: 'normal',
  chaptersPerBatch: 6,
  scenesPerBatch: 6,
  levelConcurrency: 2,
  timeoutSec: 240,
  maxTokens: 32768,
  maxTurns: 240,
  reasoning: 'off',
  contextWindow: 0,
  vision: false,
}

export const SETTINGS_BOUNDS = {
  temperature: [0, 1.5] as [number, number],
  chaptersPerBatch: [1, 30] as [number, number],
  scenesPerBatch: [2, 12] as [number, number],
  levelConcurrency: [1, 4] as [number, number],
  timeoutSec: [30, 1800] as [number, number],
  maxTokens: [512, 200_000] as [number, number],
  maxTurns: [10, 5000] as [number, number],
  /** 0 = 沿用目录里的值 */
  contextWindow: [0, 4_000_000] as [number, number],
}

/** 夹到区间里；不是有限数就回落默认值。 */
function clampInt(value: unknown, key: keyof typeof SETTINGS_BOUNDS, fallback: number): number {
  const [min, max] = SETTINGS_BOUNDS[key]
  const n = Math.round(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

const REASONING_KEYS: ReasoningEffort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function normalizeEffort(value: unknown): ReasoningEffort {
  return REASONING_KEYS.includes(value as ReasoningEffort) ? (value as ReasoningEffort) : 'off'
}

export function getSettings(): Settings {
  const saved = readJson<Partial<Settings>>(SETTINGS_FILE, {})
  const merged: Settings = { ...DEFAULT_SETTINGS, ...saved }
  if (!PROVIDER_PRESETS.some((p) => p.id === merged.provider)) merged.provider = DEFAULT_SETTINGS.provider
  if (!merged.model) merged.model = presetOf(merged.provider)?.defaultModel ?? DEFAULT_SETTINGS.model
  merged.temperature = Math.max(0, Math.min(1.5, Number(merged.temperature) || 0.85))
  merged.chaptersPerBatch = clampInt(merged.chaptersPerBatch, 'chaptersPerBatch', DEFAULT_SETTINGS.chaptersPerBatch)
  merged.scenesPerBatch = clampInt(merged.scenesPerBatch, 'scenesPerBatch', DEFAULT_SETTINGS.scenesPerBatch)
  merged.levelConcurrency = clampInt(merged.levelConcurrency, 'levelConcurrency', DEFAULT_SETTINGS.levelConcurrency)
  merged.timeoutSec = clampInt(merged.timeoutSec, 'timeoutSec', DEFAULT_SETTINGS.timeoutSec)
  merged.maxTokens = clampInt(merged.maxTokens, 'maxTokens', DEFAULT_SETTINGS.maxTokens)
  merged.maxTurns = clampInt(merged.maxTurns, 'maxTurns', DEFAULT_SETTINGS.maxTurns)
  merged.contextWindow = clampInt(merged.contextWindow, 'contextWindow', DEFAULT_SETTINGS.contextWindow)
  merged.reasoning = normalizeEffort(merged.reasoning)
  merged.vision = Boolean(merged.vision)
  return merged
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const next: Settings = { ...getSettings(), ...patch }
  next.temperature = Math.max(0, Math.min(1.5, Number(next.temperature) || 0.85))
  next.chaptersPerBatch = clampInt(next.chaptersPerBatch, 'chaptersPerBatch', DEFAULT_SETTINGS.chaptersPerBatch)
  next.scenesPerBatch = clampInt(next.scenesPerBatch, 'scenesPerBatch', DEFAULT_SETTINGS.scenesPerBatch)
  next.levelConcurrency = clampInt(next.levelConcurrency, 'levelConcurrency', DEFAULT_SETTINGS.levelConcurrency)
  next.timeoutSec = clampInt(next.timeoutSec, 'timeoutSec', DEFAULT_SETTINGS.timeoutSec)
  next.maxTokens = clampInt(next.maxTokens, 'maxTokens', DEFAULT_SETTINGS.maxTokens)
  next.maxTurns = clampInt(next.maxTurns, 'maxTurns', DEFAULT_SETTINGS.maxTurns)
  next.contextWindow = clampInt(next.contextWindow, 'contextWindow', DEFAULT_SETTINGS.contextWindow)
  next.reasoning = normalizeEffort(next.reasoning)
  next.vision = Boolean(next.vision)
  writeJson(SETTINGS_FILE, next)
  return next
}

/** 一个角色单独指定的模型；只保留允许的字段，全空就当作没配。 */
function cleanRoleModel(raw: unknown): RoleModel | null {
  const rec = asRecord(raw)
  const out: RoleModel = {}
  const provider = asString(rec['provider'], '').trim()
  if (provider && PROVIDER_PRESETS.some((p) => p.id === provider)) out.provider = provider
  const model = asString(rec['model'], '').trim()
  if (model) out.model = model.slice(0, 120)
  const temperature = Number(rec['temperature'])
  if (Number.isFinite(temperature)) out.temperature = Math.max(0, Math.min(1.5, temperature))
  const maxTokens = Number(rec['maxTokens'])
  if (Number.isFinite(maxTokens) && maxTokens > 0) out.maxTokens = clampInt(maxTokens, 'maxTokens', DEFAULT_SETTINGS.maxTokens)
  return Object.keys(out).length ? out : null
}

/** 整张「角色 → 模型」表：空对象表示全部沿用全局设置。 */
function cleanRoleModels(raw: unknown): Record<string, RoleModel> | undefined {
  const rec = asRecord(raw)
  const out: Record<string, RoleModel> = {}
  for (const key of AGENT_KEYS) {
    const entry = cleanRoleModel(rec[key])
    if (entry) out[key] = entry
  }
  return Object.keys(out).length ? out : undefined
}

/** 校验并保存前端提交的补丁；非法字段直接丢弃，不做静默破坏。 */
export function parseSettingsPatch(patch: Partial<Settings>): Settings {
  const clean: Partial<Settings> = {}
  if (typeof patch.provider === 'string' && PROVIDER_PRESETS.some((p) => p.id === patch.provider)) clean.provider = patch.provider
  if (typeof patch.model === 'string') clean.model = patch.model.slice(0, 120)
  if (typeof patch.apiKey === 'string') clean.apiKey = patch.apiKey.trim().slice(0, 300)
  if (typeof patch.baseUrl === 'string') clean.baseUrl = patch.baseUrl.trim().slice(0, 300)
  if (typeof patch.temperature === 'number' && Number.isFinite(patch.temperature)) clean.temperature = patch.temperature
  if (patch.lang === 'zh-CN' || patch.lang === 'en') clean.lang = patch.lang
  if (patch.speed === 'fast' || patch.speed === 'full') clean.speed = patch.speed
  if (patch.verbosity === 'brief' || patch.verbosity === 'normal' || patch.verbosity === 'rich') clean.verbosity = patch.verbosity
  if (typeof patch.reasoning === 'string' && (REASONING_KEYS as string[]).includes(patch.reasoning)) {
    clean.reasoning = patch.reasoning as ReasoningEffort
  }
  if (typeof patch.vision === 'boolean') clean.vision = patch.vision
  /* roleModels 传 null / {} 表示「全部恢复成全局模型」 */
  if (patch.roleModels !== undefined) clean.roleModels = cleanRoleModels(patch.roleModels)
  for (const key of [
    'chaptersPerBatch',
    'scenesPerBatch',
    'levelConcurrency',
    'timeoutSec',
    'maxTokens',
    'maxTurns',
    'contextWindow',
  ] as const) {
    const value = patch[key]
    if (typeof value === 'number' && Number.isFinite(value)) clean[key] = clampInt(value, key, DEFAULT_SETTINGS[key])
  }
  const saved = saveSettings(clean)
  /* 分档模型换了，缓存里的后端要跟着失效 */
  clearRoleBackends()
  return saved
}

export function isLocal(s: Settings): boolean {
  return s.provider === 'inkrealm-local'
}

/** 从设置或环境变量解析密钥；未配置返回空串 */
export function resolveApiKey(s: Settings): string {
  if (s.apiKey.trim()) return s.apiKey.trim()
  const preset = presetOf(s.provider)
  if (!preset) return ''
  if (/_API_KEY$|_TOKEN$/.test(preset.hint)) {
    return (process.env[preset.hint] ?? '').trim()
  }
  return ''
}

export function maskKey(key: string): string {
  if (!key) return ''
  if (key.length <= 8) return '••••'
  return `${key.slice(0, 3)}••••${key.slice(-4)}`
}

export function publicSettings() {
  const s = getSettings()
  const key = resolveApiKey(s)
  return {
    settings: { ...s, apiKey: maskKey(s.apiKey) },
    hasKey: key.length > 0,
    source: key && !s.apiKey.trim() ? 'env' : s.apiKey.trim() ? 'settings' : 'none',
  }
}
