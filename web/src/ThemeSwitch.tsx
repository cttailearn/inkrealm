import { useEffect, useState } from 'react'
import { applyMode, readMode, saveMode, watchSystem, type ThemeMode } from './theme.ts'

const OPTIONS: { mode: ThemeMode; label: string; hint: string; icon: string }[] = [
  { mode: 'system', label: '自动', hint: '跟随系统外观', icon: '◐' },
  { mode: 'light', label: '浅色', hint: '灯下的宣纸', icon: '☀' },
  { mode: 'dark', label: '深色', hint: '墨里的夜', icon: '☾' },
]

export default function ThemeSwitch() {
  const [mode, setMode] = useState<ThemeMode>(() => readMode())

  useEffect(() => {
    applyMode(readMode())
    const off = watchSystem(() => {
      applyMode('system')
      setMode('system')
    })
    return off
  }, [])

  const pick = (next: ThemeMode) => {
    setMode(next)
    saveMode(next)
  }

  return (
    <div className="theme-switch" role="group" aria-label="界面主题">
      {OPTIONS.map((o) => (
        <button
          key={o.mode}
          type="button"
          className={mode === o.mode ? 'on' : ''}
          onClick={() => pick(o.mode)}
          title={o.hint}
          aria-pressed={mode === o.mode}
        >
          <span aria-hidden>{o.icon}</span>
          <em>{o.label}</em>
        </button>
      ))}
    </div>
  )
}
