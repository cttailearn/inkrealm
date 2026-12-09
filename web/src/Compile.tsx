import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  CompileEvent,
  CompileLogEntry,
  CompileState,
  CompileStep,
  FailureAdvice,
  ProjectMeta,
} from '../../shared/types.ts'
import { AGENT_NAMES, STEP_LABELS } from '../../shared/types.ts'
import { getJson, postJson, sseStream } from './api.ts'

export type CompileMode = 'compile' | 'extend'

interface Props {
  projectId: string
  title: string
  /** compile = 从零编译；extend = 把后面的章节接到已有蓝图上 */
  mode?: CompileMode
  onPlay: (meta: ProjectMeta) => void
  onBack: () => void
  onChanged: () => void
  onStage?: (stage: 'running' | 'ready' | 'error') => void
}

interface Outline {
  total: number
  done: number
  chapters: { index: number; title: string; chars: number }[]
}

/** 进度条上的百分比：编译把 0-100 写进 meta，读数时只做四舍五入。 */
function pctOf(progress: number | undefined): number {
  const raw = progress ?? 0
  return Math.round((raw <= 1 ? raw * 100 : raw) * 10) / 10
}

const STEP_ORDER = [
  'ingest',
  'chapters',
  'tone',
  'world',
  'cast',
  'plot',
  'level',
  'passage',
  'adapt',
  'script',
  'validate',
  'assemble',
]

const EXTEND_ORDER = ['chapters', 'level', 'passage', 'adapt', 'script', 'validate', 'assemble']

function fallbackSteps(ids: string[], agent = 'compiler'): CompileStep[] {
  return ids.map((id) => ({
    id,
    label: STEP_LABELS[id] ?? id,
    agent: agent as CompileStep['agent'],
    desc: '',
    status: 'pending',
  }))
}

/** 长书默认先编这么多章，剩下的以后续编。 */
const FIRST_SLICE = 30

