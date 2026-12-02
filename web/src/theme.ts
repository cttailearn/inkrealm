/** 主题：跟随系统 / 浅色 / 深色。写进 localStorage，刷新后仍记得。 */

export type ThemeMode = 'system' | 'light' | 'dark'

const KEY = 'inkrealm.theme'
const query = typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null

export const THEME_LABELS: Record<ThemeMode, string> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
}

export function readMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw
  } catch {
    /* 隐私模式下 localStorage 可能不可用 */
  }
  return 'system'
}

export function resolveMode(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'system') return query?.matches ? 'dark' : 'light'
  return mode
}

export function applyMode(mode: ThemeMode): void {
  const resolved = resolveMode(mode)
  document.documentElement.dataset.theme = resolved
  document.documentElement.dataset.themeMode = mode
}

export function saveMode(mode: ThemeMode): void {
  try {
    localStorage.setItem(KEY, mode)
  } catch {
    /* 存不进去也不影响这次使用 */
  }
  applyMode(mode)
}

/** 跟随系统时，系统切换要即时反映。返回取消函数。 */
export function watchSystem(onChange: () => void): () => void {
  if (!query) return () => {}
  const handler = () => {
    if (readMode() === 'system') onChange()
  }
  query.addEventListener('change', handler)
  return () => query.removeEventListener('change', handler)
}
