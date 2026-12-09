import { useEffect, useMemo, useRef, useState } from 'react'
import type { ProjectMeta } from '../../shared/types.ts'
import { postJson, postRaw } from './api.ts'
import { countChars, countCharsLazily, estimateBytes, readFileWithProgress, sizeText } from './novel.ts'
import { Empty, Modal, hueVar } from './ui.tsx'

interface Props {
  projects: ProjectMeta[]
  onOpen: (project: ProjectMeta) => void
  onEdit: (project: ProjectMeta) => void
  onExtend: (project: ProjectMeta) => void
  onRestart: (project: ProjectMeta) => void
  onDelete: (project: ProjectMeta) => void
  onRefresh: () => void
}

const COMPILE_CHAIN = ['章节切分', '世界构架', '人物铸形', '情节测绘', '关卡设计', '原文装订', '因果校验']
const PLAY_CHAIN = ['翻页读原文', '掷骰结算', '选项分支', '达成结局']

/** 这本书还有没有没编的章节。 */
function restChapters(p: ProjectMeta): number {
  if (!p.coverage) return 0
  return Math.max(0, p.coverage.total - p.coverage.to)
}

function statusText(p: ProjectMeta): string {
  if (p.status === 'ready') {
    const rest = restChapters(p)
    const base = p.stats.turns > 0 ? `已游玩 ${p.stats.turns} 回合` : '蓝图就绪'
    return rest ? `${base} · 还有 ${rest} 章未编` : base
  }
  if (p.status === 'compiling') {
    /* 编译要跑几十分钟，书架上至少得能看出它编到哪了 */
    const pct = Math.round(p.progress ?? 0)
    return p.stage ? `正在编译 ${pct}% · ${p.stage}` : `正在编译 ${pct}%`
  }
  if (p.status === 'error') return p.resumable ? '编译中断（可从断点继续）' : '编译中断'
  return '尚未编译'
}

function ctaText(p: ProjectMeta): string {
  if (p.status === 'ready') return p.hasSave || p.stats.turns > 0 ? '继续游玩' : '开始游玩'
  if (p.status === 'compiling') return '查看进度'
  if (p.status === 'error') return p.resumable ? '接着编' : '重新编译'
  return '编译这本书'
}

/** 字数：大文本先给估值，空闲时再补精确值，避免粘贴几百万字时输入框卡住。 */
function useCharCount(text: string): number {
  const [chars, setChars] = useState(0)
  useEffect(() => {
    let exact = -1
    const cancel = countCharsLazily(text, (next, isExact) => {
      if (isExact) exact = next
      setChars(next)
    })
    return () => {
      cancel()
      void exact
    }
  }, [text])
  return chars
}

