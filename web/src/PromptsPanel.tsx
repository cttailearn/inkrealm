import { useEffect, useMemo, useState } from 'react'
import type { PromptInfo } from '../../shared/types.ts'
import { del, getJson, postJson } from './api.ts'
import type { PromptsPayload } from './kinds.ts'

/**
 * 智能体提示词编辑器
 *
 * 左边是这次编译里真正会跑模型的那些角色，右边是它的系统提示词。
 * 改完点保存就写进 data/prompts.json，下一次编译立刻按新提示词走；
 * 「恢复默认」把覆盖删掉，回到内置那一份——内置的永远在，不会丢。
 */

interface Props {
  /** 保存后回调，供上层刷新计数之类的展示 */
  onChanged?: (prompts: PromptInfo[]) => void
}

export default function PromptsPanel({ onChanged }: Props) {
  const [prompts, setPrompts] = useState<PromptInfo[]>([])
  const [active, setActive] = useState('')
  const [draft, setDraft] = useState('')
  const [showDefault, setShowDefault] = useState(false)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    void (async () => {
      try {
        const res = await getJson<PromptsPayload>('/api/prompts')
        setPrompts(res.prompts)
        const first = res.prompts[0]
        if (first) {
          setActive(first.key)
          setDraft(first.customText || first.defaultText)
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    })()
  }, [])

  const current = useMemo(() => prompts.find((p) => p.key === active) ?? null, [prompts, active])
  const editedCount = prompts.filter((p) => p.edited).length
  const dirty = Boolean(current) && draft !== (current?.customText || current?.defaultText || '')

  function pick(key: string) {
    const found = prompts.find((p) => p.key === key)
    if (!found) return
    setActive(key)
    setDraft(found.customText || found.defaultText)
    setShowDefault(false)
    setNote('')
    setError('')
  }

  async function save() {
    if (!current) return
    setBusy(true)
    setError('')
    setNote('')
    try {
      const res = await postJson<PromptsPayload>(`/api/prompts/${current.key}`, { text: draft })
      setPrompts(res.prompts)
      onChanged?.(res.prompts)
      const next = res.prompts.find((p) => p.key === current.key)
      if (next) setDraft(next.customText || next.defaultText)
      setNote('已保存。下一次编译就会用这份提示词。')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function restore() {
    if (!current) return
    setBusy(true)
    setError('')
    setNote('')
    try {
      const res = await del<PromptsPayload>(`/api/prompts/${current.key}`)
      setPrompts(res.prompts)
      onChanged?.(res.prompts)
      const next = res.prompts.find((p) => p.key === current.key)
      if (next) setDraft(next.defaultText)
      setNote('已恢复内置提示词。')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function restoreAll() {
    setBusy(true)
    setError('')
    setNote('')
    try {
      const res = await del<PromptsPayload>('/api/prompts')
      setPrompts(res.prompts)
      onChanged?.(res.prompts)
      const next = res.prompts.find((p) => p.key === active)
      if (next) setDraft(next.defaultText)
      setNote('所有提示词都回到内置版本了。')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (loading) return <p className="muted small">正在读取提示词…</p>

  return (
    <div className="prompt-grid">
      <aside className="prompt-list">
        {prompts.map((p) => (
          <button
            key={p.key}
            className={`prompt-item${p.key === active ? ' on' : ''}`}
            onClick={() => pick(p.key)}
            type="button"
          >
            <div className="pi-name">
              {p.name}
              {p.edited ? <span className="pi-flag">已改</span> : null}
            </div>
            <div className="pi-blurb">{p.blurb}</div>
          </button>
        ))}
      </aside>

      <div className="prompt-main">
        {current ? (
          <>
            <div className="prompt-head">
              <div>
                <b>{current.name}</b>
                <span className="muted small" style={{ marginLeft: 8 }}>
                  {current.json ? '输出 JSON' : '输出纯文本'} · {draft.length} 字
                </span>
              </div>
              <div className="prompt-actions">
                {current.edited ? (
                  <>
                    <button
                      className="btn ghost small"
                      onClick={() => setShowDefault((v) => !v)}
                      type="button"
                      title="看看内置的那一份写了什么"
                    >
                      {showDefault ? '收起内置版本' : '看内置版本'}
                    </button>
                    <button className="btn ghost small" onClick={restore} disabled={busy} type="button">
                      恢复默认
                    </button>
                  </>
                ) : null}
                <button className="btn primary small" onClick={save} disabled={busy || !dirty} type="button">
                  {busy ? '保存中…' : dirty ? '保存提示词' : '已保存'}
                </button>
              </div>
            </div>

            <textarea
              className="input prompt-text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              spellCheck={false}
            />

            {showDefault ? (
              <div className="prompt-default">
                <div className="pd-head">内置版本（只读）</div>
                <pre>{current.defaultText}</pre>
              </div>
            ) : null}

            <div className="note-block">
              提示词只影响<b>编译期</b>——也就是这一个智能体从小说里读出什么、怎么组织成场景与选项。
              改坏了不要紧：点「恢复默认」就回到内置那一份，已经编好的书不受影响。
              {editedCount > 0 ? (
                <div style={{ marginTop: 8 }}>
                  现在一共有 {editedCount} 个智能体的提示词被改过。
                  <button className="link-btn" onClick={restoreAll} disabled={busy} type="button">
                    全部恢复默认
                  </button>
                </div>
              ) : null}
            </div>

            {note ? <p className="jade small">{note}</p> : null}
            {error ? <p className="cinnabar small">{error}</p> : null}
          </>
        ) : (
          <p className="muted small">左边选一个智能体。</p>
        )}
      </div>
    </div>
  )
}
