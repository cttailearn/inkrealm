import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentTrace,
  Blueprint,
  CanonVerdict,
  CheckOutcome,
  Choice,
  Ending,
  GameState,
  NpcLine,
  ProjectMeta,
  SessionData,
  TurnEvent,
  TurnRecord,
  WorldBible,
} from '../../shared/types.ts'
import {
  AGENT_NAMES,
  BRANCH_KIND_LABELS,
  DEFAULT_CLOCKS,
  DEFAULT_STATS,
  ENDING_LABELS,
  ITEM_KIND_LABELS,
  ROLE_LABELS,
} from '../../shared/types.ts'
import { getJson, postJson, sseStream } from './api.ts'
import { Avatar, Empty, Meter } from './ui.tsx'

interface Props {
  projectId: string
  onBack: () => void
}

interface Opening {
  title: string
  situation: string
  hook: string
  sceneId: string
  locationId: string
  actId: string
  choices?: Choice[]
}

interface Phase {
  phase: string
  label: string
  status: 'start' | 'done'
  ms?: number
}

interface Live {
  choiceText: string
  narration: string
  npcs: NpcLine[]
  check?: CheckOutcome
  canon?: CanonVerdict
  traces: AgentTrace[]
  phases: Phase[]
  scene?: { sceneId: string; title: string; locationId: string; actId: string; fresh?: boolean }
  choices: Choice[]
}

