/**
 * 演绎页：一本已经编译好的 AVG。
 *
 * 这里没有智能体、没有流式生成——玩家点一个选项，服务端做一次掷骰与结算，
 * 然后把这一场的原文段落原样翻出来。所以每一屏正文都是小说里真实存在的句子。
 */

import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  AvatarOption,
  Beat,
  Blueprint,
  CheckOutcome,
  Checkpoint,
  Choice,
  Ending,
  GameState,
  NpcLine,
  ProjectMeta,
  ReadResponse,
  SaveInfo,
  SessionData,
  TurnRecord,
  TurnResponse,
  WorldBible,
} from '../../shared/types.ts'
import { BRANCH_KIND_LABELS, DEFAULT_CLOCKS, DEFAULT_STATS, ENDING_LABELS, ITEM_KIND_LABELS, ROLE_LABELS } from '../../shared/types.ts'
import { del, getJson, patchJson, postJson } from './api.ts'
import { Avatar, Meter, Modal, Spinner } from './ui.tsx'

interface Props {
  projectId: string
  onBack: () => void
  onEdit?: () => void
  /** 把还没编的章节接到这本书后面 */
  onExtend?: () => void
  /** 指定要续玩的存档；不传则续最近一份 */
  saveId?: string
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
  /** 开场读到第一个段内选择点就停：剩下的段落要「接着往下读」才翻开 */
  checkpoint?: Checkpoint | null
  remaining?: number
  /** 这一局你扮演谁：老工程没有这个字段 */
  actor?: Actor
}

/** 这一局你扮演的那个人，与带上路的那项能力。 */
interface Actor {
  avatarId: string
  characterId: string
  name: string
  hue: number
  situation: string
  drive: string
  talentId: string
  talentName: string
  talentDesc: string
  talentNote: string
}

const STAT_LABEL = Object.fromEntries(DEFAULT_STATS.map((s) => [s.key, s.label]))
const CLOCK_LABEL = Object.fromEntries(DEFAULT_CLOCKS.map((c) => [c.key, c.label]))

function hour(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 存档列表里那句「什么时候存的」。 */
function whenText(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const diff = Date.now() - d.getTime()
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))} 分钟前`
  const sameDay = new Date().toDateString() === d.toDateString()
  const hh = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (sameDay) return `今天 ${hh}`
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hh}`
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
/**
 * 正文。
 *
 * memo 很关键：翻页时 pageIdx 一变，Game 整个重渲染，但正文这一屏的 children
 * 一字节都没变。不 memo 的话每次翻页都要重建几百个 <p>，一帧就掉到 34ms。
 *
 * `you` 是这一局玩家扮演的人的角色 id：编译期分镜只写人名，因为同一本书
 * 谁都能当主角；把「你」这个字放在渲染层换，才能让不同的人读同一份原文。
 */
/** 原文里的引号：中文小说用「“…”」，也有用「「…」」的。 */
const QUOTE_RE = /[“「]([^”」]{1,400})[”」]/g

/**
 * 正文的渲染方式：**把原文段落原样打印出来**。
 *
 * 分镜（beats）只用来做两件事：把引号里的话标成对白、认出这句是谁说的。
 * 打印时用的仍是 scene.passage 里的那串字符本身——不重排、不替换人名、不改标点。
 * 之前按拍逐条渲染，会把作者的一整段切成好几段，还把弯引号换成了「」，
 * 那就不是「正文即原文」了。
 */
const Script = memo(function Script({
  beats,
  passage,
  you,
}: {
  beats: Beat[]
  passage: string[]
  you?: string | undefined
}) {
  const hasPara = beats.some((b) => typeof b.para === 'number')

  /* 老存档没有 para：还是按拍显示，不然对不上段落 */
  if (!hasPara) {
    if (!beats.length) return <p className="narration muted">（这一场没有分到原文）</p>
    return (
      <div className="passage script">
        {beats.map((b) => (
          <BeatView key={b.id} beat={b} you={you} />
        ))}
      </div>
    )
  }

  /* para → 这一段里的台词拍（按出现顺序），用来标注说话人与「你」 */
  const byPara = new Map<number, Beat[]>()
  /* 补写的句子没有对应段落：挂到它前面那一段的末尾，照样看得见，也标着「补写」 */
  const addedByPara = new Map<number, Beat[]>()
  let lastPara = -1
  for (const b of beats) {
    if (typeof b.para === 'number') lastPara = b.para
    if (b.source === 'added') {
      const key = typeof b.para === 'number' ? b.para : lastPara
      const list = addedByPara.get(key) ?? []
      list.push(b)
      addedByPara.set(key, list)
      continue
    }
    if (b.kind !== 'dialogue' || typeof b.para !== 'number') continue
    const list = byPara.get(b.para) ?? []
    list.push(b)
    byPara.set(b.para, list)
  }

  if (!passage.length) return <p className="narration muted">（这一场没有分到原文）</p>

  return (
    <div className="passage script">
      {passage.map((text, pi) => {
        const lines = byPara.get(pi) ?? []
        let q = 0
        const parts: ReactNode[] = []
        let cursor = 0
        QUOTE_RE.lastIndex = 0
        for (const m of text.matchAll(QUOTE_RE)) {
          const at = m.index ?? 0
          if (at > cursor) parts.push(text.slice(cursor, at))
          const beat = lines[q]
          q += 1
          const mine = Boolean(you && beat?.characterId === you)
          parts.push(
            <span className={`said${mine ? ' mine' : ''}`} key={`${pi}_${at}`}>
              {m[0]}
              {mine ? <em className="said-you">你</em> : null}
            </span>,
          )
          cursor = at + m[0].length
        }
        if (cursor < text.length) parts.push(text.slice(cursor))
        const extra = addedByPara.get(pi) ?? []
        return (
          <Fragment key={`p${pi}`}>
            <p className="narration para">{parts.length ? parts : text}</p>
            {extra.map((b) => (
              <p className="narration beat-added" key={b.id} title={b.why ?? undefined}>
                <span className="beat-tag">补写</span>
                {b.text}
              </p>
            ))}
          </Fragment>
        )
      })}
    </div>
  )
})

