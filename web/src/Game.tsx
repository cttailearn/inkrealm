/**
 * 演绎页：一本已经编译好的 AVG。
 *
 * 这里没有智能体、没有流式生成——玩家点一个选项，服务端做一次掷骰与结算，
 * 然后把这一场的原文段落原样翻出来。所以每一屏正文都是小说里真实存在的句子。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  Beat,
  Blueprint,
  CheckOutcome,
  Choice,
  Ending,
  GameState,
  NpcLine,
  ProjectMeta,
  SessionData,
  TurnRecord,
  TurnResponse,
  WorldBible,
} from '../../shared/types.ts'
import { BRANCH_KIND_LABELS, DEFAULT_CLOCKS, DEFAULT_STATS, ENDING_LABELS, ITEM_KIND_LABELS, ROLE_LABELS } from '../../shared/types.ts'
import { getJson, postJson } from './api.ts'
import { Avatar, Meter, Modal, Spinner } from './ui.tsx'

interface Props {
  projectId: string
  onBack: () => void
  onEdit?: () => void
}

interface Opening {
  title: string
  situation: string
  hook: string
  sceneId: string
  locationId: string
  actId: string
  passage: string[]
  lines: NpcLine[]
  script?: Beat[]
  choices: Choice[]
}

const STAT_LABEL = Object.fromEntries(DEFAULT_STATS.map((s) => [s.key, s.label]))
const CLOCK_LABEL = Object.fromEntries(DEFAULT_CLOCKS.map((c) => [c.key, c.label]))

/**
 * 分屏读原文：按字数切屏，而不是按段数。
 *
 * 中文网文一行一段，一章能切出近百段；按六段一屏要点十几次才读到选项，
 * 按六百字一屏才是「读一屏、翻一页」的节奏。
 */
const PAGE_CHARS = 600

