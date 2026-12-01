import path from 'node:path'
import type { Settings } from '../../../shared/types.ts'
import { DATA_DIR, readJson, writeJson } from '../util/fsx.ts'
import { presetOf, PROVIDER_PRESETS } from './providers.ts'

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')

export const DEFAULT_SETTINGS: Settings = {
  provider: 'inkrealm-local',
  model: 'inkrealm-storyteller',
  apiKey: '',
  baseUrl: '',
  temperature: 0.85,
  lang: 'zh-CN',
  speed: 'full',
  verbosity: 'normal',
}

export function getSettings(): Settings {
  const saved = readJson<Partial<Settings>>(SETTINGS_FILE, {})
  const merged: Settings = { ...DEFAULT_SETTINGS, ...saved }
  if (!PROVIDER_PRESETS.some((p) => p.id === merged.provider)) merged.provider = DEFAULT_SETTINGS.provider
  if (!merged.model) merged.model = presetOf(merged.provider)?.defaultModel ?? DEFAULT_SETTINGS.model
  merged.temperature = Math.max(0, Math.min(1.5, Number(merged.temperature) || 0.85))
  return merged
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const next: Settings = { ...getSettings(), ...patch }
  next.temperature = Math.max(0, Math.min(1.5, Number(next.temperature) || 0.85))
  writeJson(SETTINGS_FILE, next)
  return next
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
  return saveSettings(clean)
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
