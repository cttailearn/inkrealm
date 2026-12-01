import { useMemo, useRef, useState } from 'react'
import type { ProjectMeta } from '../../shared/types.ts'
import { postJson } from './api.ts'
import { Empty, Modal, hueVar } from './ui.tsx'

interface Props {
  projects: ProjectMeta[]
  onOpen: (project: ProjectMeta) => void
  onDelete: (project: ProjectMeta) => void
  onRefresh: () => void
}

const COMPILE_CHAIN = ['章节切分', '世界构架', '人物铸形', '情节测绘', '关卡设计', '因果校验']
const PLAY_CHAIN = ['司命', '叙事者', '角色演员', '史官', '伏笔官']

function statusText(p: ProjectMeta): string {
  if (p.status === 'ready') return p.stats.turns > 0 ? `已游玩 ${p.stats.turns} 回合` : '蓝图就绪'
  if (p.status === 'compiling') return '正在编译…'
  if (p.status === 'error') return '编译中断'
  return '尚未编译'
}

function ctaText(p: ProjectMeta): string {
  if (p.status === 'ready') return p.hasSave || p.stats.turns > 0 ? '继续游玩' : '开始游玩'
  if (p.status === 'compiling') return '查看进度'
  if (p.status === 'error') return '重新编译'
  return '编译这本书'
}