function hour(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 「我在第几章」：编译期装订时按真实切片记下的原文出处。 */
function sourceLine(scene?: { sourceRef?: { chapter: number; chapterTo?: number; title: string } } | null): string {
  if (!scene?.sourceRef) return ''
  const { chapter, chapterTo, title } = scene.sourceRef
  const span = chapterTo && chapterTo > chapter ? `第 ${chapter}–${chapterTo} 章` : `第 ${chapter} 章`
  // 老工程的标题还带着「第1章」前缀，显示时再剥一层，别让界面出现两个章号
  const clean = title.replace(/^第\s*[0-9一二三四五六七八九十百千零两]{1,6}\s*[章回节卷篇]\s*/, '').trim()
  return clean ? `${span} · ${clean}` : span
}

function CheckBlock({ check }: { check: CheckOutcome }) {
  const stat = STAT_LABEL[check.stat] ?? check.stat
  return (
    <div className={`check-block ${check.success ? 'ok' : 'no'}`}>
      <div className="check-head">
        <span className="check-stat">
          {stat} · 难度 {check.dc}
        </span>
        <span className="check-roll">
          d20 {check.roll} {check.total - check.roll >= 0 ? '+' : '−'}
          {Math.abs(check.total - check.roll)} = {check.total}
        </span>
        <span className="check-verdict">{check.success ? '成功' : '失败'}</span>
      </div>
      {check.note ? <p className="check-note">{check.note}</p> : null}
    </div>
  )
}

/** 分镜：把这一场的原文按「旁白 / 台词」排开。
 *
 * 旁白是原文句子，一个字都没改；台词是从原文引号里拆出来的，说话人由上下文认出来。
 * 标着「补写」的那几句是编译期分镜师补的过渡——它不属于原文，所以明确标出来，
 * 鼠标移上去能看到为什么要补。
 */
function Script({ beats }: { beats: Beat[] }) {
  if (!beats.length) return <p className="narration muted">（这一场没有分到原文）</p>
  return (
    <div className="passage script">
      {beats.map((b) =>
        b.kind === 'dialogue' ? (
          <div className={`say-line kind-${b.source}`} key={b.id}>
            {b.who ? <span className="say-name">{b.who}</span> : null}
            <span>「{b.text}」</span>
            {b.source === 'added' ? (
              <span className="beat-tag" title={b.why ?? '这一句是补写的'}>
                补写
              </span>
            ) : null}
          </div>
        ) : (
          <p className={`narration beat-${b.kind}`} key={b.id} title={b.why ?? undefined}>
            {b.source === 'added' ? <span className="beat-tag">补写</span> : null}
            {b.text}
          </p>
        ),
      )}
    </div>
  )
}

/** 老存档没有分镜：把段落当成旁白显示，照样能读。 */
function beatsOf(rec: { beats?: Beat[]; passage: string[] }): Beat[] {
  if (rec.beats?.length) return rec.beats
  return rec.passage.map((text, i) => ({
    id: `fallback_${i}`,
    kind: 'view' as const,
    text,
    source: 'origin' as const,
  }))
}

/** 按字数把分镜切屏：一句台词不会被劈成两屏。 */
function sliceBeatPages(beats: Beat[], chars = PAGE_CHARS): Beat[][] {
  if (!beats.length) return [[]]
  const out: Beat[][] = []
  let page: Beat[] = []
  let acc = 0
  for (const b of beats) {
    page.push(b)
    acc += b.text.length
    if (acc >= chars) {
      out.push(page)
      page = []
      acc = 0
    }
  }
  if (page.length) out.push(page)
  return out.length ? out : [beats]
}

/**
 * 对白提示。
 *
 * 正文里本来就有这些句子（原文一字未改），所以只把「正文里没出现」的那几句
 * 单独挑出来当提示——否则同一句话会在同一屏出现两遍。
 */
function NpcLines({ lines, paras }: { lines: NpcLine[]; paras: string[] }) {
  const body = paras.join('\n')
  const extra = lines.filter((l) => l.line && !body.includes(l.line))
  if (!extra.length) return null
  return (
    <div className="say-wrap">
      {extra.map((l, i) => (
        <div className="say-line" key={`${i}-${l.characterId}-${l.line.slice(0, 6)}`}>
          <span className="say-name">{l.name}</span>
          <span>「{l.line}」</span>
        </div>
      ))}
    </div>
  )
}

function ChoiceList({
  choices,
  busy,
  onPick,
}: {
  choices: Choice[]
  busy: boolean
  onPick: (c: Choice) => void
}) {
  if (!choices.length) return <p className="muted small">这条路走到头了。</p>
  return (
    <div className="choice-list">
      {choices.map((c, i) => {
        const kind = c.kind ?? 'canon'
        return (
          <button
            type="button"
            key={c.id}
            className={`choice-row kind-${kind}${c.locked ? ' locked' : ''}`}
            disabled={busy || c.locked}
            onClick={() => onPick(c)}
          >
            <span className="num">{i + 1}</span>
            <span className="txt">{c.text}</span>
            <span className="tags">
              <span className={`kind ${kind}`}>{BRANCH_KIND_LABELS[kind] ?? kind}</span>
              {c.check ? (
                <span className="kind check">
                  {c.check.label} · DC{c.check.dc}
                </span>
              ) : null}
              {c.locked && c.hint ? <span className="hint">{c.hint}</span> : null}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function EndingCard({ ending }: { ending: Ending }) {
  return (
    <div className="ending-card">
      <div className="ending-kind">{ENDING_LABELS[ending.kind] ?? ending.kind}</div>
      <h3>{ending.title}</h3>
      <p>{ending.epilogue}</p>
    </div>
  )
}

export default function Game({ projectId, onBack, onEdit }: Props) {
  const [meta, setMeta] = useState<ProjectMeta | null>(null)
  const [bible, setBible] = useState<WorldBible | null>(null)
  const [blueprint, setBlueprint] = useState<Blueprint | null>(null)
  const [session, setSession] = useState<SessionData | null>(null)
  const [opening, setOpening] = useState<Opening | null>(null)
  const [ending, setEnding] = useState<Ending | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [pendingPick, setPendingPick] = useState('')
  /** 横向翻到第几屏（0 基）。最后一屏是「做决定」的那一屏。 */
  const [pageIdx, setPageIdx] = useState(0)
  const [historyOpen, setHistoryOpen] = useState(false)
  const readerRef = useRef<HTMLDivElement | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await getJson<{ project: ProjectMeta; bible: WorldBible; blueprint: Blueprint }>(`/api/projects/${projectId}`)
      setMeta(data.project)
      setBible(data.bible)
      setBlueprint(data.blueprint)
      const saved = await getJson<{ sessionId: string | null; turns: number; ended: boolean }>(`/api/projects/${projectId}/sessions`)
      if (saved.sessionId) {
        const old = await getJson<{ session: SessionData }>(`/api/projects/${projectId}/sessions/${saved.sessionId}`)
        setSession(old.session)
        const last = old.session.turns[old.session.turns.length - 1]
        if (last && old.session.state.endingId) {
          const found = data.blueprint.endings.find((e) => e.id === old.session.state.endingId)
          setEnding(found ?? null)
        }
        const scene = data.blueprint.scenes.find((s) => s.id === old.session.state.sceneId)
        setOpening({
          title: scene?.title ?? '',
          situation: '',
          hook: '',
          sceneId: old.session.state.sceneId,
          locationId: old.session.state.locationId,
          actId: old.session.state.actId,
          passage: scene?.passage ?? [],
          lines: scene?.lines ?? [],
          script: scene?.script ?? [],
          choices: last?.choices ?? [],
        })
      } else {
        await startNew()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  const startNew = useCallback(async () => {
    setError('')
    setEnding(null)
    try {
      const res = await postJson<{ session: SessionData; opening: Opening }>(`/api/projects/${projectId}/sessions`, {})
      setSession(res.session)
      setOpening(res.opening)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  const play = useCallback(
    async (choice?: Choice) => {
      if (!session) return
      if (choice?.locked) return
      const id = choice?.id ?? ''
      if (!id) return
      setBusy(true)
      setError('')
      setPendingPick(choice?.text ?? '')
      try {
        const res = await postJson<TurnResponse>(`/api/projects/${projectId}/sessions/${session.id}/turn`, { choiceId: id })
        setSession((prev) =>
          prev ? { ...prev, state: res.state, turns: [...prev.turns, res.record] } : prev,
        )
        if (res.ending) {
          setEnding(res.ending)
          setSession((prev) => (prev ? { ...prev, state: { ...prev.state, endingId: res.ending!.id } } : prev))
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
        setPendingPick('')
      }
    },
    [projectId, session],
  )

  const latest = session?.turns[session.turns.length - 1]
  const choices = ending ? [] : latest?.choices ?? opening?.choices ?? []
  const sceneId = session?.state.sceneId ?? opening?.sceneId ?? ''
  const scene = blueprint?.scenes.find((s) => s.id === sceneId) ?? null
  const act = blueprint?.acts.find((a) => a.id === (session?.state.actId ?? opening?.actId))
  const player = bible?.characters.find((c) => c.role === 'player') ?? bible?.characters[0] ?? null
  const state: GameState | null = session?.state ?? null

  /* 属性与时钟以蓝图为准：不同书的世界观不一样，硬编码一套只会显示成 11/10 这种怪数。 */
  const statDefs =
    blueprint && blueprint.systems.stats.length
      ? blueprint.systems.stats.map((s) => ({ key: s.key, label: s.label, max: s.max }))
      : DEFAULT_STATS.map((s) => ({ key: s.key, label: s.label, max: s.max }))
  const clockDefs =
    blueprint && blueprint.systems.clocks.length
      ? blueprint.systems.clocks.map((c) => ({ key: c.key, label: c.label, max: c.max }))
      : DEFAULT_CLOCKS.map((c) => ({ key: c.key, label: CLOCK_LABEL[c.key] ?? c.label, max: c.max }))

  /* 一场原文切成几屏：横向滑动读，最后一屏才是选项。 */
  const liveBeats = useMemo<Beat[]>(() => {
    if (latest) return beatsOf(latest)
    const script = opening?.script
    if (script?.length) return script
    return beatsOf({ passage: opening?.passage ?? [] })
  }, [latest, opening])
  const slices = useMemo(() => sliceBeatPages(liveBeats), [liveBeats])
  const pageCount = slices.length + 1
  const onChoicePage = pageIdx >= slices.length
  const curLines = latest ? latest.npcs : opening?.lines ?? []

  /** 翻到第 idx 屏：滚到那一页，并且把「现在读到哪」记下来。 */
  const goPage = useCallback(
    (next: number) => {
      const el = readerRef.current
      const idx = Math.max(0, Math.min(pageCount - 1, next))
      setPageIdx(idx)
      if (!el || !el.clientWidth) return
      el.scrollTo({ left: idx * el.clientWidth, behavior: 'smooth' })
    },
    [pageCount],
  )

  /* 手指/触控板滑到哪儿，页码就跟到哪儿。 */
  const onReaderScroll = useCallback(() => {
    const el = readerRef.current
    if (!el || !el.clientWidth) return
    const idx = Math.round(el.scrollLeft / el.clientWidth)
    setPageIdx((prev) => (prev === idx ? prev : idx))
  }, [])

  /* 换了一回合就回到第一屏——新的一屏从这一场的开头读起。 */
  useEffect(() => {
    setPageIdx(0)
    readerRef.current?.scrollTo({ left: 0 })
  }, [session?.turns.length, opening?.sceneId, projectId])

  /* 鼠标滚轮也当成左右滑动：竖着滚滚轮翻页，比拖滚动条自然。 */
  useEffect(() => {
    const el = readerRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
      if (el.scrollWidth <= el.clientWidth + 4) return
      e.preventDefault()
      el.scrollLeft += e.deltaY
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [loading, slices.length])

  /* ←/→ 翻屏，空格/回车翻到下一屏，数字键只在「选项」那一屏生效 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (historyOpen) return
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'TEXTAREA' || tag === 'INPUT') return
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault()
        goPage(pageIdx + 1)
        return
      }
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault()
        goPage(pageIdx - 1)
        return
      }
      if (e.key === ' ' || e.key === 'Enter') {
        if (!onChoicePage) {
          e.preventDefault()
          goPage(pageIdx + 1)
        }
        return
      }
      if (busy || ending || !onChoicePage) return
      const n = Number.parseInt(e.key, 10)
      if (!Number.isFinite(n) || n < 1 || n > 9) return
      const c = choices[n - 1]
      if (!c || c.locked) return
      e.preventDefault()
      void play(c)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, choices, ending, goPage, historyOpen, onChoicePage, pageIdx, play])

  if (loading) {
    return (
      <div className="page">
        <Spinner /> <span className="muted">正在翻开这本书…</span>
      </div>
    )
  }

  return (
    <div className="page game-page">
      {error ? (
        <div className="banner error">
          {error}
          <button type="button" className="btn ghost small" onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : null}

      <div className="table">
        {/* ── 左栏：此刻的处境 ── */}
        <aside className="table-col left">
          <div className="side-scroll">
            <section className="card scene-card">
              <div className="eyebrow">{act ? act.title : `第 ${session?.state.turn ?? 0} 回合`}</div>
              <h3>{opening?.title || scene?.title || '序'}</h3>
              <div className="muted small">{scene?.summary}</div>
              <div className="chips">
                <span className="chip">{scene?.atmosphere ?? '安静'}</span>
                {scene?.sourceRef ? <span className="chip gold">{sourceLine(scene)}</span> : null}
              </div>
            </section>

            {player ? (
              <section className="card">
                <div className="card-head">
                  <Avatar name={player.name} hue={player.hue} />
                  <div>
                    <div className="actor-name">{player.name}</div>
                    <div className="muted small">{ROLE_LABELS[player.role] ?? player.role}</div>
                  </div>
                </div>
                <div className="stats">
                  {statDefs.map((s, i) => (
                    <Meter
                      key={s.key}
                      label={s.label}
                      value={state?.stats[s.key] ?? 0}
                      max={s.max}
                      tone={s.key === 'will' ? 'will' : s.key === 'insight' || i === 2 ? 'jade' : 'gold'}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            {state ? (
              <section className="card">
                <div className="card-head">
                  <h4>情势</h4>
                </div>
                <div className="stats">
                  {clockDefs.map((c) => (
                    <Meter
                      key={c.key}
                      label={c.label}
                      value={state.clocks[c.key] ?? 0}
                      max={c.max}
                      tone={c.key === 'danger' ? 'red' : 'gold'}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            {state?.inventory.length ? (
              <section className="card">
                <div className="card-head">
                  <h4>随身之物</h4>
                </div>
                <div className="chips">
                  {state.inventory.map((it) => {
                    const item = bible?.items.find((x) => x.id === it.itemId)
                    return (
                      <span className="chip" key={it.itemId}>
                        {item?.name ?? it.itemId}
                        {it.qty > 1 ? ` ×${it.qty}` : ''}
                        <em>{ITEM_KIND_LABELS[item?.kind ?? 'lore']}</em>
                      </span>
                    )
                  })}
                </div>
              </section>
            ) : null}

            {state?.agenda.length ? (
              <section className="card">
                <div className="card-head">
                  <h4>心事</h4>
                </div>
                <ul className="list-dash">
                  {state.agenda.slice(0, 4).map((a, i) => (
                    <li key={`${i}-${a.slice(0, 6)}`}>{a}</li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        </aside>

        {/* ── 中栏：一屏一页，左右滑动读正文 ── */}
        <main className="table-col center">
          <div className="reader" ref={readerRef} onScroll={onReaderScroll}>
            {slices.map((beats, i) => (
              <section className="reader-page" key={`page-${i}`}>
                <div className="reader-inner">
                  {i === 0 ? (
                    <>
                      <div className="turn-head">
                        <span className="turn-no">{latest ? `第 ${latest.turn} 回合` : '序'}</span>
                        {latest?.choiceText ? (
                          <span className="turn-pick">你选了「{latest.choiceText}」</span>
                        ) : (
                          <span className="turn-pick">{scene?.title ?? ''}</span>
                        )}
                        {scene?.sourceRef ? (
                          <span className="muted small turn-src">{sourceLine(scene)}</span>
                        ) : null}
                      </div>
                      {!latest && opening?.hook ? (
                        <p className="muted small hook-line">
                          <span className="hook-label">引子</span>
                          {opening.hook}
                        </p>
                      ) : null}
                    </>
                  ) : null}
                  <Script beats={beats} />
                  {i === slices.length - 1 ? <NpcLines lines={curLines} paras={latest?.passage ?? opening?.passage ?? []} /> : null}
                </div>
              </section>
            ))}

            <section className="reader-page choice-page">
              <div className="reader-inner">
                {latest?.check ? <CheckBlock check={latest.check} /> : null}
                {latest ? <DeltaLine record={latest} /> : null}
                {ending ? (
                  <EndingCard ending={ending} />
                ) : (
                  <>
                    <div className="composer-head">
                      <span>{busy ? `${pendingPick}…` : '你要怎么做？'}</span>
                      <span className="muted small">
                        点选项，或按数字键 1-{Math.min(9, choices.length)}
                      </span>
                    </div>
                    {busy ? (
                      <span className="row-inline">
                        <Spinner /> <span className="muted">翻到下一页…</span>
                      </span>
                    ) : (
                      <ChoiceList choices={choices} busy={busy} onPick={play} />
                    )}
                    {ending ? null : (
                      <p className="muted small choice-foot">
                        这一场读完了。选一个方向，下一页就是新的原文。
                      </p>
                    )}
                  </>
                )}
              </div>
            </section>
          </div>

          <div className="reader-bar">
            <button
              type="button"
              className="pager"
              onClick={() => goPage(pageIdx - 1)}
              disabled={pageIdx === 0}
              aria-label="上一屏"
            >
              ‹
            </button>
            <div className="page-dots">
              {Array.from({ length: pageCount }, (_, i) => (
                <button
                  key={`dot-${i}`}
                  type="button"
                  className={`dot${i === pageIdx ? ' on' : ''}`}
                  onClick={() => goPage(i)}
                  aria-label={`第 ${i + 1} 屏`}
                />
              ))}
            </div>
            <span className="muted small pager-count">
              {pageIdx + 1} / {pageCount}
            </span>
            <span className="muted small pager-hint">左右滑动 · ←/→ 翻屏</span>
            {session?.turns.length ? (
              <button type="button" className="btn ghost small" onClick={() => setHistoryOpen(true)}>
                回看
              </button>
            ) : null}
            <button
              type="button"
              className="pager"
              onClick={() => goPage(pageIdx + 1)}
              disabled={pageIdx >= pageCount - 1}
              aria-label="下一屏"
            >
              ›
            </button>
          </div>
        </main>

        {historyOpen ? (
          <Modal
            title="这一局走过的路"
            hint={`${session?.turns.length ?? 0} 回合 · 正文与当时读到的一样`}
            onClose={() => setHistoryOpen(false)}
            wide
          >
            <div className="history-scroll">
              {session?.turns.map((t) => (
                <div className="turn-block" key={t.id}>
                  <div className="turn-head">
                    <span className="turn-no">第 {t.turn} 回合</span>
                    <span className="muted small">{hour(t.at)}</span>
                  </div>
                  {t.choiceText ? (
                    <div className="action-echo pick">
                      你选了 <b>{t.choiceText}</b>
                    </div>
                  ) : null}
                  <Script beats={beatsOf(t)} />
                  <NpcLines lines={t.npcs} paras={t.passage} />
                  {t.check ? <CheckBlock check={t.check} /> : null}
                  <DeltaLine record={t} />
                </div>
              ))}
            </div>
          </Modal>
        ) : null}

        {/* ── 右栏：这本书 ── */}
        <aside className="table-col right">
          <div className="side-scroll">
            <section className="card">
              <div className="card-head">
                <h4>原文出处</h4>
              </div>
              {scene?.sourceRef ? (
                <>
                  <div className="canon-src">{sourceLine(scene)}</div>
                  <blockquote>{scene.sourceRef.excerpt}</blockquote>
                </>
              ) : (
                <p className="muted small">这一场没有标注原文出处。</p>
              )}
            </section>

            {bible ? (
              <section className="card">
                <div className="card-head">
                  <h4>世界</h4>
                </div>
                <div className="side-title">{bible.world.name}</div>
                <p className="muted small">{bible.world.synopsis}</p>
                <div className="chips">
                  {bible.genre.map((g) => (
                    <span className="chip" key={g}>
                      {g}
                    </span>
                  ))}
                </div>
              </section>
            ) : null}

            {bible ? (
              <section className="card">
                <div className="card-head">
                  <h4>人物</h4>
                </div>
                <ul className="actors">
                  {bible.characters.map((c) => (
                    <li className="actor" key={c.id}>
                      <Avatar name={c.name} hue={c.hue} size={20} />
                      <div>
                        <div className="actor-name">{c.name}</div>
                        <div className="muted small">{ROLE_LABELS[c.role] ?? c.role}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <section className="card">
              <div className="card-head">
                <h4>这一局</h4>
              </div>
              <div className="muted small">
                {meta?.title} · {session?.turns.length ?? 0} 回合
                {meta?.adaptation
                  ? meta.adaptationApplied
                    ? ` · 按你的要求改过原文 ${meta.adaptationApplied} 处`
                    : ' · 提了改编要求，但改动没能落地（正文仍是原文）'
                  : ' · 正文即原文'}
              </div>
              <div className="row2" style={{ marginTop: 10 }}>
                <button type="button" className="btn ghost small" onClick={() => void startNew()}>
                  重开一局
                </button>
                <button type="button" className="btn ghost small" onClick={onBack}>
                  回到书架
                </button>
              </div>
              {onEdit ? (
                <button type="button" className="btn ghost small" style={{ width: '100%', marginTop: 8 }} onClick={onEdit}>
                  编辑这一本的选项
                </button>
              ) : null}
            </section>
          </div>
        </aside>
      </div>
    </div>
  )
}

/** 一个回合：先写玩家选了什么，再把这一场的原文翻出来。 */

const DELTA_LABEL: Record<string, string> = {
  stats: '属性',
  clocks: '情势',
  inventoryAdd: '得到',
  inventoryRemove: '失去',
  flags: '印记',
  relations: '关系',
  agendaAdd: '新心事',
  agendaDone: '了却',
  foreshadowAdd: '伏笔',
  sceneId: '换场',
  endingId: '结局',
}

function DeltaLine({ record }: { record: TurnRecord }) {
  const d = record.delta
  const bits: string[] = []
  for (const [key, val] of Object.entries(d)) {
    if (!val) continue
    if (key === 'stats' && typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, number>)) {
        if (v) bits.push(`${STAT_LABEL[k] ?? k} ${v > 0 ? '+' : '−'}${Math.abs(v)}`)
      }
    } else if (key === 'clocks' && typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, number>)) {
        if (v) bits.push(`${CLOCK_LABEL[k] ?? k} ${v > 0 ? '+' : '−'}${Math.abs(v)}`)
      }
    } else if (Array.isArray(val)) {
      if (!val.length) continue
      bits.push(`${DELTA_LABEL[key] ?? key} ${val.length} 项`)
    } else if (typeof val === 'number') {
      bits.push(`${DELTA_LABEL[key] ?? key} ${val > 0 ? '+' : '−'}${Math.abs(val)}`)
    }
  }
  if (!bits.length) return null
  return <div className="delta-line">{bits.join(' · ')}</div>
}