function hour(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function paras(text: string) {
  return text
    .split(/\n{1,}/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export default function Game({ projectId, onBack }: Props) {
  const [meta, setMeta] = useState<ProjectMeta | null>(null)
  const [bible, setBible] = useState<WorldBible | null>(null)
  const [blueprint, setBlueprint] = useState<Blueprint | null>(null)
  const [session, setSession] = useState<SessionData | null>(null)
  const [game, setGame] = useState<GameState | null>(null)
  const [turns, setTurns] = useState<TurnRecord[]>([])
  const [live, setLive] = useState<Live | null>(null)
  const [opening, setOpening] = useState<Opening | null>(null)
  const [ending, setEnding] = useState<Ending | null>(null)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [openTrace, setOpenTrace] = useState<number | null>(null)

  const liveRef = useRef<Live | null>(null)
  const storyRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  const applySession = useCallback((s: SessionData) => {
    setSession(s)
    setGame(s.state)
    setTurns(s.turns)
  }, [])

  const reloadBlueprint = useCallback(async () => {
    const data = await getJson<{ project: ProjectMeta; bible: WorldBible | null; blueprint: Blueprint | null }>(
      `/api/projects/${projectId}`,
    )
    if (data.blueprint) setBlueprint(data.blueprint)
    setMeta(data.project)
  }, [projectId])

  const startNew = useCallback(async () => {
    const res = await postJson<{ session: SessionData; opening: Opening }>(`/api/projects/${projectId}/sessions`)
    applySession(res.session)
    setOpening(res.opening)
    setEnding(null)
    setLive(null)
    setInput('')
  }, [projectId, applySession])

  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const data = await getJson<{ project: ProjectMeta; bible: WorldBible | null; blueprint: Blueprint | null }>(
          `/api/projects/${projectId}`,
        )
        if (!alive) return
        setMeta(data.project)
        setBible(data.bible)
        setBlueprint(data.blueprint)
        if (!data.bible || !data.blueprint) {
          setError('这个工程还没有编译完成，先回到书架点「编译这本书」。')
          setLoading(false)
          return
        }
        const latest = await getJson<{ sessionId: string | null }>(`/api/projects/${projectId}/sessions`)
        if (!alive) return
        if (latest.sessionId) {
          const res = await getJson<{ session: SessionData }>(`/api/projects/${projectId}/sessions/${latest.sessionId}`)
          if (!alive) return
          applySession(res.session)
          setOpening(null)
        } else {
          await startNew()
        }
        setLoading(false)
      } catch (err) {
        if (!alive) return
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [projectId, applySession, startNew])

  useEffect(() => {
    const el = storyRef.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [turns.length, live?.narration, live?.npcs.length, live?.check, ending])

  /** 走一个回合。有了选择就带上 choiceId，没有就是玩家自己写的动作。 */
  const play = useCallback(
    async (choice?: Choice) => {
      const text = (choice?.text ?? input).trim()
      if (!text || busy || !session || game?.endingId) return
      if (choice?.locked) return
      setBusy(true)
      setInput('')
      setError('')
      stick.current = true
      const base: Live = { choiceText: text, narration: '', npcs: [], traces: [], phases: [], choices: [] }
      liveRef.current = base
      setLive({ ...base })

      try {
        const stream = sseStream(`/api/projects/${projectId}/sessions/${session.id}/turn`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(choice ? { choiceId: choice.id, input: text } : { input: text }),
        })
        for await (const raw of stream) {
          const ev = raw as unknown as TurnEvent
          const cur: Live | null = liveRef.current
          if (!cur) continue
          switch (ev.type) {
            case 'phase': {
              const entry: Phase = { phase: ev.phase, label: ev.label, status: ev.status, ms: ev.ms }
              const idx = cur.phases.findIndex((p) => p.phase === ev.phase)
              if (idx >= 0) cur.phases[idx] = entry
              else cur.phases.push(entry)
              break
            }
            case 'trace':
              cur.traces.push(ev.trace)
              break
            case 'npc':
              cur.npcs.push(ev.npc)
              break
            case 'token':
              cur.narration += ev.text
              break
            case 'check':
              cur.check = ev.check
              break
            case 'canon':
              cur.canon = ev.canon
              break
            case 'scene':
              cur.scene = { sceneId: ev.sceneId, title: ev.title, locationId: ev.locationId, actId: ev.actId, fresh: ev.fresh }
              break
            case 'state':
              setGame(ev.state)
              break
            case 'choices':
              cur.choices = ev.choices
              break
            case 'done':
              setTurns((prev) => [...prev, ev.record])
              if (ev.ending) setEnding(ev.ending)
              break
            case 'error':
              setError(ev.message)
              break
            default:
              break
          }
          setLive({ ...cur, npcs: [...cur.npcs], traces: [...cur.traces], phases: [...cur.phases] })
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        try {
          const res = await getJson<{ session: SessionData }>(`/api/projects/${projectId}/sessions/${session.id}`)
          applySession(res.session)
        } catch {
          /* 网络抖动时保留本地画面 */
        }
        liveRef.current = null
        setLive(null)
        setBusy(false)
        // 走了「原著没写到这里」的岔路，场景表会多一场，需要刷新蓝图
        void reloadBlueprint().catch(() => {})
      }
    },
    [busy, session, game?.endingId, projectId, applySession, input, reloadBlueprint],
  )

  const sceneOf = useCallback(
    (id?: string) => (id && blueprint ? blueprint.scenes.find((s) => s.id === id) : undefined),
    [blueprint],
  )
  const locationOf = useCallback(
    (id?: string) => (id && bible ? bible.locations.find((l) => l.id === id) : undefined),
    [bible],
  )
  const scene = sceneOf(live?.scene?.sceneId ?? game?.sceneId)
  const location = locationOf(scene?.locationId ?? game?.locationId)
  const act = blueprint?.acts.find((a) => a.id === (live?.scene?.actId ?? game?.actId))

  const playerCharacter = useMemo(() => bible?.characters.find((c) => c.role === 'player'), [bible])
  const hueOf = useCallback((id: string) => bible?.characters.find((c) => c.id === id)?.hue ?? 40, [bible])

  const ended = Boolean(game?.endingId) || Boolean(ending)
  const choices: Choice[] = live?.choices.length ? live.choices : (turns[turns.length - 1]?.choices ?? opening?.choices ?? [])

  /* 数字键选选项：AVG 里最自然的手感 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (busy || ended || e.metaKey || e.ctrlKey || e.altKey) return
      const el = document.activeElement
      const typing = el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
      if (typing && e.key !== 'Escape') return
      const n = Number(e.key)
      if (!n || n < 1 || n > choices.length) return
      const pick = choices[n - 1]
      if (!pick || pick.locked) return
      e.preventDefault()
      void play(pick)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, ended, choices, play])

  if (loading) {
    return (
      <div className="page" style={{ maxWidth: 720 }}>
        <div className="thinking" style={{ marginTop: 80 }}>
          <span className="spinner" /> 正在打开这本世界…
        </div>
      </div>
    )
  }

  if (error && !bible) {
    return (
      <div className="page" style={{ maxWidth: 720 }}>
        <Empty>{error}</Empty>
        <div style={{ marginTop: 16 }}>
          <button className="btn" onClick={onBack}>
            返回书架
          </button>
        </div>
      </div>
    )
  }

  const statsDefs = blueprint?.systems.stats ?? []
  const clockDefs = blueprint?.systems.clocks ?? []
  const relations = game ? Object.entries(game.relations).filter(([, v]) => v !== 0) : []
  const covered = game && scene ? (game.covered[scene.id] ?? []) : []
  const lastCanon = live?.canon ?? turns[turns.length - 1]?.canon

  return (
    <div className="table">
      {/* ─────────── 左：世界状态 ─────────── */}
      <aside className="table-col left">
        <div className="side-scroll">
          <div className="scene-card">
            <div className="where">
              {act ? act.title : '序'} · {location?.name ?? '未知之地'}
            </div>
            <h3>{scene?.title ?? '尚未开场'}</h3>
            {scene?.objective ? <div className="obj">目标：{scene.objective}</div> : null}
            {scene?.atmosphere ? (
              <div className="obj" style={{ borderTop: 0, paddingTop: 4 }}>
                {scene.atmosphere}
              </div>
            ) : null}
          </div>

          {scene?.sourceRef || scene?.mustEvents.length ? (
            <div>
              <h4 className="panel-title">原典</h4>
              <div className="canon-card">
                {scene?.sourceRef ? (
                  <div className="canon-src">
                    {scene.sourceRef.chapter ? `第 ${scene.sourceRef.chapter} 章` : ''}
                    {scene.sourceRef.title ? ` · ${scene.sourceRef.title}` : ''}
                  </div>
                ) : (
                  <div className="canon-src">原著未写</div>
                )}
                {scene?.sourceRef?.excerpt ? <blockquote>{scene.sourceRef.excerpt}</blockquote> : null}
                {scene?.sourceRef ? (
                  <>
                    <ul className="canon-events">
                      {scene.mustEvents.map((e, i) => (
                        <li key={i} className={covered.includes(i) ? 'done' : ''}>
                          <span className="tick">{covered.includes(i) ? '✓' : '○'}</span>
                          {e}
                        </li>
                      ))}
                    </ul>
                    <div className="canon-foot">
                      已复现 {covered.length} / {scene.mustEvents.length} 件原著事件
                    </div>
                  </>
                ) : (
                  <div className="canon-foot">这一场是场景铸形师现场补出来的岔路，原书里没有。</div>
                )}
              </div>
            </div>
          ) : null}

          {playerCharacter ? (
            <div>
              <h4 className="panel-title">主角</h4>
              <div className="actor" style={{ marginBottom: 8 }}>
                <Avatar name={playerCharacter.name} hue={playerCharacter.hue} size={26} />
                <span className="who">{playerCharacter.name}</span>
                <span className="rel">{playerCharacter.title}</span>
              </div>
            </div>
          ) : null}

          <div>
            <h4 className="panel-title">状态</h4>
            {statsDefs.map((s) => (
              <Meter
                key={s.key}
                label={s.label}
                value={game?.stats[s.key] ?? s.start}
                max={s.max}
                tone={s.key === 'will' ? 'will' : s.key === 'vigor' ? 'jade' : 'gold'}
              />
            ))}
          </div>

          {clockDefs.length ? (
            <div>
              <h4 className="panel-title">时钟</h4>
              {clockDefs.map((c) => (
                <Meter
                  key={c.key}
                  label={c.label}
                  value={game?.clocks[c.key] ?? c.start}
                  max={c.max}
                  tone={c.key === 'danger' ? 'red' : 'gold'}
                />
              ))}
            </div>
          ) : null}

          <div>
            <h4 className="panel-title">随身之物</h4>
            {game && game.inventory.length ? (
              <div className="chips">
                {game.inventory.map((it) => {
                  const item = bible?.items.find((i) => i.id === it.itemId)
                  return (
                    <span className="chip" key={it.itemId} title={item ? `${ITEM_KIND_LABELS[item.kind]} · ${item.desc}` : ''}>
                      {item?.name ?? it.itemId}
                      {it.qty > 1 ? <span className="qty">×{it.qty}</span> : null}
                    </span>
                  )
                })}
              </div>
            ) : (
              <div className="faint" style={{ fontSize: 12 }}>
                两手空空。
              </div>
            )}
          </div>

          <div>
            <h4 className="panel-title">心事</h4>
            {game && game.agenda.length ? (
              <ul className="list-dash">
                {game.agenda.slice(0, 5).map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            ) : (
              <div className="faint" style={{ fontSize: 12 }}>
                还没有确定要做什么。
              </div>
            )}
          </div>

          {game && game.foreshadow.length ? (
            <div>
              <h4 className="panel-title">伏笔</h4>
              <ul className="list-dash">
                {game.foreshadow.slice(-4).map((f, i) => (
                  <li key={i}>{f}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {relations.length ? (
            <div>
              <h4 className="panel-title">关系</h4>
              <div className="actors">
                {relations.map(([id, v]) => {
                  const c = bible?.characters.find((x) => x.id === id)
                  return (
                    <div className="actor" key={id}>
                      <Avatar name={c?.name ?? '？'} hue={c?.hue ?? 40} size={22} />
                      <span className="who">{c?.name ?? id}</span>
                      <span className="rel" style={{ color: v > 0 ? 'var(--good)' : 'var(--bad)' }}>
                        {v > 0 ? `+${v}` : v}
                      </span>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>
      </aside>

      {/* ─────────── 中：叙事流 ─────────── */}
      <main className="table-col center">
        <div
          className="story"
          ref={storyRef}
          onScroll={(e) => {
            const el = e.currentTarget
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140
          }}
        >
          <div className="story-inner">
            <div className="scene-banner">
              <span className="label">{meta?.title ?? bible?.title ?? '无名之书'}</span>
              <span className="line" />
              <span className="label" style={{ color: 'var(--faint)', letterSpacing: 2 }}>
                {turns.length} 回合
              </span>
            </div>

            {opening ? (
              <div className="turn-block">
                <div className="scene-banner">
                  <span className="line" />
                  <span className="label">{opening.title || '开场'}</span>
                  <span className="line" />
                </div>
                <div className="narration">
                  <p>{opening.situation}</p>
                  <p style={{ color: 'var(--gold)' }}>{opening.hook}</p>
                </div>
                <div className="faint" style={{ fontSize: 12, marginTop: 14, fontStyle: 'italic' }}>
                  挑一个方向——也可以自己写一句话。
                </div>
              </div>
            ) : null}

            {turns.map((t, i) => {
              const moved = t.sceneAfter && t.sceneAfter !== t.sceneBefore
              const target = moved ? sceneOf(t.sceneAfter) : undefined
              return (
                <div className="turn-block" key={t.id ?? i}>
                  {moved && target ? (
                    <div className="scene-banner">
                      <span className="line" />
                      <span className="label">{target.title}</span>
                      <span className="line" />
                    </div>
                  ) : null}
                  <div className="turn-meta">
                    <span className="n">第 {t.turn} 回合</span>
                    <span className="spacer" />
                    <span>{hour(t.at)}</span>
                  </div>
                  <div className={`action-echo ${t.branchId ? 'pick' : ''}`}>
                    <b>{t.branchText ?? t.playerInput}</b>
                  </div>
                  {t.check ? <CheckBlock check={t.check} /> : null}
                  <Narration text={t.narration} />
                  <NpcLines lines={t.npcs} hueOf={hueOf} />
                  {t.canon ? <CanonLine canon={t.canon} /> : null}
                </div>
              )
            })}

            {live ? (
              <div className="turn-block">
                {live.scene ? (
                  <div className="scene-banner">
                    <span className="line" />
                    <span className="label">
                      {live.scene.title}
                      {live.scene.fresh ? <em className="fresh-tag">原著未写</em> : null}
                    </span>
                    <span className="line" />
                  </div>
                ) : null}
                <div className="turn-meta">
                  <span className="n">第 {(game?.turn ?? turns.length) + 1} 回合</span>
                  <span className="spacer" />
                  <span>正在演绎</span>
                </div>
                <div className="action-echo pick">
                  <b>{live.choiceText}</b>
                </div>
                {live.check ? <CheckBlock check={live.check} /> : null}
                {live.narration ? <Narration text={live.narration} streaming /> : null}
                <NpcLines lines={live.npcs} hueOf={hueOf} />
                {!live.narration && !live.npcs.length ? (
                  <div className="thinking">
                    <span className="spinner" />
                    {live.phases.filter((p) => p.status === 'done').slice(-1)[0]?.label ?? '正在按原著推进'}
                  </div>
                ) : null}
              </div>
            ) : null}

            {ending ? <EndingCard ending={ending} onRestart={() => void startNew()} /> : null}
            {ended && !ending ? (
              <div className="ending-card">
                <div className="kind">终局</div>
                <h3>故事到此为止</h3>
                <p>这一段旅程已经走到了它的尽头。你可以带着这段记忆，重新走进这本书。</p>
                <button className="btn primary" style={{ marginTop: 14 }} onClick={() => void startNew()}>
                  重新开始
                </button>
              </div>
            ) : null}
          </div>
        </div>

        <div className="composer-wrap">
          <div className="composer-inner">
            {error ? (
              <div className="cinnabar" style={{ fontSize: 12.5, marginBottom: 8 }}>
                {error}
              </div>
            ) : null}
            {!ended && choices.length ? (
              <div className="choice-list">
                {choices.map((c, i) => (
                  <button
                    key={c.id}
                    className={`choice-row ${c.locked ? 'locked' : ''} ${c.kind === 'secret' ? 'secret' : ''}`}
                    onClick={() => void play(c)}
                    disabled={busy || c.locked}
                    title={c.locked ? (c.hint ?? '还走不通') : c.intent}
                  >
                    <span className="num">{i + 1}</span>
                    <span className="txt">{c.text}</span>
                    <span className="tags">
                      {c.kind ? <em className={`kind ${c.kind}`}>{BRANCH_KIND_LABELS[c.kind] ?? c.kind}</em> : null}
                      {c.fresh ? <em className="kind fresh">原典未写</em> : null}
                      {c.check ? (
                        <em className="kind check">
                          {c.check.label} · DC{c.check.dc}
                        </em>
                      ) : null}
                      {c.locked && c.hint ? <em className="kind lock">{c.hint}</em> : null}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
            <div className="composer">
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                disabled={busy || ended}
                placeholder={ended ? '故事已经结束。' : busy ? '正在按原著推进…' : '也可以自己写一句话（例如：把灯举过头顶）'}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void play()
                  }
                }}
              />
              <button className="send" onClick={() => void play()} disabled={busy || ended || !input.trim()} title="发送（Enter）">
                {busy ? <span className="spinner" /> : '→'}
              </button>
            </div>
            <div className="composer-hint">
              <span>
                <kbd>1</kbd>–<kbd>{Math.min(choices.length || 4, 9)}</kbd> 选项
              </span>
              <span>
                <kbd>Enter</kbd> 发送
              </span>
              <span style={{ flex: 1 }} />
              {lastCanon ? <span>忠实度 {lastCanon.fidelity}</span> : null}
              {game ? <span>回合 {game.turn} / 60</span> : null}
            </div>
          </div>
        </div>
      </main>

      {/* ─────────── 右：智能体 ─────────── */}
      <aside className="table-col right">
        <div className="side-scroll">
          <div>
            <h4 className="panel-title">本回合调度</h4>
            {live && live.phases.length ? (
              <div className="steps" style={{ padding: 0 }}>
                {live.phases.map((p) => (
                  <div
                    key={p.phase}
                    className={`step ${p.status === 'done' ? 'done' : 'running'}`}
                    style={{ gridTemplateColumns: '20px 1fr auto', padding: '7px 4px' }}
                  >
                    <span className="mark" style={{ width: 18, height: 18 }}>
                      {p.status === 'done' ? '✓' : '·'}
                    </span>
                    <span className="name">{p.label}</span>
                    <span className="meta">{p.ms ? `${(p.ms / 1000).toFixed(1)}s` : ''}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="faint" style={{ fontSize: 12 }}>
                选一个选项后，这里会依次亮起司命、演员、叙事者、史官与原典校书人。
              </div>
            )}
          </div>

          <div>
            <h4 className="panel-title">智能体调用</h4>
            {(() => {
              const list = live?.traces.length ? live.traces : (turns[turns.length - 1]?.trace ?? [])
              if (!list.length) return <div className="faint" style={{ fontSize: 12 }}>暂无</div>
              return list.map((tr, i) => (
                <div className="trace-item" key={`${tr.agent}-${i}`}>
                  <div className="trace-head">
                    <span className="name">{AGENT_NAMES[tr.agent] ?? tr.label ?? tr.agent}</span>
                    <span className={tr.ok ? 'ok' : 'fail'}>{tr.ok ? '✓' : '×'}</span>
                    <span className="ms">{tr.ms}ms</span>
                  </div>
                  <div
                    className={`trace-say ${openTrace === i ? 'open' : ''}`}
                    onClick={() => setOpenTrace(openTrace === i ? null : i)}
                    title="点击展开原始输出"
                  >
                    {summarizeTrace(tr)}
                  </div>
                  {openTrace === i ? <div className="trace-raw open">{tr.raw || '（空）'}</div> : null}
                </div>
              ))
            })()}
          </div>

          <div>
            <h4 className="panel-title">世界</h4>
            <div style={{ fontSize: 12.2, color: 'var(--muted)', lineHeight: 1.75 }}>
              <div style={{ color: 'var(--ink-dim)' }}>{bible?.world.name}</div>
              <div className="faint">{bible?.world.era}</div>
              <div style={{ marginTop: 6 }}>{bible?.world.synopsis}</div>
            </div>
            {bible?.world.rules.length ? (
              <ul className="list-dash" style={{ marginTop: 10 }}>
                {bible.world.rules.slice(0, 3).map((r) => (
                  <li key={r.name}>{r.constraint || r.name}</li>
                ))}
              </ul>
            ) : null}
          </div>

          {bible?.characters.length ? (
            <div>
              <h4 className="panel-title">人物</h4>
              <div className="actors">
                {bible.characters
                  .filter((c) => c.role !== 'player')
                  .slice(0, 6)
                  .map((c) => (
                    <div className="actor" key={c.id} title={c.motivation}>
                      <Avatar name={c.name} hue={c.hue} size={22} />
                      <span className="who">{c.name}</span>
                      <span className="rel">{ROLE_LABELS[c.role]}</span>
                    </div>
                  ))}
              </div>
            </div>
          ) : null}

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              className="btn small ghost"
              onClick={() => {
                if (window.confirm('重开一局？当前存档仍然保留在磁盘上，但界面会从开场重新开始。')) void startNew()
              }}
            >
              重开一局
            </button>
            <button className="btn small ghost" onClick={onBack}>
              回到书架
            </button>
          </div>
        </div>
      </aside>
    </div>
  )
}

function Narration({ text, streaming }: { text: string; streaming?: boolean }) {
  const list = paras(text)
  return (
    <div className="narration">
      {list.map((p, i) => (
        <p key={i}>
          {p}
          {streaming && i === list.length - 1 ? <span className="cursor" /> : null}
        </p>
      ))}
    </div>
  )
}

function CanonLine({ canon }: { canon: CanonVerdict }) {
  return (
    <div className={`canon-line ${canon.ok ? 'ok' : 'no'}`}>
      <span className="who">{AGENT_NAMES['guard']}</span>
      <span className="score">忠实度 {canon.fidelity}</span>
      {canon.note ? <span className="note">{canon.note}</span> : null}
      {canon.issues.length ? <span className="issues">{canon.issues.join('；')}</span> : null}
    </div>
  )
}

function NpcLines({ lines, hueOf }: { lines: NpcLine[]; hueOf: (id: string) => number }) {
  if (!lines.length) return null
  return (
    <div className="npc-block">
      {lines.map((l, i) => (
        <div className="npc-line" key={`${l.characterId}-${i}`}>
          <Avatar name={l.name} hue={hueOf(l.characterId)} size={40} />
          <div className="bubble">
            <div className="npc-name">
              {l.name}
              {l.mood ? <em>· {l.mood}</em> : null}
            </div>
            <div className="npc-text">{l.line}</div>
            {l.action ? <div className="npc-act">{l.action}</div> : null}
          </div>
        </div>
      ))}
    </div>
  )
}

const STAT_LABEL: Record<string, string> = Object.fromEntries(DEFAULT_STATS.map((s) => [s.key, s.label]))
const CLOCK_LABEL: Record<string, string> = Object.fromEntries(DEFAULT_CLOCKS.map((c) => [c.key, c.label]))

function summarizeTrace(tr: AgentTrace): string {
  const raw = (tr.raw ?? '').trim()
  if (!raw) return '（无输出）'
  let v: Record<string, unknown> | null = null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) v = parsed as Record<string, unknown>
  } catch {
    v = null
  }
  if (!v) return raw.replace(/\s+/g, ' ').slice(0, 64)
  if (tr.agent === 'director') {
    const check = v['check'] as Record<string, unknown> | null | undefined
    const npcs = Array.isArray(v['activatedNpcIds']) ? (v['activatedNpcIds'] as unknown[]).length : 0
    const bits = [String(v['intent'] ?? '—'), String(v['tone'] ?? '')].filter(Boolean)
    if (npcs) bits.push(`${npcs} 人在场`)
    if (check) bits.push(`检定 ${String(check['stat'] ?? '')} DC${String(check['dc'] ?? '')}`)
    return bits.join(' · ')
  }
  if (tr.agent === 'scenesmith') {
    const inner = v['scene'] as Record<string, unknown> | undefined
    const title = inner ? String(inner['title'] ?? '') : String(v['title'] ?? '')
    return title ? `补写了一场「${title}」` : '补写了一场岔路'
  }
  if (tr.agent === 'guard') {
    const ok = v['ok'] === true
    return `忠实度 ${String(v['fidelity'] ?? '—')} · ${ok ? '对得上原典' : '有出入'}`
  }
  if (tr.agent === 'actor') {
    const line = String(v['line'] ?? '').replace(/^[「“"『']|[」”"』']$/g, '')
    return line ? `${String(v['name'] ?? '')}：${line.slice(0, 36)}` : '（沉默）'
  }
  if (tr.agent === 'archivist') {
    const bits: string[] = []
    const stats = (v['stats'] ?? {}) as Record<string, number>
    for (const [k, n] of Object.entries(stats)) bits.push(`${STAT_LABEL[k] ?? k} ${n > 0 ? '+' : ''}${n}`)
    const clocks = (v['clocks'] ?? {}) as Record<string, number>
    for (const [k, n] of Object.entries(clocks)) bits.push(`${CLOCK_LABEL[k] ?? k} ${n > 0 ? '+' : ''}${n}`)
    if (v['sceneId']) bits.push(`转场 ${String(v['sceneId'])}`)
    return bits.length ? bits.join(' · ') : '无变化'
  }
  if (tr.agent === 'foreseer') {
    const hooks = Array.isArray(v['hooks']) ? (v['hooks'] as unknown[]) : []
    return hooks.length ? String(hooks[0]).slice(0, 48) : '没有新的伏笔'
  }
  if (tr.agent === 'narrator' || typeof v['text'] === 'string') return String(v['text'] ?? '').slice(0, 60)
  return raw.replace(/\s+/g, ' ').slice(0, 64)
}

function CheckBlock({ check }: { check: CheckOutcome }) {
  return (
    <div className={`check-block ${check.success ? 'ok' : 'no'}`}>
      <div className="dice">{check.roll}</div>
      <div className="info">
        <div className="title">
          <b>{check.label || check.stat}</b> 检定 · d20 {check.roll} +{check.total - check.roll} = {check.total} · 难度 {check.dc} ·{' '}
          {check.success ? '成功' : '失败'}
        </div>
        {check.note ? <div className="note">{check.note}</div> : null}
      </div>
    </div>
  )
}

function EndingCard({ ending, onRestart }: { ending: Ending; onRestart: () => void }) {
  return (
    <div className="ending-card">
      <div className="kind">{ENDING_LABELS[ending.kind] ?? '结局'}</div>
      <h3>{ending.title}</h3>
      <p>{ending.epilogue}</p>
      <button className="btn primary" style={{ marginTop: 16 }} onClick={onRestart}>
        带着这段记忆，再读一遍
      </button>
    </div>
  )
}