export default function Library({ projects, onOpen, onEdit, onExtend, onRestart, onDelete, onRefresh }: Props) {
  const [showNew, setShowNew] = useState(false)
  const [title, setTitle] = useState('')
  const [author, setAuthor] = useState('')
  const [text, setText] = useState('')
  const [adaptation, setAdaptation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  /* 导入大文件时的进度：几 M 的 txt 读起来要一两秒，不给反馈就像卡死了 */
  const [importing, setImporting] = useState<{ name: string; size: number; pct: number } | null>(null)
  /*
   * 几百万字的正文塞进 <textarea> 会让浏览器排版一次就卡四百多毫秒，
   * 所以大文件不铺到输入框里：只记住文件本身，等点「创建并编译」再读。
   */
  const [staged, setStaged] = useState<{ name: string; size: number; chars: number; text: string } | null>(null)
  const textRef = useRef<HTMLTextAreaElement | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const totals = useMemo(() => {
    const turns = projects.reduce((n, p) => n + p.stats.turns, 0)
    const chars = projects.reduce((n, p) => n + p.stats.sourceChars, 0)
    return { turns, chars }
  }, [projects])

  const chars = useCharCount(text)
  const stagedChars = staged ? staged.chars : 0
  const totalChars = staged ? stagedChars : chars
  const ready = totalChars >= 300

  async function importFile(file: File) {
    setImporting({ name: file.name, size: file.size, pct: 0 })
    setError('')
    try {
      const raw = await readFileWithProgress(file, (pct) => setImporting((prev) => (prev ? { ...prev, pct } : prev)))
      const count = countChars(raw)
      if (file.size > 1_500_000) {
        /* 大文件不铺进 textarea：浏览器排版一次就要几百毫秒，还会一直卡着滚动 */
        setStaged({ name: file.name, size: file.size, chars: count, text: raw })
        setText('')
      } else {
        setStaged(null)
        setText(raw)
      }
      if (!title) setTitle(file.name.replace(/\.(txt|md|markdown)$/i, ''))
    } catch {
      setError('这个文件读不出来。如果是 .docx / .pdf，先另存成 .txt 再导入。')
    } finally {
      setImporting(null)
    }
  }

  async function create() {
    if (!ready || busy) return
    setBusy(true)
    setError('')
    try {
      const body = staged ? staged.text : text
      /* 超过 1.5MB 走原始 body：正文不转义、不在前端拼一个巨大的 JSON 字符串 */
      const huge = estimateBytes(body) > 1_500_000
      const res = huge
        ? await postRaw<{ project: ProjectMeta }>(
            `/api/projects/raw?title=${encodeURIComponent(title.trim())}&author=${encodeURIComponent(
              author.trim(),
            )}&adaptation=${encodeURIComponent(adaptation.trim())}`,
            body,
          )
        : await postJson<{ project: ProjectMeta }>('/api/projects', {
            title: title.trim(),
            author: author.trim(),
            text: body,
            adaptation: adaptation.trim(),
          })
      setShowNew(false)
      setTitle('')
      setAuthor('')
      setText('')
      setStaged(null)
      setAdaptation('')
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
      <section className={`hero${projects.length > 0 ? ' compact' : ''}`}>
        <div className="hero-eyebrow">Novel → Playable World</div>
        <h1>把一本书，变成能走进去的世界</h1>
        <p>
          墨境先读完整本小说：切章、立世界、铸人物、画地图、排关卡、把原文段落逐段装进每一场、再校一遍因果。
          编译只做一次，做完就落盘——之后你玩的每一屏正文，都是小说里真实存在的句子，只是被切成了可以选择的段落。
          游玩时不再有任何模型参与，所以它永远离线、立刻响应，也不会把原著写跑偏。
        </p>
        <p className="faint hero-note" style={{ fontSize: 13 }}>
          10 位编译智能体 · 编译一次即可永久游玩 · 游玩期零模型调用 · 正文即原文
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

        <div className="hero-actions">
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
                      <b>{p.coverage ? `${p.coverage.to}/${p.coverage.total}` : p.stats.chapters || '—'}</b> 章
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

              <div className="card-foot">
                <div className="foot-status">
                  <span className={`status-dot ${p.status}`} />
                  <span className="foot-status-text" title={statusText(p)}>
                    {statusText(p)}
                  </span>
                </div>
                <div className="foot-actions">
                  {p.status === 'ready' ? (
                    <button
                      className="btn small"
                      onClick={(e) => {
                        e.stopPropagation()
                        onEdit(p)
                      }}
                      title="改选项、补分支、让 AI 补几条路"
                    >
                      编辑
                    </button>
                  ) : null}
                  {p.status === 'ready' && restChapters(p) > 0 ? (
                    <button
                      className="btn small"
                      title="把还没编的章节接到这本书后面，已读过的正文不会变"
                      onClick={(e) => {
                        e.stopPropagation()
                        onExtend(p)
                      }}
                    >
                      续编
                    </button>
                  ) : null}
                  {p.status === 'ready' && p.hasSave ? (
                    <button
                      className="btn small"
                      title="丢掉这一局，从第一场的原文重新读起（旧存档会留着）"
                      onClick={(e) => {
                        e.stopPropagation()
                        onRestart(p)
                      }}
                    >
                      重新开始
                    </button>
                  ) : null}
                  <button
                    className="btn small ghost foot-del"
                    title="连存档一起删除"
                    onClick={(e) => {
                      e.stopPropagation()
                      if (window.confirm(`确定把《${p.title}》连同存档一起删除？`)) onDelete(p)
                    }}
                  >
                    删除
                  </button>
                  <button className="btn small primary foot-cta">{ctaText(p)}</button>
                </div>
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
                已识别 {totalChars.toLocaleString()} 字{ready ? '' : '（至少 300 字）'}
              </span>
              <button className="btn ghost" onClick={() => setShowNew(false)}>
                取消
              </button>
              <button className="btn primary" onClick={create} disabled={!ready || busy}>
                {busy ? (staged ? '正在上传原文…' : '创建中…') : '创建并编译'}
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
              <button className="btn small ghost" onClick={() => fileRef.current?.click()} disabled={Boolean(importing)}>
                {importing ? '读取中…' : staged ? '换一个文件' : '导入 .txt / .md'}
              </button>
              {importing ? (
                <span className="import-pill" title={importing.name}>
                  <span className="import-name">{importing.name}</span>
                  <span className="import-bar">
                    <i style={{ width: `${Math.round(importing.pct * 100)}%` }} />
                  </span>
                  <span className="faint">{sizeText(importing.size)}</span>
                </span>
              ) : null}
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
            {staged ? (
              /* 大文件不铺进 textarea：一千万字排版一次要几百毫秒，还拖累滚动 */
              <div className="staged-file">
                <div className="staged-main">
                  <span className="staged-name">{staged.name}</span>
                  <span className="faint">
                    {sizeText(staged.size)} · {staged.chars.toLocaleString()} 字
                  </span>
                </div>
                <p className="faint staged-note">
                  这么长的正文不铺开写进输入框——铺开会把浏览器卡住。原样留在内存里，点「创建并编译」直接上传。
                </p>
                <button
                  className="btn small ghost"
                  onClick={() => {
                    setStaged(null)
                    window.setTimeout(() => textRef.current?.focus(), 30)
                  }}
                >
                  改用粘贴
                </button>
              </div>
            ) : (
              <textarea
                ref={textRef}
                className="textarea"
                value={text}
                onChange={(e) => setText(e.target.value)}
                onPaste={(e) => {
                  /* 粘贴几百万字同样会把浏览器卡住：直接转成暂存卡，别往 DOM 里塞 */
                  const pasted = e.clipboardData.getData('text')
                  if (pasted.length <= 1_500_000) return
                  e.preventDefault()
                  setStaged({
                    name: '粘贴的正文',
                    size: estimateBytes(pasted),
                    chars: countChars(pasted),
                    text: pasted,
                  })
                  setText('')
                }}
                placeholder="把小说全文粘贴在这里。支持「第一章 …」这类标题，没有标题也能自动按篇幅分章。"
                style={{ minHeight: 260 }}
              />
            )}
          </div>
          <div className="field">
            <label>改编要求（可留空）</label>
            <textarea
              className="textarea"
              value={adaptation}
              onChange={(e) => setAdaptation(e.target.value)}
              placeholder="留空＝正文一字不改，原样照搬小说。要改就写在这里，例如「把主角改成女性」「删掉所有关于雾的描写」——编译时只在你提到的句子上就地替换，没提到的句子一个标点都不动。"
              style={{ minHeight: 78 }}
            />
          </div>
          {error ? <p className="cinnabar" style={{ fontSize: 13 }}>{error}</p> : null}
        </Modal>
      ) : null}
    </div>
  )
}