/** 一拍怎么显示（只给没有段落信息的老存档用）。 */
function BeatView({ beat: b, you }: { beat: Beat; you?: string | undefined }) {
  const mine = Boolean(you && b.characterId === you)
  if (b.kind === 'dialogue') {
    return (
      <div className={`say-line kind-${b.source}${mine ? ' mine' : ''}`}>
        {b.who ? <span className="say-name">{b.who}</span> : null}
        <span className="say-text">{b.text}</span>
        {b.source === 'added' ? (
          <span className="beat-tag" title={b.why ?? '这一句是补写的'}>
            补写
          </span>
        ) : null}
      </div>
    )
  }
  return (
    <p className={`narration beat-${b.kind}`} title={b.why ?? undefined}>
      {b.source === 'added' ? <span className="beat-tag">补写</span> : null}
      {b.text}
    </p>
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

/**
 * 选人页：开新档之前，先决定「你是谁、带上哪一手」。
 *
 * 为什么不是简单一个下拉框：这两个选择会真的改变这一局的读法——
 * 不同的人看同一场戏，能走的路不一样；同一场戏里，「你」这个字落在谁的台词上也不一样。
 * 所以这里把每个人「非要走不可」的那件事摊开给玩家看，让他按自己的性子挑。
 */
function AvatarPicker({
  options,
  avatarId,
  talentId,
  onAvatar,
  onTalent,
  onBegin,
  onClose,
  busy,
}: {
  options: AvatarOption[]
  avatarId: string | null
  talentId: string | null
  onAvatar: (id: string) => void
  onTalent: (id: string) => void
  onBegin: () => void
  onClose: () => void
  busy: boolean
}) {
  const picked = options.find((o) => o.avatar.id === avatarId) ?? options[0]
  return (
    <Modal
      title="这一次，你是谁"
      hint="从书里的人里挑一个来当。同一本书，换个身份，看见的与走得到的都不一样。"
      onClose={onClose}
      size="wide"
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
            先不玩
          </button>
          <button type="button" className="btn primary" onClick={onBegin} disabled={busy || !picked || !talentId}>
            {busy ? '正在翻开…' : '就这么走进这本书'}
          </button>
        </>
      }
    >
      <div className="picker">
        <div className="picker-people">
          {options.map((o) => (
            <button
              key={o.avatar.id}
              type="button"
              className={`person-row${o.avatar.id === picked?.avatar.id ? ' on' : ''}`}
              onClick={() => onAvatar(o.avatar.id)}
            >
              <Avatar name={o.name} hue={o.hue} size={32} />
              <span className="person-body">
                <span className="person-name">
                  {o.name}
                  {o.title ? <em>{o.title}</em> : null}
                </span>
                <span className="person-drive">{o.avatar.drive}</span>
              </span>
            </button>
          ))}
        </div>

        {picked ? (
          <div className="picker-detail">
            <p className="picker-situation">{picked.avatar.situation}</p>
            {/* 「处境」里常常已经把外貌写进去了（模型爱这么写），别再重复一遍 */}
            {picked.appearance && !picked.avatar.situation.includes(picked.appearance) ? (
              <p className="muted small">{picked.appearance}</p>
            ) : null}
            <div className="picker-label">
              带上哪一手
              <span className="muted small">只能带一样：能力决定你在这本书里最擅长解决哪类麻烦</span>
            </div>
            <div className="talent-list">
              {picked.talents.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`talent-row${t.id === talentId ? ' on' : ''}`}
                  onClick={() => onTalent(t.id)}
                >
                  <span className="talent-name">{t.name}</span>
                  <span className="talent-blurb">{t.blurb}</span>
                  <span className="talent-sum">{t.summary}</span>
                </button>
              ))}
            </div>
            {picked.avatar.focus?.length ? (
              <p className="muted small">在意的东西：{picked.avatar.focus.join('、')}</p>
            ) : null}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

export default function Game({ projectId, onBack, onEdit, onExtend, saveId }: Props) {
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
  /* 「接着往下读」读到的那几段。它不属于任何一回合——读不消耗回合、不掷骰、不改数值，
     所以单独存一份，并且只在本场还没读完时才有东西。choices 来自服务端：
     踩到段内选择点时给的就是那几条例外选项，不是章末的。 */
  const [more, setMore] = useState<{ passage: string[]; beats: Beat[]; npcs: NpcLine[]; remaining: number; checkpointId?: string; checkpointAnchor?: string; choices?: Choice[] } | null>(null)
  const [saves, setSaves] = useState<SaveInfo[]>([])
  const [restartOpen, setRestartOpen] = useState(false)
  /* 正在改名的存档 id 与输入框里的草稿 */
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  /* 开新档前先选「当谁、带哪项能力」 */
  const [avatars, setAvatars] = useState<AvatarOption[]>([])
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingAvatar, setPendingAvatar] = useState<string | null>(null)
  const [pendingTalent, setPendingTalent] = useState<string | null>(null)
  /* 窄屏：左右栏收成抽屉，同一时刻只开一个 */
  const [drawer, setDrawer] = useState<'left' | 'right' | null>(null)
  /** 横向翻到第几屏（0 基）。最后一屏是「做决定」的那一屏。 */
  const [pageIdx, setPageIdx] = useState(0)
  const [historyOpen, setHistoryOpen] = useState(false)
  /* 换了一回合：正文淡入一下，让「这一页是新的」有感觉 */
  const [turning, setTurning] = useState(false)
  useEffect(() => {
    setTurning(true)
    const t = setTimeout(() => setTurning(false), 260)
    return () => clearTimeout(t)
  }, [session?.turns.length, opening?.sceneId])
  const readerRef = useRef<HTMLDivElement | null>(null)

  const refreshSaves = useCallback(async () => {
    try {
      const res = await getJson<{ saves: SaveInfo[] }>(`/api/projects/${projectId}/saves`)
      setSaves(res.saves)
    } catch {
      /* 存档列表拿不到不影响玩 */
    }
  }, [projectId])

  /** 把一份存档铺到界面上：段落、台词、当前选项、结局。 */
  const applySession = useCallback((data: Blueprint, saved: SessionData) => {
    setSession(saved)
    setMore(null)
    const last = saved.turns[saved.turns.length - 1]
    const found = saved.state.endingId ? data.endings.find((e) => e.id === saved.state.endingId) : undefined
    setEnding(found ?? null)
    const scene = data.scenes.find((s) => s.id === saved.state.sceneId)
    /* 读到哪就显示到哪：游标之前是已经读过的原文，之后要按「接着往下读」才翻开。
       直接把整场铺出来会让读者一进来就把后面的内容看光。 */
    const cursor = Math.min(Math.max(0, saved.state.cursor ?? 0), scene?.passage.length ?? 0)
    const seen = (scene?.passage ?? []).slice(0, cursor || (scene?.passage.length ?? 0))
    /* 存档里还剩没读的段落：把「接着往下读」摆出来，别让读者以为这一场已经读完了。 */
    const left = Math.max(0, (scene?.passage.length ?? 0) - seen.length)
    setMore(left > 0 ? { passage: [], beats: [], npcs: [], remaining: left } : null)
    setOpening({
      title: scene?.title ?? '',
      situation: '',
      hook: '',
      sceneId: saved.state.sceneId,
      locationId: saved.state.locationId,
      actId: saved.state.actId,
      passage: seen,
      lines: scene?.lines ?? [],
      script: scene?.script ?? [],
      choices: last?.choices ?? [],
      ...(last?.checkpointId ? { checkpoint: { id: last.checkpointId } as Checkpoint } : {}),
    })
  }, [])

  const loadSave = useCallback(
    async (id: string) => {
      setError('')
      setLoading(true)
      try {
        const bp = blueprint ?? (await getJson<{ blueprint: Blueprint }>(`/api/projects/${projectId}`)).blueprint
        const res = await getJson<{ session: SessionData }>(`/api/projects/${projectId}/sessions/${id}`)
        applySession(bp, res.session)
        setPageIdx(0)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    },
    [applySession, blueprint, projectId],
  )

  const removeSave = useCallback(
    async (id: string) => {
      try {
        await del(`/api/projects/${projectId}/saves/${id}`)
      } catch {
        /* 删不掉就下次再说 */
      }
      await refreshSaves()
    },
    [projectId, refreshSaves],
  )

  /** 改名只是标签，不动任何进度。 */
  const commitRename = useCallback(
    async (id: string) => {
      try {
        await patchJson(`/api/projects/${projectId}/saves/${id}`, { title: renameText })
        if (session?.id === id) setSession((prev) => (prev ? { ...prev, title: renameText.trim() || undefined } : prev))
        setRenaming(null)
        await refreshSaves()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [projectId, refreshSaves, renameText, session?.id],
  )

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await getJson<{ project: ProjectMeta; bible: WorldBible; blueprint: Blueprint }>(`/api/projects/${projectId}`)
      setMeta(data.project)
      setBible(data.bible)
      setBlueprint(data.blueprint)
      const saved = await getJson<{ sessionId: string | null; turns: number; ended: boolean }>(`/api/projects/${projectId}/sessions`)
      const target = saveId ?? saved.sessionId
      if (target) {
        const old = await getJson<{ session: SessionData }>(`/api/projects/${projectId}/sessions/${target}`)
        applySession(data.blueprint, old.session)
      } else {
        /* 没有存档：先问「你要当谁」，而不是替玩家决定 */
        const list = await getJson<{ avatars: AvatarOption[] }>(`/api/projects/${projectId}/avatars`).catch(() => ({ avatars: [] }))
        setAvatars(list.avatars)
        if (list.avatars.length) {
          const first = list.avatars[0]
          setPendingAvatar(first?.avatar.id ?? null)
          setPendingTalent(first?.talents[0]?.id ?? null)
          setPickerOpen(true)
        } else {
          await startNew()
        }
      }
      await refreshSaves()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, saveId])

  const startNew = useCallback(
    async (pick?: { avatarId?: string; talentId?: string }) => {
      setError('')
      setEnding(null)
      setMore(null)
      try {
        const body = pick?.avatarId ? { avatarId: pick.avatarId, ...(pick.talentId ? { talentId: pick.talentId } : {}) } : {}
        const res = await postJson<{ session: SessionData; opening: Opening }>(`/api/projects/${projectId}/sessions`, body)
        setSession(res.session)
        setOpening(res.opening)
        setPageIdx(0)
        await refreshSaves()
        return res.session.id
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return null
      }
    },
    [projectId, refreshSaves],
  )

  const restart = useCallback(async () => {
    setRestartOpen(false)
    setSession(null)
    setOpening(null)
    setEnding(null)
    if (avatars.length) {
      setPendingTalent(null)
      setPickerOpen(true)
    } else {
      await startNew()
    }
  }, [avatars.length, startNew])

  /** 选人页点「就这么走进这本书」：带着主角与能力开一局。 */
  const beginAs = useCallback(async () => {
    if (!pendingAvatar || !pendingTalent) return
    setPickerOpen(false)
    await startNew({ avatarId: pendingAvatar, talentId: pendingTalent })
  }, [pendingAvatar, pendingTalent, startNew])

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
      /* 选了新方向：上一段「接着往下读」的内容就过去了，新一页从新一场读起 */
      setMore(null)
      try {
        const res = await postJson<TurnResponse>(`/api/projects/${projectId}/sessions/${session.id}/turn`, { choiceId: id })
        setSession((prev) =>
          prev ? { ...prev, state: res.state, turns: [...prev.turns, res.record] } : prev,
        )
        if (res.ending) {
          setEnding(res.ending)
          setSession((prev) => (prev ? { ...prev, state: { ...prev.state, endingId: res.ending!.id } } : prev))
        }
        await refreshSaves()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
        setPendingPick('')
      }
    },
    [projectId, refreshSaves, session],
  )

  /**
   * 接着往下读：把阅读游标往前推，读到下一个段内选择点为止。
   *
   * 这一步不消耗回合、不掷骰、不改数值——它只让长章节不必一口气读完才能做选择。
   * 读完这一口之后，如果踩到了段内选择点，选项就会换成它自己的那几条。
   */
  const readMore = useCallback(async () => {
    if (!session) return
    setBusy(true)
    setError('')
    setPendingPick('接着往下读')
    try {
      const res = await postJson<ReadResponse>(`/api/projects/${projectId}/sessions/${session.id}/read`, {})
      setSession((prev) => (prev ? { ...prev, state: res.state } : prev))
      /* 读完终幕的那一口就是结局：不接住的话，玩家会停在空屏上，选项全是原地打转。 */
      if (res.ending) setEnding(res.ending)
      setMore((prev) => ({
        passage: [...(prev?.passage ?? []), ...res.passage],
        beats: [...(prev?.beats ?? []), ...res.beats],
        npcs: [...(prev?.npcs ?? []), ...res.npcs],
        remaining: res.remaining,
        ...(res.checkpoint ? { checkpointId: res.checkpoint.id, checkpointAnchor: res.checkpoint.anchor } : {}),
        /* 踩到段内选择点时，这里给的就是那几条；否则是这一场读完后的章末选项 */
        choices: res.choices ?? [],
      }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
      setPendingPick('')
    }
  }, [projectId, session])

  const latest = session?.turns[session.turns.length - 1]
  /* 选项跟着「读到哪里」走：刚读完一口、踩在段内选择点上时，给的是那几点位的选项；
     否则就是这一回合结束后（或开场）该选的那几条。 */
  const choices = ending ? [] : more?.choices?.length ? more.choices : latest?.choices ?? opening?.choices ?? []
  const sceneId = session?.state.sceneId ?? opening?.sceneId ?? ''
  const scene = blueprint?.scenes.find((s) => s.id === sceneId) ?? null
  /** 这一场还没读完：读完这一屏还能「接着往下读」，选项要等读到章末（或段内选择点）才给。 */
  /* 开场若停在段内选择点上，说明这一场还有段落没读——先把「接着往下读」摆出来。 */
  const openingLeft = !latest && (opening?.remaining ?? 0) > 0
  const liveMore = more ?? (openingLeft ? { passage: [], beats: [], npcs: [], remaining: opening?.remaining ?? 0 } : null)
  /* 踩到段内选择点时「还有段落没读」也照样先停下来选——选择点是分岔，不是翻页。 */
  const moreLeft = Boolean(liveMore && liveMore.remaining > 0 && !more?.checkpointId)
  const atCheckpoint = Boolean(more?.checkpointId ?? opening?.checkpoint?.id)
  /** 停在正文的哪一句上：锚点逐字取自原文，直接摆给玩家看。 */
  const checkpointAnchor = more?.checkpointAnchor ?? opening?.checkpoint?.anchor ?? ''
  /* 这一页相对原文改了什么。没有变体命中时永远是空数组——
     空数组的意思是：屏幕上每一个字都是原文，一个字都没动过。 */
  const shownVariants = latest?.variantEdits ?? []
  const act = blueprint?.acts.find((a) => a.id === (session?.state.actId ?? opening?.actId))
  const state: GameState | null = session?.state ?? null
  /* 「我是谁」以存档为准：主角铸形给的人优先，老存档退回人物表里标了 player 的那个。
     不能只看人物表——同一本书里可以扮演不同的人。 */
  const myAvatar = state?.avatarId ? (blueprint?.avatars ?? []).find((a) => a.id === state.avatarId) : undefined
  const myTalent = myAvatar?.talents.find((t) => t.id === state?.talentId)
  const player =
    (myAvatar ? bible?.characters.find((c) => c.id === myAvatar.characterId) : undefined) ??
    bible?.characters.find((c) => c.role === 'player') ??
    bible?.characters[0] ??
    null
  /** 分镜里哪一句台词该写「你」 */
  const youId = player?.id

  /* 属性与时钟以蓝图为准：不同书的世界观不一样，硬编码一套只会显示成 11/10 这种怪数。 */
  const statDefs =
    blueprint && blueprint.systems.stats.length
      ? blueprint.systems.stats.map((s) => ({ key: s.key, label: s.label, max: s.max }))
      : DEFAULT_STATS.map((s) => ({ key: s.key, label: s.label, max: s.max }))
  const clockDefs =
    blueprint && blueprint.systems.clocks.length
      ? blueprint.systems.clocks.map((c) => ({ key: c.key, label: c.label, max: c.max }))
      : DEFAULT_CLOCKS.map((c) => ({ key: c.key, label: CLOCK_LABEL[c.key] ?? c.label, max: c.max }))

  /* 一场原文切成几屏：横向滑动读，最后一屏才是选项。
     切页不是按字数估的——先把整场分镜渲染到一个隐藏的量尺里，量出每一句实际占多高，
     再按阅读区的真实高度往下装。这样短句子、长台词、空行都不会把一屏弄成半屏空。 */
  const liveBeats = useMemo<Beat[]>(() => {
    const tail = more?.beats ?? []
    if (latest) return tail.length ? [...beatsOf(latest), ...tail] : beatsOf(latest)
    const script = opening?.script
    if (script?.length) return tail.length ? [...script, ...tail] : script
    return beatsOf({ passage: [...(opening?.passage ?? []), ...(more?.passage ?? [])] })
  }, [latest, opening, more])

  /* 正文原件：分镜只负责标注，真正打印出来的必须是这串原文 */
  const livePassage = useMemo<string[]>(
    () => [...(latest?.passage ?? opening?.passage ?? []), ...(more?.passage ?? [])],
    [latest, opening, more],
  )
  /* 分栏翻页：整场正文放进一个 CSS 多栏容器，栏宽正好等于阅读区宽度、栏高等于一屏高度，
     浏览器自己把文字排进去，一栏就是一屏。这样不靠字数和行高估算，
     短句、长台词、空白都会自动填满，不会出现「一屏只飘着半截」的事。 */
  const flowRef = useRef<HTMLDivElement | null>(null)
  const measureRef = useRef<HTMLDivElement | null>(null)
  const [layout, setLayout] = useState<{ beats: Beat[]; pages: number; padX: number; pageW: number } | null>(null)
  const [pageCount, setPageCount] = useState(1)
  useLayoutEffect(() => {
    const reader = readerRef.current
    const meas = measureRef.current
    if (!reader || !meas) return
    const recalc = () => {
      const w = reader.clientWidth
      const h = reader.clientHeight
      if (!w || !h) return
      const padX = Math.max(22, Math.round((w - 820) / 2))
      const col = meas.firstElementChild as HTMLElement | null
      const contentH = col ? col.offsetHeight : 0
      if (!contentH) return
      const innerH = Math.max(200, h - 64)
      const pages = Math.max(1, Math.ceil(contentH / innerH))
      setLayout((prev) =>
        prev && prev.beats === liveBeats && prev.pages === pages && prev.padX === padX && prev.pageW === w
          ? prev
          : { beats: liveBeats, pages, padX, pageW: w },
      )
    }
    recalc()
    const ro = new ResizeObserver(recalc)
    ro.observe(reader)
    ro.observe(meas)
    return () => ro.disconnect()
  }, [liveBeats, loading])

  /* 栏数定了之后再核对一遍实际列数：内容比估算短时最后几栏是空的，不该算成屏。 */
  const pages = layout?.pages ?? 1
  const padX = layout?.padX ?? 58
  const pageW = layout?.pageW ?? 0
  useEffect(() => {
    const reader = readerRef.current
    const flow = flowRef.current
    if (!reader || !flow) return
    const sync = () => {
      const w = reader.clientWidth
      if (!w) return
      const cols = Math.max(1, Math.round(flow.scrollWidth / w))
      setPageCount((prev) => (prev === cols ? prev : cols))
      setLayout((prev) => (prev && cols < prev.pages ? { ...prev, pages: cols } : prev))
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(reader)
    ro.observe(flow)
    return () => ro.disconnect()
  }, [pages, liveBeats, loading])

  const onChoicePage = pageIdx >= pageCount - 1
  const curLines = useMemo<NpcLine[]>(
    () => [...(latest ? latest.npcs : opening?.lines ?? []), ...(more?.npcs ?? [])],
    [latest, opening, more],
  )

  /** 翻到第 idx 屏：滚到那一页，并且把「现在读到哪」记下来。
   *
   *  不用原生 `behavior:'smooth'`——它的时长由浏览器决定（Chrome 大约 400ms，还会被
   *  连续调用打断成一段段短动画，看起来一顿一顿的）。这里自己用 rAF 走一段固定 260ms
   *  的 easeOutCubic：时长可预期、连点也顺，而且下一屏翻到哪儿完全可控。 */
  const animRef = useRef<{ raf: number } | null>(null)
  /** 攒着还没凑够一屏的滚动零头（只给触控板用） */
  const wheelAccRef = useRef(0)
  /** 当前这一次连续滑动：at = 最后一次事件时间，done = 这个手势已经翻过一屏了 */
  const gestureRef = useRef({ at: 0, done: false })
  /** 权威的当前页——动画途中 scrollLeft 还在半路上，不能拿它当基准 */
  const pageIdxRef = useRef(0)

  const animateTo = useCallback((left: number, done?: () => void) => {
    const el = readerRef.current
    if (!el) return
    if (animRef.current) cancelAnimationFrame(animRef.current.raf)
    const from = el.scrollLeft
    const delta = left - from
    if (Math.abs(delta) < 1) {
      done?.()
      return
    }
    const dur = 260
    const t0 = performance.now()
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / dur)
      const eased = 1 - Math.pow(1 - p, 3)
      el.scrollLeft = from + delta * eased
      if (p < 1) {
        animRef.current = { raf: requestAnimationFrame(step) }
      } else {
        animRef.current = null
        done?.()
      }
    }
    animRef.current = { raf: requestAnimationFrame(step) }
  }, [])

  const goPage = useCallback(
    (next: number) => {
      const el = readerRef.current
      const idx = Math.max(0, Math.min(pageCount - 1, next))
      pageIdxRef.current = idx
      setPageIdx(idx)
      if (!el || !el.clientWidth) return
      animateTo(idx * el.clientWidth)
    },
    [animateTo, pageCount],
  )

  /* 手指/触控板滑到哪儿，页码就跟到哪儿。
     两个节流：
     1. rAF —— scroll 一秒能来上百次；
     2. 翻页动画期间完全不写状态 —— goPage 已经把目标页写好了，动画途中 scrollLeft
        会经过中间几屏，如果照实往回写，pageIdx 就会 0→1→0 地抖，每抖一次整块界面重渲染
        一次，正好把动画本身挤掉帧。

     另外，触控板横滑与手指拖动走的是浏览器原生滚动，落点同样是「随便哪儿」。
     拦不到那些手势（passive/惯性滚动），所以换个思路：等它停下来，再对齐到最近的页。 */
  const scrollTick = useRef(0)
  const settleTimer = useRef(0)
  const onReaderScroll = useCallback(() => {
    if (animRef.current) return
    if (scrollTick.current) return
    scrollTick.current = requestAnimationFrame(() => {
      scrollTick.current = 0
      const el = readerRef.current
      if (!el || !el.clientWidth) return
      const idx = Math.round(el.scrollLeft / el.clientWidth)
      pageIdxRef.current = idx
      setPageIdx((prev) => (prev === idx ? prev : idx))

      /* 停手 140ms 后对齐：偏得少于 4px 就认为已经齐了，不做无谓的动画。 */
      window.clearTimeout(settleTimer.current)
      settleTimer.current = window.setTimeout(() => {
        const node = readerRef.current
        if (!node || animRef.current) return
        const w = node.clientWidth
        if (!w) return
        const nearest = Math.round(node.scrollLeft / w) * w
        if (Math.abs(node.scrollLeft - nearest) < 4) return
        animateTo(nearest)
      }, 140)
    })
  }, [animateTo])

  useEffect(
    () => () => {
      window.clearTimeout(settleTimer.current)
      if (scrollTick.current) cancelAnimationFrame(scrollTick.current)
    },
    [],
  )

  /* 换了一回合就回到第一屏——新的一屏从这一场的开头读起。
     「接着往下读」不算新回合，但新读到的段落追加在后面，同样该从新内容的第一屏接着读，
     否则读者会被弹回一屏早就读过的页面。more 变长时回到「刚追加的第一屏」。 */
  useEffect(() => {
    if (animRef.current) {
      cancelAnimationFrame(animRef.current.raf)
      animRef.current = null
    }
    setPageIdx(0)
    pageIdxRef.current = 0
    readerRef.current?.scrollTo({ left: 0 })
  }, [session?.turns.length, opening?.sceneId, projectId])

  /* 鼠标滚轮是翻页器。规矩只有一条：**一次滑动只翻一屏**。
     鼠标拨一格会发来 1–3 个 wheel 事件，触控板一次滑动能发来几十个——
     如果按累计量算「欠了几屏」，一次滑动就会被折算成两三屏，翻起来像打滑。
     所以按「手势」而不是按「距离」记账：
       · 两个事件间隔 < 200ms 就算同一次滑动；
       · 同一次滑动里，攒够一屏就翻，翻完这个手势就作废，剩下的事件一概不理；
       · 停手超过 200ms，下一次事件才算新手势，可以再翻一屏。
     动画途中来的事件同样作废——那属于同一次手势的余波，不是新的意图。 */
  useEffect(() => {
    const el = readerRef.current
    if (!el) return
    const STEP = 60
    const GESTURE_GAP = 200

    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
      if (el.scrollWidth <= el.clientWidth + 4) return
      e.preventDefault()

      const now = performance.now()
      const g = gestureRef.current
      if (now - g.at > GESTURE_GAP) {
        g.done = false
        wheelAccRef.current = 0
      }
      g.at = now

      /* 这次手势已经翻过了：只把钱记着，不再翻。（记着是为了让「一屏半」的
         长划在松手后不会因为零头没清而卡住——下一次手势开头会清零。） */
      if (g.done) return

      /* 触控板一格 deltaY 常常只有 2–10，靠累计零头凑够 STEP；
         鼠标一格 100–120，第一个事件就过线。两边都只翻一屏。 */
      wheelAccRef.current += e.deltaY
      if (Math.abs(wheelAccRef.current) < STEP) return

      const dir = wheelAccRef.current > 0 ? 1 : -1
      wheelAccRef.current = 0
      const base = Math.round(el.scrollLeft / el.clientWidth)
      const from = animRef.current ? pageIdxRef.current : base
      const target = Math.max(0, Math.min(pageCount - 1, from + dir))
      if (target === from) return
      g.done = true
      goPage(target)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [goPage, loading, pageCount])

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

      <div className={`table${drawer ? ' drawer-open' : ''}`}>
        {drawer ? <button type="button" className="drawer-scrim" aria-label="关上抽屉" onClick={() => setDrawer(null)} /> : null}
        {/* ── 左栏：此刻的处境 ── */}
        <aside className={`table-col left${drawer === 'left' ? ' drawer' : ''}`}>
          <button type="button" className="drawer-close" aria-label="关上这一栏" onClick={() => setDrawer(null)}>
            ×
          </button>
          <div className="side-scroll">
            <section className="card scene-card">
              <div className="eyebrow">{act ? act.title : `第 ${session?.state.turn ?? 0} 回合`}</div>
              <h3>{opening?.title || scene?.title || '序'}</h3>
              <div className="muted small scene-summary" title={scene?.summary}>
                {scene?.summary}
              </div>
              {scene?.objective ? (
                <div className="scene-goal">
                  <span className="goal-label">这一场</span>
                  {scene.objective}
                </div>
              ) : null}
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
                    <div className="muted small">
                      {state?.avatarId ? '你扮演的人' : ROLE_LABELS[player.role] ?? player.role}
                    </div>
                  </div>
                </div>
                {/* 你带的这一手：它决定了你在哪类麻烦面前更稳，也解锁了别人看不见的选项 */}
                {myTalent ? (
                  <div className="talent-badge" title={myTalent.desc}>
                    <span className="talent-badge-name">{myTalent.name}</span>
                    <span className="talent-badge-blurb">{myTalent.blurb}</span>
                  </div>
                ) : null}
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
          {/* 读到哪、读的是什么：翻到第三屏也不至于忘了自己在哪一章 */}
          <div className="reader-top">
            <div className="rt-left">
              <span className="rt-turn">{latest ? `第 ${latest.turn} 回合` : '序'}</span>
              <span className="rt-scene">{scene?.title ?? ''}</span>
              {scene?.sourceRef ? <span className="rt-src">{sourceLine(scene)}</span> : null}
            </div>
            <div className="rt-right">
              <span className="rt-page">
                {pageIdx + 1} <em>/</em> {pageCount}
              </span>
              <button type="button" className="rt-btn drawer-btn left" onClick={() => setDrawer('left')}>
                处境
              </button>
              {session?.turns.length ? (
                <button type="button" className="rt-btn" onClick={() => setHistoryOpen(true)}>
                  回看
                </button>
              ) : null}
              <button type="button" className="rt-btn drawer-btn right" onClick={() => setDrawer('right')}>
                存档
              </button>
            </div>
            <span className="rt-meter" aria-hidden>
              <i style={{ width: `${Math.round(((pageIdx + 1) / pageCount) * 100)}%` }} />
            </span>
          </div>

          <div className={`reader-wrap${pageIdx <= 0 ? ' at-start' : ''}${pageIdx >= pageCount - 1 ? ' at-end' : ''}${turning ? ' turn-in' : ''}`}>
            <button
              type="button"
              className="edge left"
              onClick={() => goPage(pageIdx - 1)}
              disabled={pageIdx === 0}
              aria-label="上一屏"
            >
              ‹
            </button>
            <div className="reader" ref={readerRef} onScroll={onReaderScroll}>
              {/* 一整场分镜交给浏览器分栏：一栏一屏，栏高正好是一屏高度。 */}
              <div
                className="reader-flow"
                ref={flowRef}
                style={{
                  width: pageW ? (pages + 1) * pageW : '100%',
                  columnCount: pages + 1,
                  ['--pad-x' as string]: `${padX}px`,
                }}
              >
                <div className="flow-col">
                  {latest?.choiceText ? (
                    <div className="turn-head">
                      <span className="turn-pick">你选了「{latest.choiceText}」</span>
                    </div>
                  ) : (
                    <div className="turn-head">
                      <span className="turn-scene">{scene?.title ?? ''}</span>
                    </div>
                  )}
                  {!latest && opening?.hook ? (
                    <p className="muted small hook-line">
                      <span className="hook-label">引子</span>
                      {opening.hook}
                    </p>
                  ) : null}
                  <Script beats={liveBeats} passage={livePassage} you={youId} />
                  <NpcLines lines={curLines} paras={livePassage} />
                </div>

                <div className="flow-col choice-col">
                  {latest?.check || latest ? (
                    <div className="result-card">
                      {latest?.check ? <CheckBlock check={latest.check} /> : null}
                      {latest ? <DeltaLine record={latest} /> : null}
                    </div>
                  ) : null}
                  {ending ? (
                    <EndingCard ending={ending} />
                  ) : moreLeft ? (
                    /* 这一场还没读完：长章节不必一口气读完才做选择。
                       读只推进游标，不消耗回合、不掷骰、不改数值。 */
                    <div className="choice-sheet read-sheet">
                      <div className="composer-head">
                        <span className="sheet-title">{busy ? pendingPick : '这一页读到这里'}</span>
                        <span className="muted small">{busy ? '正在翻页…' : `本场还剩 ${liveMore?.remaining ?? 0} 段`}</span>
                      </div>
                      {busy ? (
                        <span className="row-inline">
                          <Spinner /> <span className="muted">往下翻…</span>
                        </span>
                      ) : (
                        <button type="button" className="btn primary read-next" onClick={() => void readMore()}>
                          接着往下读 →
                        </button>
                      )}
                      <p className="muted small choice-foot">读到这一场该作决定的地方，才会给你选项。</p>
                    </div>
                  ) : (
                    <div className="choice-sheet">
                      {scene?.objective ? (
                        <div className="choice-ctx">
                          <span className="ctx-scene">{scene.title}</span>
                          <span className="ctx-goal">{scene.objective}</span>
                        </div>
                      ) : null}
                      <div className="composer-head">
                        <span className="sheet-title">
                          {busy ? pendingPick : atCheckpoint ? '原文读到这一句，路分开了' : '这一场读完了'}
                        </span>
                        <span className="muted small">
                          {busy ? '正在写下一页…' : `选一个方向（数字键 1-${Math.min(9, choices.length)}）`}
                        </span>
                      </div>
                      {/* 停在哪儿要说清楚：锚点就是正文里让你停下来的那一句，
                          逐字来自小说原文，编译期已经核对过它真的在这一场里。 */}
                      {atCheckpoint && checkpointAnchor ? (
                        <p className="cp-anchor-line">
                          <span className="cp-label">停在这一句</span>
                          {checkpointAnchor}
                        </p>
                      ) : null}
                      {busy ? (
                        <span className="row-inline">
                          <Spinner /> <span className="muted">翻到下一页…</span>
                        </span>
                      ) : (
                        <ChoiceList choices={choices} busy={busy} onPick={play} />
                      )}
                      <p className="muted small choice-foot">下一页就是新一段原文。</p>
                    </div>
                  )}
                </div>
              </div>

              {/* 量尺：同样宽度、同样字号的一份正文副本，只为了量出这一段有多高。 */}
              <div className="measure-flow" aria-hidden ref={measureRef}>
                <div className="flow-col measure-col" style={{ ['--pad-x' as string]: `${padX}px` }}>
                  <Script beats={liveBeats} passage={livePassage} you={youId} />
                  <NpcLines lines={curLines} paras={latest?.passage ?? opening?.passage ?? []} />
                </div>
              </div>
            </div>
            <button
              type="button"
              className="edge right"
              onClick={() => goPage(pageIdx + 1)}
              disabled={pageIdx >= pageCount - 1}
              aria-label="下一屏"
            >
              ›
            </button>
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
              {pageCount <= 14
                ? Array.from({ length: pageCount }, (_, i) => (
                    <button
                      key={`dot-${i}`}
                      type="button"
                      className={`dot${i === pageIdx ? ' on' : ''}`}
                      onClick={() => goPage(i)}
                      aria-label={`第 ${i + 1} 屏`}
                    />
                  ))
                : null}
            </div>
            <span className="muted small pager-hint">
              <kbd>←</kbd>
              <kbd>→</kbd> 翻屏 · <kbd>1</kbd>–<kbd>9</kbd> 选项 · 也可以直接左右滑
            </span>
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

        {pickerOpen && avatars.length ? (
          <AvatarPicker
            options={avatars}
            avatarId={pendingAvatar}
            talentId={pendingTalent}
            onAvatar={(id) => {
              setPendingAvatar(id)
              /* 换人就得重选能力：每个人的能力不是同一套，默认先给第一个，
                 免得玩家点了「换人」之后「走进这本书」还是灰的 */
              const next = avatars.find((o) => o.avatar.id === id)
              setPendingTalent(next?.talents[0]?.id ?? null)
            }}
            onTalent={setPendingTalent}
            onBegin={() => void beginAs()}
            onClose={() => setPickerOpen(false)}
            busy={busy}
          />
        ) : null}

        {restartOpen ? (
          <Modal
            title="重新开始？"
            hint="现在这一份会留在存档里，随时能读回来。"
            onClose={() => setRestartOpen(false)}
            footer={
              <>
                <button type="button" className="btn ghost" onClick={() => setRestartOpen(false)}>
                  再想想
                </button>
                <button type="button" className="btn primary" onClick={() => void restart()}>
                  重新开始
                </button>
              </>
            }
          >
            <div className="muted" style={{ lineHeight: 1.9 }}>
              当前走到第 <b>{session?.turns.length ?? 0}</b> 回合 · {scene?.title ?? '开局'}
              <br />
              新开的一局会从第一场的原文重新读起，之前的存档不会丢。
            </div>
          </Modal>
        ) : null}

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
                  <Script beats={beatsOf(t)} passage={t.passage} you={youId} />
                  <NpcLines lines={t.npcs} paras={t.passage} />
                  {t.check ? <CheckBlock check={t.check} /> : null}
                  <DeltaLine record={t} />
                </div>
              ))}
            </div>
          </Modal>
        ) : null}

        {/* ── 右栏：这本书 ── */}
        <aside className={`table-col right${drawer === 'right' ? ' drawer' : ''}`}>
          <button type="button" className="drawer-close" aria-label="关上这一栏" onClick={() => setDrawer(null)}>
            ×
          </button>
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
              {/* 你这一版与原文的差别，逐条摊开：改了哪几句、为什么改、什么时候才看得到 */}
              {shownVariants.length ? (
                <div className="variant-note">
                  <div className="variant-head">
                    这一页你读到的是另一个版本
                    <span className="muted small">共 {shownVariants.length} 处，逐条与原文对得上</span>
                  </div>
                  {shownVariants.map((v, i) => (
                    <div className="variant-row" key={`${v.from}-${i}`}>
                      <div className="variant-from">{v.from}</div>
                      <div className="variant-to">{v.to}</div>
                    </div>
                  ))}
                </div>
              ) : null}
            </section>

            {bible ? (
              <section className="card">
                <div className="card-head">
                  <h4>世界</h4>
                </div>
                <div className="side-title">{bible.world.name}</div>
                <p className="muted small world-synopsis" title={bible.world.synopsis}>
                  {bible.world.synopsis}
                </p>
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
                  {bible.characters.map((c) => {
                    const here = c.role === 'player' || Boolean(scene?.participants?.includes(c.id))
                    return (
                      <li className={`actor${here ? ' here' : ''}`} key={c.id}>
                        <Avatar name={c.name} hue={c.hue} size={20} />
                        <div>
                          <div className="actor-name">{c.name}</div>
                          <div className="muted small">
                            {ROLE_LABELS[c.role] ?? c.role}
                            {here && c.role !== 'player' ? <span className="here-tag">在场</span> : null}
                          </div>
                        </div>
                      </li>
                    )
                  })}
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
              {blueprint && blueprint.scenes.length ? (
                <div className="progress-block">
                  <div className="row">
                    <span className="muted small">走过的场景</span>
                    <span className="muted small">
                      {Math.min(state?.visitedScenes.length ?? 0, blueprint.scenes.length)} / {blueprint.scenes.length}
                    </span>
                  </div>
                  <div className="bar gold">
                    <i
                      style={{
                        width: `${Math.round(
                          (Math.min(state?.visitedScenes.length ?? 0, blueprint.scenes.length) /
                            Math.max(1, blueprint.scenes.length)) *
                            100,
                        )}%`,
                      }}
                    />
                  </div>
                </div>
              ) : null}
              <div className="row2" style={{ marginTop: 10 }}>
                <button type="button" className="btn ghost small" onClick={() => setRestartOpen(true)}>
                  重新开始
                </button>
                <button type="button" className="btn ghost small" onClick={onBack}>
                  回到书架
                </button>
              </div>
              {meta?.coverage && meta.coverage.to < meta.coverage.total ? (
                <div className="extend-note" style={{ marginTop: 10 }}>
                  <div className="muted small">
                    这本书编到第 {meta.coverage.to} 章（全书 {meta.coverage.total} 章），后面还有{' '}
                    {meta.coverage.total - meta.coverage.to} 章没有编。
                  </div>
                  {onExtend ? (
                    <button type="button" className="btn small" style={{ marginTop: 6 }} onClick={onExtend}>
                      续编后续章节
                    </button>
                  ) : null}
                </div>
              ) : null}
              {onEdit ? (
                <button type="button" className="btn ghost small" style={{ width: '100%', marginTop: 8 }} onClick={onEdit}>
                  编辑这一本的选项
                </button>
              ) : null}

              <div className="autosave" style={{ marginTop: 12 }}>
                <i />
                {busy ? '这一回合走完会自动保存' : '每走完一回合，进度已自动保存'}
              </div>

              <div className="editor-section-head" style={{ marginTop: 14 }}>
                <span>存档</span>
                <span className="muted small">{saves.length}</span>
              </div>
              <div className="save-list">
                {saves.length ? (
                  saves.map((s) => (
                    <div className="save-row" key={s.id}>
                      <div className="save-meta">
                        {renaming === s.id ? (
                          <>
                            <input
                              className="input"
                              autoFocus
                              maxLength={40}
                              value={renameText}
                              placeholder="给这一局起个名字，比如「走岔路那次」"
                              onChange={(e) => setRenameText(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void commitRename(s.id)
                                if (e.key === 'Escape') setRenaming(null)
                              }}
                            />
                            <div className="save-sub">
                              <button type="button" className="btn primary small" onClick={() => void commitRename(s.id)}>
                                保存名字
                              </button>
                              <button type="button" className="btn ghost small" onClick={() => setRenaming(null)}>
                                取消
                              </button>
                              <span className="faint">留空就按场景自动取名</span>
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="save-when">
                              {s.title || (s.ended ? `已结束 · ${s.endingTitle ?? s.sceneTitle}` : s.sceneTitle || '开局')}
                              {s.id === session?.id ? <span className="tag">当前</span> : null}
                              <button
                                type="button"
                                className="save-rename"
                                title="给这一局改名"
                                onClick={() => {
                                  setRenaming(s.id)
                                  setRenameText(s.title ?? '')
                                }}
                              >
                                改名
                              </button>
                            </div>
                            <div className="save-sub">
                              {s.title ? `${s.ended ? `已结束 · ${s.endingTitle ?? s.sceneTitle}` : s.sceneTitle || '开局'} · ` : ''}
                              {whenText(s.updatedAt)} · {s.turns} 回合{s.chapter ? ` · ${s.chapter}` : ''}
                            </div>
                          </>
                        )}
                      </div>
                      {s.id === session?.id ? null : (
                        <button type="button" className="btn ghost small" onClick={() => void loadSave(s.id)}>
                          读档
                        </button>
                      )}
                      {saves.length > 1 ? (
                        <button
                          type="button"
                          className="btn ghost small"
                          title="删掉这个存档"
                          onClick={() => void removeSave(s.id)}
                        >
                          ×
                        </button>
                      ) : null}
                    </div>
                  ))
                ) : (
                  <div className="muted small">还没有存档。走一回合就会自动存下。</div>
                )}
              </div>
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
