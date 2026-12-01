import { useEffect, useMemo, useRef, useState } from 'react'
import type { CompileEvent, CompileLogEntry, CompileState, CompileStep, ProjectMeta } from '../../shared/types.ts'
import { AGENT_NAMES, STEP_LABELS } from '../../shared/types.ts'
import { getJson, sseStream } from './api.ts'

interface Props {
  projectId: string
  title: string
  onPlay: (meta: ProjectMeta) => void
  onBack: () => void
  onChanged: () => void
  onStage?: (stage: 'running' | 'ready' | 'error') => void
}

const STEP_ORDER = ['ingest', 'chapters', 'tone', 'world', 'cast', 'plot', 'level', 'validate', 'assemble']

function fallbackSteps(): CompileStep[] {
  return STEP_ORDER.map((id) => ({
    id,
    label: STEP_LABELS[id] ?? id,
    agent: 'compiler',
    desc: '',
    status: 'pending',
  }))
}

export default function Compile({ projectId, title, onPlay, onBack, onChanged, onStage }: Props) {
  const [meta, setMeta] = useState<ProjectMeta | null>(null)
  const [state, setState] = useState<CompileState | null>(null)
  const [logs, setLogs] = useState<CompileLogEntry[]>([])
  const [artifact, setArtifact] = useState<{ name: string; preview: string } | null>(null)
  const [done, setDone] = useState<ProjectMeta | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [elapsed, setElapsed] = useState(0)

  const logRef = useRef<HTMLDivElement>(null)
  const startedAt = useRef(0)
  const started = useRef(false)

  useEffect(() => {
    let alive = true
    void getJson<{ project: ProjectMeta }>(`/api/projects/${projectId}`)
      .then((res) => alive && setMeta(res.project))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [projectId])

  useEffect(() => {
    if (started.current) return
    started.current = true
    setLogs([])
    setState(null)
    setDone(null)
    setError('')
    setArtifact(null)
    startedAt.current = Date.now()
    onStage?.('running')

    let cancelled = false
    const timer = window.setInterval(() => {
      if (!cancelled) setElapsed(Date.now() - startedAt.current)
    }, 500)

    ;(async () => {
      try {
        for await (const raw of sseStream(`/api/projects/${projectId}/compile`)) {
          if (cancelled) break
          const ev = raw as unknown as CompileEvent
          if (ev.type === 'state') setState(ev.state)
          else if (ev.type === 'log') setLogs((prev) => [...prev, ev.entry])
          else if (ev.type === 'artifact') setArtifact({ name: ev.name, preview: ev.preview })
          else if (ev.type === 'done') {
            setDone(ev.meta)
            setMeta(ev.meta)
            onStage?.('ready')
            onChanged()
          } else if (ev.type === 'error') {
            setError(ev.message)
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
  }, [projectId, attempt, onChanged, onStage])

  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logs])

  const steps: CompileStep[] = useMemo(() => {
    const live = state?.steps ?? []
    if (live.length === 0) return fallbackSteps()
    return live
  }, [state])

  const progress = useMemo(() => {
    if (done) return 100
    const raw = state?.progress ?? 0
    return Math.round((raw <= 1 ? raw * 100 : raw) * 10) / 10
  }, [state, done])

  const finishedSteps = steps.filter((s) => s.status === 'done').length
  const running = steps.find((s) => s.status === 'running')
  const failed = steps.find((s) => s.status === 'error')
  const chars = meta?.stats.sourceChars ?? 0

  return (
    <div className="page" style={{ maxWidth: 1160 }}>
      <div className="compile-head">
        <div className="seal" style={{ width: 46, height: 46, fontSize: 24 }}>
          {(meta?.glyph ?? title).slice(0, 1)}
        </div>
        <div>
          <h1>{title}</h1>
          <div className="sub">
            {meta ? `${meta.author} · 原文 ${chars.toLocaleString()} 字 · ` : ''}
            {done ? '编译完成' : error ? '编译中断' : `正在编译 · ${(elapsed / 1000).toFixed(1)}s`}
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

      <div className="progress-track" style={{ marginBottom: 10 }}>
        <div className="progress-fill" style={{ width: `${progress}%` }} />
      </div>
      <div className="faint" style={{ fontSize: 11.5, display: 'flex', gap: 14 }}>
        <span>{progress}%</span>
        <span>
          {finishedSteps}/{steps.length} 步完成
        </span>
        {running ? <span className="gold">· {running.label}进行中</span> : null}
        {!done && !error ? <span>· 每一步都是一次真实的智能体调用</span> : null}
      </div>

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
            {error ? <div className="log-line error"><span className="who">中断</span><span className="txt">{error}</span></div> : null}
          </div>
          {artifact ? (
            <div className="artifact-preview">
              <h4>{artifact.name}</h4>
              <pre>{artifact.preview}</pre>
            </div>
          ) : null}
        </div>
      </div>

      {done ? <DonePanel meta={done} onPlay={() => onPlay(done)} /> : null}
      {error && !done ? (
        <div className="card" style={{ marginTop: 18, padding: 18 }}>
          <div style={{ fontSize: 13.5, marginBottom: 10 }}>
            编译停在了「{failed?.label ?? '未知步骤'}」。可以重试——已经写下的中间产物不会丢失。
          </div>
          <button
            className="btn primary"
            onClick={() => {
              started.current = false
              setAttempt((n) => n + 1)
            }}
          >
            重新编译
          </button>
        </div>
      ) : null}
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
  validate: '检查死路、悬空引用与因果',
  assemble: '装订世界圣经与游戏蓝图',
}

function DonePanel({ meta, onPlay }: { meta: ProjectMeta; onPlay: () => void }) {
  const stats: { k: string; v: number | string }[] = [
    { k: '章节', v: meta.stats.chapters },
    { k: '场景', v: meta.stats.scenes },
    { k: '人物', v: meta.stats.characters },
    { k: '原文', v: `${meta.stats.sourceChars.toLocaleString()} 字` },
  ]
  return (
    <div className="card" style={{ marginTop: 18, padding: 20, display: 'flex', gap: 24, alignItems: 'center', flexWrap: 'wrap' }}>
      <div style={{ flex: 1, minWidth: 260 }}>
        <div className="gold" style={{ fontSize: 11, letterSpacing: 2.6, textTransform: 'uppercase' }}>
          Compiled
        </div>
        <div style={{ fontFamily: 'var(--serif)', fontSize: 20, margin: '6px 0 4px' }}>{meta.logline || '世界已经成形。'}</div>
        <div className="faint" style={{ fontSize: 12.5 }}>
          世界圣经与游戏蓝图已落盘。接下来，你说的每一句话都会被认真对待。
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
      <button className="btn primary" onClick={onPlay}>
        开始游玩
      </button>
    </div>
  )
}
