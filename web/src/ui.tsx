import { useEffect } from 'react'
import type { CSSProperties, ReactNode } from 'react'

/** 把一个色相变成 CSS 变量，交给 .avatar / .project-card 之类的组件着色 */
export function hueVar(hue: number): CSSProperties {
  return { '--hue': `hsl(${hue} 44% 62%)` } as CSSProperties
}

export function Avatar({ name, hue, size }: { name: string; hue: number; size?: number }) {
  const px = size ?? 26
  return (
    <span className="avatar" style={{ ...hueVar(hue), width: px, height: px, fontSize: Math.round(px * 0.42) }}>
      {name.slice(0, 1)}
    </span>
  )
}

export function Meter({
  label,
  value,
  max,
  tone = 'jade',
  note,
}: {
  label: string
  value: number
  max: number
  tone?: 'jade' | 'gold' | 'red' | 'will'
  note?: string
}) {
  const pct = max > 0 ? Math.max(0, Math.min(1, value / max)) * 100 : 0
  return (
    <div className="stat">
      <div className="row">
        <span className="name">{label}</span>
        <span className="val">
          {value}/{max}
          {note ? ` · ${note}` : ''}
        </span>
      </div>
      <div className={`bar ${tone}`}>
        <i style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

export function Modal({
  title,
  hint,
  children,
  footer,
  onClose,
  wide,
  size,
}: {
  title: string
  hint?: string
  children: ReactNode
  footer?: ReactNode
  onClose: () => void
  wide?: boolean
  /** 提示词编辑器这类要放长文本的，比 wide 再宽一档 */
  size?: 'normal' | 'wide' | 'huge'
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const width = size === 'huge' ? 'min(1180px, 100%)' : size === 'wide' || wide ? 'min(880px, 100%)' : undefined

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog" style={width ? { width } : undefined}>
        <h2>{title}</h2>
        {hint ? <p className="hint">{hint}</p> : null}
        {children}
        {footer ? <div className="dialog-actions">{footer}</div> : null}
      </div>
    </div>
  )
}

export function Spinner() {
  return <span className="spinner" />
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>
}