export default function Compile({ projectId, title, mode = 'compile', onPlay, onBack, onChanged, onStage }: Props) {
  const [meta, setMeta] = useState<ProjectMeta | null>(null)
  const [outline, setOutline] = useState<Outline | null>(null)
  const [state, setState] = useState<CompileState | null>(null)
  const [logs, setLogs] = useState<CompileLogEntry[]>([])
  const [artifact, setArtifact] = useState<{ name: string; preview: string } | null>(null)
  const [done, setDone] = useState<ProjectMeta | null>(null)
  const [error, setError] = useState('')
  /** 失败原因分类与可操作建议 */
  const [advice, setAdvice] = useState<FailureAdvice | null>(null)
  /** 这次编译复用了上次的哪些步骤 */
  const [resumed, setResumed] = useState<string[]>([])
  const [attempt, setAttempt] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  /** null = 还在等目录；否则是这次要编到第几章 */
  const [limit, setLimit] = useState<number | null>(null)
  /** 选章面板：长书一上来不直接烧 token，先问「这次编到第几章」 */
  const [picking, setPicking] = useState(false)
  /**
   * 页面打开时这本书已经在编译（刷新回来，或另一个标签页在跑）。
   *
   * 这种情况不能重新发一次编译请求：服务端会拒绝，更糟的是两份编译会抢着
   * 写同一份断点。改成盯着 meta.json 上那份进度看，编完自动切过去。
   */
  const [watching, setWatching] = useState(false)

  const logRef = useRef<HTMLDivElement>(null)
  const startedAt = useRef(0)
  const started = useRef(false)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const [p, o] = await Promise.all([
          getJson<{ project: ProjectMeta }>(`/api/projects/${projectId}`),
          getJson<Outline>(`/api/projects/${projectId}/outline`),
        ])
        if (!alive) return
        setMeta(p.project)
        setOutline(o)
        /* 已经编过一部分：续编默认一次接多少章 */
        const from = mode === 'extend' ? (p.project.coverage?.to ?? 0) : 0
        const rest = o.total - from
        const guess = Math.min(o.total, from + Math.max(FIRST_SLICE, Math.min(rest, FIRST_SLICE)))
        setLimit(guess)
        /* 这个工程正在编译（刷新回来 / 另一个标签页在跑）：只看进度，别重新发起 */
        if (p.project.status === 'compiling') {
          setWatching(true)
          setPicking(false)
          started.current = true
          startedAt.current = Date.now() - 0
          onStage?.('running')
          return
        }
        /* 书不长、也不是续编：直接开跑，别让用户多点一次 */
        if (o.total <= FIRST_SLICE && mode === 'compile') {
          started.current = false
        } else {
          setPicking(true)
        }
      } catch {
        if (alive) setLimit(null)
      }
    })()
    return () => {
      alive = false
    }
  }, [projectId, mode])

  /* 「看着它编」：每 2 秒回读一次 meta，编完 / 失败就切到对应状态 */
  useEffect(() => {
    if (!watching) return
    let alive = true
    const tick = async () => {
      try {
        const p = await getJson<{ project: ProjectMeta }>(`/api/projects/${projectId}`)
        if (!alive) return
        setMeta(p.project)
        if (p.project.status === 'ready') {
          setWatching(false)
          setDone(p.project)
          onStage?.('ready')
          onChanged()
        } else if (p.project.status === 'error' || p.project.status === 'draft') {
          setWatching(false)
          setError(p.project.error ?? '编译中断了。')
          onStage?.('error')
          onChanged()
        }
      } catch {
        /* 网络抖一下不改变事实，下一拍再读 */
      }
    }
    void tick()
    const timer = window.setInterval(() => void tick(), 2000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [watching, projectId, onChanged, onStage])

  useEffect(() => {
    if (started.current) return
    if (picking) return
    if (limit === null) return
    started.current = true
    setLogs([])
    setState(null)
    setDone(null)
    setError('')
    setAdvice(null)
    setResumed([])
    setArtifact(null)
    startedAt.current = Date.now()
    onStage?.('running')

    let cancelled = false
    const timer = window.setInterval(() => {
      if (!cancelled) setElapsed(Date.now() - startedAt.current)
    }, 500)

    const url =
      mode === 'extend'
        ? `/api/projects/${projectId}/extend?chapters=${limit}`
        : `/api/projects/${projectId}/compile${limit && outline && limit < outline.total ? `?chapters=${limit}` : ''}`

    ;(async () => {
      try {
        for await (const raw of sseStream(url)) {
          if (cancelled) break
          const ev = raw as unknown as CompileEvent
          if (ev.type === 'state') setState(ev.state)
          else if (ev.type === 'log') setLogs((prev) => [...prev, ev.entry])
          else if (ev.type === 'artifact') setArtifact({ name: ev.name, preview: ev.preview })
          else if (ev.type === 'resume') setResumed(ev.reused)
          else if (ev.type === 'done') {
            setDone(ev.meta)
            setMeta(ev.meta)
            onStage?.('ready')
            onChanged()
          } else if (ev.type === 'error') {
            setError(ev.message)
            setAdvice(ev.advice ?? null)
            onStage?.('error')
            onChanged()
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
          onStage?.('error')
        }
      } finally {
        cancelled = true
        window.clearInterval(timer)
      }
    })()

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [projectId, attempt, limit, picking, mode, outline, onChanged, onStage])

  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logs])

  const steps: CompileStep[] = useMemo(() => {
    const live = state?.steps ?? []
    const ids = mode === 'extend' ? EXTEND_ORDER : STEP_ORDER
    if (live.length) return live
    /* 没有实时事件流（刷新回来只看进度）时，用 meta 上落盘的那份步骤 */
    if (meta?.steps?.length) return meta.steps
    return fallbackSteps(ids)
  }, [state, mode, meta])

  const progress = useMemo(() => {
    if (done) return 100
    /* 实时事件优先；没有事件流就看 meta 上落盘的进度，而不是让进度条归零 */
    if (state) return pctOf(state.progress)
    return pctOf(meta?.progress)
  }, [state, done, meta])

  const finishedSteps = steps.filter((s) => s.status === 'done').length
  const running = steps.find((s) => s.status === 'running')
  const failed = steps.find((s) => s.status === 'error')
  const chars = meta?.stats.sourceChars ?? 0
  const total = outline?.total ?? 0
  const from = mode === 'extend' ? (meta?.coverage?.to ?? 0) : 0
  const remaining = outline ? outline.chapters.slice(from) : []
  const restChars = remaining.reduce((n, c) => n + c.chars, 0)

  const rangeLabel = () => {
    if (!outline) return ''
    const to = limit ?? total
    return mode === 'extend' ? `续编第 ${from + 1}–${to} 章` : `编译第 1–${to} 章`
  }

  return (
    <div className="page" style={{ maxWidth: picking ? 1240 : 1160 }}>
      <div className="compile-head">
        <div className="seal" style={{ width: 46, height: 46, fontSize: 24 }}>
          {(meta?.glyph ?? title).slice(0, 1)}
        </div>
        <div>
          <h1>{title}</h1>
          <div className="sub">
            {meta ? `${meta.author} · 原文 ${chars.toLocaleString()} 字 · ` : ''}
            {done
              ? mode === 'extend'
                ? '续编完成'
                : '编译完成'
              : error
                ? '编译中断'
                : picking
                  ? '还没开始'
                  : `${mode === 'extend' ? '正在续编' : '正在编译'} · ${(elapsed / 1000).toFixed(1)}s`}
          </div>
        </div>
        <span style={{ flex: 1 }} />
        {done ? (
          <button className="btn primary" onClick={() => onPlay(done)}>
            开始游玩 →
          </button>
        ) : null}
        <button className="btn ghost" onClick={onBack}>
          返回书架
        </button>
      </div>

      {picking ? (
        <SlicePicker
          mode={mode}
          total={total}
          outline={outline}
          limit={limit ?? total}
          chars={restChars}
          onChange={setLimit}
          onStart={() => setPicking(false)}
          onBack={onBack}
        />
      ) : null}

      {!picking ? (
        <>
          <div className="progress-track" style={{ marginBottom: 10 }}>
            <div className="progress-fill" style={{ width: `${progress}%` }} />
          </div>
          <div className="faint" style={{ fontSize: 11.5, display: 'flex', gap: 14 }}>
            <span>{progress}%</span>
            <span>
              {finishedSteps}/{steps.length} 步完成
            </span>
            {outline ? <span className="gold">· {rangeLabel()}</span> : null}
            {running ? <span className="gold">· {running.label}进行中</span> : null}
            {!done && !error && watching && meta?.stage ? <span className="gold">· {meta.stage}</span> : null}
            {!done && !error && !watching ? <span>· 每一步都是一次真实的智能体调用</span> : null}
          </div>

          {watching ? (
            <div className="resume-line">
              这本书正在别处编译。这里只读进度，不会再发起一次——两份编译抢着写同一份断点，谁都不会编完。
            </div>
          ) : null}

          {resumed.length ? (
            <div className="resume-line">
              接着上次的断点继续：{resumed.map((k) => STEP_LABELS[k] ?? k).join('、')} 直接复用，没有重跑
            </div>
          ) : null}

          <div className="compile-grid">
            <div className="card steps">
              {steps.map((s, i) => {
                const ms = s.startedAt && s.endedAt ? s.endedAt - s.startedAt : 0
                return (
                  <div key={s.id} className={`step ${s.status}`}>
                    <span className="mark">
                      {s.status === 'done' ? '✓' : s.status === 'error' ? '×' : s.status === 'running' ? '·' : i + 1}
                    </span>
                    <div>
                      <div className="name">{s.label}</div>
                      <div className="desc">{s.desc || STEP_HINT[s.id] || ''}</div>
                    </div>
                    <div className="meta">
                      {ms <= 0 ? '' : ms < 950 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`}
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="card log-panel">
              <div className="log-head">
                <span className="status-dot compiling" />
                <span>编译实况</span>
                <span style={{ flex: 1 }} />
                <span className="faint">{logs.length} 条</span>
              </div>
              <div className="log-body" ref={logRef}>
                {logs.length === 0 ? (
                  <div className="faint" style={{ fontSize: 12.5 }}>
                    正在唤醒编译总控…
                  </div>
                ) : (
                  logs.map((l, i) => (
                    <div key={i} className={`log-line ${l.level === 'artifact' ? 'artifact' : l.level}`}>
                      <span className="who">{AGENT_NAMES[l.agent] ?? l.agent}</span>
                      <span className="txt">{l.text}</span>
                    </div>
                  ))
                )}
                {error ? (
                  <div className="log-line error">
                    <span className="who">中断</span>
                    <span className="txt">{error}</span>
                  </div>
                ) : null}
              </div>
              {artifact ? (
                <div className="artifact-preview">
                  <h4>{artifact.name}</h4>
                  <pre>{artifact.preview}</pre>
                </div>
              ) : null}
            </div>
          </div>

          {done ? (
            <DonePanel
              meta={done}
              mode={mode}
              onPlay={() => onPlay(done)}
              onExtend={() => {
                started.current = false
                setDone(null)
                setError('')
                setLogs([])
                setState(null)
                setPicking(true)
                setAttempt((n) => n + 1)
              }}
            />
          ) : null}

          {error && !done ? (
            <FailurePanel
              message={error}
              advice={advice}
              failedLabel={failed?.label ?? '未知步骤'}
              onRetry={() => {
                started.current = false
                setAttempt((n) => n + 1)
              }}
              onChangeScope={() => {
                started.current = false
                setPicking(true)
              }}
              onRaiseTokens={(n) => {
                void (async () => {
                  try {
                    await postJson('/api/settings', { maxTokens: n })
                    started.current = false
                    setAttempt((a) => a + 1)
                  } catch {
                    /* 保存失败就让用户自己去设置里改 */
                  }
                })()
              }}
            />
          ) : null}
        </>
      ) : null}
    </div>
  )
}

/** 先编多少章：长书不该一上来就把整本烧进去。 */
function SlicePicker({
  mode,
  total,
  outline,
  limit,
  chars,
  onChange,
  onStart,
  onBack,
}: {
  mode: CompileMode
  total: number
  outline: Outline | null
  limit: number
  chars: number
  onChange: (n: number) => void
  onStart: () => void
  onBack: () => void
}) {
  const from = mode === 'extend' ? (outline?.done ?? 0) : 0
  const rest = Math.max(0, total - from)
  const stage = Math.max(0, limit - from)
  const presets = [Math.min(total, from + 12), Math.min(total, from + 30), Math.min(total, from + 60), total]
    .filter((n, i, arr) => n > from && arr.indexOf(n) === i)
  const allAtOnce = from + stage >= total
  const estChars = Math.round((chars / Math.max(1, rest)) * stage)

  /* 右侧：这次会编进来的章节目录。全书太长时只显示前 60 条，免得一屏塞几千行。 */
  const picked = (outline?.chapters ?? []).slice(from, limit)
  const shown = picked.slice(0, 60)
  const hidden = picked.length - shown.length
  const avgChars = picked.length ? Math.round(picked.reduce((n, c) => n + c.chars, 0) / picked.length) : 0

  return (
    <div className="slice-layout">
      <div className="card slice-card">
        <div className="eyebrow">{mode === 'extend' ? '继续往下编' : '这次编到哪里'}</div>
        <h2>
          {mode === 'extend'
            ? `已经编到第 ${from} 章，全书 ${total} 章`
            : `全书 ${total} 章，可以先编一段`}
        </h2>
        <p className="faint">
          编译只做一次，做完就落盘。这次没编到的章节，之后可以在书架或游玩页点「续编后续章节」接上——
          <b>续编只追加新的场景，已经读过的正文与选项一个字都不会改</b>。
        </p>

        <div className="slice-presets">
          {presets.map((n) => (
            <button
              key={n}
              className={`slice-preset ${n === limit ? 'on' : ''}`}
              onClick={() => onChange(n)}
            >
              <b>{n >= total ? '全部' : `前 ${n} 章`}</b>
              <span>{n >= total ? `${total} 章` : `${n - from} 章`}</span>
            </button>
          ))}
        </div>

        <div className="slice-custom">
          <span className="faint">编到第</span>
          <input
            className="input tiny"
            type="number"
            min={from + 1}
            max={total}
            value={limit}
            onChange={(e) => {
              const n = Number.parseInt(e.target.value, 10)
              if (Number.isFinite(n)) onChange(Math.min(total, Math.max(from + 1, n)))
            }}
          />
          <span className="faint">章</span>
          <span style={{ flex: 1 }} />
          <span className="faint">
            本次 <b className="gold">{stage}</b> 章 · 约 {estChars.toLocaleString()} 字
          </span>
        </div>

        <div className="slice-summary">
          <div>
            <span className="faint">平均每章</span>
            <b>{avgChars.toLocaleString()} 字</b>
          </div>
          <div>
            <span className="faint">预计分卷</span>
            <b>{Math.max(1, Math.ceil(stage / 6))} 卷</b>
          </div>
          <div>
            <span className="faint">编完还剩</span>
            <b>{Math.max(0, total - limit).toLocaleString()} 章</b>
          </div>
        </div>

        <div className="slice-foot">
          {allAtOnce ? (
            <span className="faint">全书一次编完。长书会分卷并发，耗时与 token 都更多。</span>
          ) : (
            <span className="faint">建议先编 30 章：够读出世界与人物，也够看清味道。剩下的随时能续。</span>
          )}
          <span style={{ flex: 1 }} />
          <button className="btn ghost" onClick={onBack}>
            返回书架
          </button>
          <button className="btn primary" onClick={onStart}>
            {mode === 'extend' ? `续编第 ${from + 1}–${limit} 章` : `编译第 1–${limit} 章`}
          </button>
        </div>
      </div>

      <div className="card slice-outline">
        <div className="log-head">
          <span>本次会编进来的 {picked.length} 章</span>
          <span style={{ flex: 1 }} />
          <span className="faint">
            第 {from + 1}–{limit} 章
          </span>
        </div>
        <div className="slice-outline-body">
          {shown.length === 0 ? (
            <div className="faint" style={{ fontSize: 12.5 }}>
              还在读目录…
            </div>
          ) : (
            shown.map((ch) => (
              <div key={ch.index} className="slice-ch">
                <span className="idx">{ch.index}</span>
                <span className="ttl">{ch.title || `第 ${ch.index} 章`}</span>
                <span className="n">{ch.chars.toLocaleString()}</span>
              </div>
            ))
          )}
          {hidden > 0 ? (
            <div className="slice-more faint">…还有 {hidden} 章没列出来</div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/** 编译失败：说清是什么问题、能不能修、怎么修。 */
function FailurePanel({
  message,
  advice,
  failedLabel,
  onRetry,
  onChangeScope,
  onRaiseTokens,
}: {
  message: string
  advice: FailureAdvice | null
  failedLabel: string
  onRetry: () => void
  onChangeScope: () => void
  onRaiseTokens: (n: number) => void
}) {
  const [open, setOpen] = useState(false)
  const hints = advice?.hints ?? []
  return (
    <div className="card fail-panel">
      <div className="fail-head">
        <span className="fail-dot" />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="fail-title">{advice?.title ?? '编译中断了'}</div>
          <div className="faint" style={{ fontSize: 12 }}>
            停在了「{failedLabel}」这一步
          </div>
        </div>
      </div>

      {hints.length ? (
        <ul className="fail-hints">
          {hints.map((h, i) => (
            <li key={i}>{h}</li>
          ))}
        </ul>
      ) : null}

      <div className="fail-actions">
        <button className="btn primary" onClick={onRetry}>
          接着编
        </button>
        {advice?.raiseMaxTokensTo ? (
          <button className="btn" onClick={() => onRaiseTokens(advice.raiseMaxTokensTo!)}>
            把输出上限调到 {advice.raiseMaxTokensTo.toLocaleString()}
          </button>
        ) : null}
        <button className="btn ghost" onClick={onChangeScope}>
          改一下范围
        </button>
        <span style={{ flex: 1 }} />
        <button className="btn ghost small" onClick={() => setOpen((v) => !v)}>
          {open ? '收起原始报错' : '看原始报错'}
        </button>
      </div>

      {open ? <pre className="fail-raw">{advice?.detail || message}</pre> : null}
    </div>
  )
}

function DonePanel({
  meta,
  mode,
  onPlay,
  onExtend,
}: {
  meta: ProjectMeta
  mode: CompileMode
  onPlay: () => void
  onExtend: () => void
}) {
  const cov = meta.coverage
  const partial = cov ? cov.to < cov.total : false
  const stats: { k: string; v: number | string }[] = [
    { k: '章节', v: cov ? `${cov.to} / ${cov.total}` : meta.stats.chapters },
    { k: '场景', v: meta.stats.scenes },
    { k: '人物', v: meta.stats.characters },
    { k: '原文', v: `${meta.stats.sourceChars.toLocaleString()} 字` },
  ]
  return (
    <div className="card done-panel">
      <div style={{ flex: 1, minWidth: 260 }}>
        <div className="eyebrow">{mode === 'extend' ? 'Extended' : 'Compiled'}</div>
        <div className="done-line">{meta.logline || '世界已经成形。'}</div>
        <div className="faint" style={{ fontSize: 12.5 }}>
          {partial
            ? `这次编到第 ${cov!.to} 章，后面还有 ${cov!.total - cov!.to} 章没有编。先玩着，想往下读随时点「续编后续章节」。`
            : '世界圣经与游戏蓝图已落盘。接下来，你说的每一句话都会被认真对待。'}
        </div>
      </div>
      <div style={{ display: 'flex', gap: 22 }}>
        {stats.map((s) => (
          <div key={s.k}>
            <div className="faint" style={{ fontSize: 11 }}>
              {s.k}
            </div>
            <div style={{ fontFamily: 'var(--serif)', fontSize: 18 }}>{s.v}</div>
          </div>
        ))}
      </div>
      {partial ? (
        <button className="btn" onClick={onExtend}>
          续编后续章节
        </button>
      ) : null}
      <button className="btn primary" onClick={onPlay}>
        开始游玩
      </button>
    </div>
  )
}

const STEP_HINT: Record<string, string> = {
  ingest: '读入原文，去噪、计数',
  chapters: '按标题或篇幅切成章节',
  tone: '判断题材、基调与主题',
  world: '立地理、势力、规则与冲突',
  cast: '为每个角色铸一张人物卡',
  plot: '把剧情测绘成场景与出口',
  level: '设计数值、时钟与结局条件',
  passage: '把原文段落原样装进每一场',
  adapt: '只在你要求的地方就地改原文',
  script: '把原文拆成旁白与台词',
  validate: '检查死路、悬空引用与因果',
  assemble: '装订世界圣经与游戏蓝图',
}