export default function Library({ projects, onOpen, onDelete, onRefresh }: Props) {
  const [showNew, setShowNew] = useState(false)
  const [title, setTitle] = useState('')
  const [author, setAuthor] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  const totals = useMemo(() => {
    const turns = projects.reduce((n, p) => n + p.stats.turns, 0)
    const chars = projects.reduce((n, p) => n + p.stats.sourceChars, 0)
    return { turns, chars }
  }, [projects])

  const chars = text.replace(/\s+/g, '').length
  const ready = chars >= 300

  async function importFile(file: File) {
    const raw = await file.text()
    setText(raw)
    if (!title) setTitle(file.name.replace(/\.(txt|md|markdown)$/i, ''))
  }

  async function create() {
    if (!ready || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await postJson<{ project: ProjectMeta }>('/api/projects', {
        title: title.trim(),
        author: author.trim(),
        text,
      })
      setShowNew(false)
      setTitle('')
      setAuthor('')
      setText('')
      onRefresh()
      onOpen(res.project)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function loadDemo() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const res = await postJson<{ project: ProjectMeta }>('/api/projects/demo')
      onRefresh()
      onOpen(res.project)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page">
      <section className="hero">
        <div className="hero-eyebrow">Novel → Playable World</div>
        <h1>把一本书，变成能走进去的世界</h1>
        <p>
          墨境先读完整本小说：切章、立世界、铸人物、画地图、排关卡、校因果，把散落在纸上的线索收拢成一份
          <em>世界圣经</em>与一份<em>游戏蓝图</em>。然后它换一副面孔上场——司命判断你的意图，演员替角色开口，
          叙事者把结果写成现场，史官记下每一点改变。你说的每一句话，都会真正改变这个世界。
        </p>
        <p className="faint" style={{ fontSize: 13 }}>
          9 位编译智能体 · 5 位演绎智能体 · 全状态持续记忆 · 可离线运行
        </p>

        <div className="pipeline">
          {COMPILE_CHAIN.map((label, i) => (
            <span key={label} style={{ display: 'contents' }}>
              <span className="pipe-chip">
                <i>{i + 1}</i>
                {label}
              </span>
              <span className="pipe-arrow">{i === COMPILE_CHAIN.length - 1 ? '⇢' : '→'}</span>
            </span>
          ))}
          {PLAY_CHAIN.map((label) => (
            <span key={label} className="pipe-chip" style={{ borderStyle: 'dashed' }}>
              <i style={{ background: 'rgba(194,73,47,.16)', color: '#e58a71', borderColor: 'rgba(194,73,47,.3)' }}>§</i>
              {label}
            </span>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 10, marginTop: 28, flexWrap: 'wrap' }}>
          <button className="btn primary" onClick={() => setShowNew(true)}>
            新建一部作品
          </button>
          <button className="btn" onClick={loadDemo} disabled={busy}>
            {busy ? '准备中…' : '载入演示《烛龙引》'}
          </button>
        </div>
        {error ? <p className="cinnabar" style={{ fontSize: 13, marginTop: 12 }}>{error}</p> : null}
      </section>

      <div className="section-head">
        <h2>书架</h2>
        <span>
          {projects.length} 部作品 · 累计 {totals.turns} 回合 · 已读 {totals.chars.toLocaleString()} 字
        </span>
      </div>

      {projects.length === 0 ? (
        <Empty>
          书架还是空的。点「新建一部作品」粘贴任意一篇小说（三千字以上最好），
          <br />
          或者先载入演示《烛龙引》，看看一部东方奇幻悬疑是怎么变成可玩世界的。
        </Empty>
      ) : (
        <div className="grid-projects">
          {projects.map((p) => (
            <div key={p.id} className="project-card" style={hueVar(p.hue)} onClick={() => onOpen(p)}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div className="glyph">{p.glyph}</div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h3 style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.title}</h3>
                  <div className="faint" style={{ fontSize: 11.5 }}>
                    {p.author}
                  </div>
                </div>
              </div>

              <div className="logline">{p.logline || '尚未编译：这本书里的人物与因果还在纸面上等待被唤醒。'}</div>

              <div className="stats">
                {p.status === 'ready' ? (
                  <>
                    <span>
                      <b>{p.stats.chapters || '—'}</b> 章
                    </span>
                    <span>
                      <b>{p.stats.scenes || '—'}</b> 幕
                    </span>
                    <span>
                      <b>{p.stats.characters || '—'}</b> 人
                    </span>
                    <span>
                      <b>{p.stats.turns}</b> 回合
                    </span>
                  </>
                ) : (
                  <>
                    <span>
                      <b>{(p.stats.sourceChars || 0).toLocaleString()}</b> 字原文
                    </span>
                    <span>
                      <b>{p.stats.chapters || '—'}</b> 章
                    </span>
                    <span className="faint">编译后生成世界蓝图</span>
                  </>
                )}
              </div>

              <div className="row-actions">
                <span className={`status-dot ${p.status}`} />
                <span className="faint" style={{ fontSize: 11.5 }}>
                  {statusText(p)}
                </span>
                <span style={{ flex: 1 }} />
                <button
                  className="btn small"
                  onClick={(e) => {
                    e.stopPropagation()
                    if (window.confirm(`确定把《${p.title}》连同存档一起删除？`)) onDelete(p)
                  }}
                >
                  删除
                </button>
                <button className="btn small primary">{ctaText(p)}</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {showNew ? (
        <Modal
          title="新建作品"
          hint="粘贴一部完整的小说。墨境会先把它读成章节，再逐层编译成可游玩的世界——篇幅越长，世界的褶皱越多。"
          onClose={() => setShowNew(false)}
          wide
          footer={
            <>
              <span className="faint" style={{ marginRight: 'auto', fontSize: 12 }}>
                已识别 {chars.toLocaleString()} 字{ready ? '' : '（至少 300 字）'}
              </span>
              <button className="btn ghost" onClick={() => setShowNew(false)}>
                取消
              </button>
              <button className="btn primary" onClick={create} disabled={!ready || busy}>
                {busy ? '创建中…' : '创建并编译'}
              </button>
            </>
          }
        >
          <div className="row2">
            <div className="field">
              <label>书名</label>
              <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如 烛龙引" />
            </div>
            <div className="field">
              <label>作者</label>
              <input className="input" value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="佚名" />
            </div>
          </div>

          <div className="field">
            <label style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              原文
              <button className="btn small ghost" onClick={() => fileRef.current?.click()}>
                导入 .txt / .md
              </button>
              <input
                ref={fileRef}
                type="file"
                accept=".txt,.md,.markdown,text/plain"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) void importFile(f)
                  e.target.value = ''
                }}
              />
            </label>
            <textarea
              className="textarea"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="把小说全文粘贴在这里。支持「第一章 …」这类标题，没有标题也能自动按篇幅分章。"
              style={{ minHeight: 260 }}
            />
          </div>
          {error ? <p className="cinnabar" style={{ fontSize: 13 }}>{error}</p> : null}
        </Modal>
      ) : null}
    </div>
  )
}
