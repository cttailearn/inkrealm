/**
 * 编译流水线：小说 → 世界圣经 + 可玩蓝图
 *
 * 八个阶段，前六个各由一个专职智能体负责，倒数第二个是交叉校验，
 * 最后一步是纯代码装订。每步都会推 CompileEvent，前端据此渲染实时进度。
 *
 * 所有智能体共用同一套「用户消息 = JSON 任务包」的约定：本地引擎直接读这份 JSON，
 * 真实模型读系统提示词里的契约。因此换 provider 不影响管线。
 */

import type {
  AgentKey,
  Blueprint,
  Character,
  CompileEvent,
  CompileLogEntry,
  CompileState,
  CompileStep,
  GameLocation,
  ProjectMeta,
  Settings,
  WorldBible,
  WorldCore,
} from '../../../shared/types.ts'
import { AGENT_NAMES, STEP_LABELS } from '../../../shared/types.ts'
import { makeBackend } from '../llm/backend.ts'
import type { Backend } from '../llm/backend.ts'
import { analyzeNovel, type Analysis } from '../llm/local/analyze.ts'
import { askJson, pMap } from '../agents/role.ts'
import { roleSystem } from '../agents/prompts.ts'
import { splitNovel, openingExcerpt, type Chapter } from './chapters.ts'
import { attachPassages } from './passage.ts'
import { adaptPassages } from './adapt.ts'
import { addOmissions, attachScripts } from './beats.ts'
import {
  coerceCast,
  coerceIssues,
  coerceLevel,
  coerceMap,
  coerceMeta,
  coerceWorld,
  type Issue,
  type MetaOut,
  type WorldOut,
} from './coerce.ts'
import { readMeta, writeBlueprint, writeBible, writeMeta, writeNovel } from '../store/projects.ts'
import { nowIso, paragraphs, truncate } from '../util/misc.ts'

const STEPS: { id: string; agent: AgentKey; desc: string }[] = [
  { id: 'ingest', agent: 'splitter', desc: '读入原文，统计规模' },
  { id: 'chapters', agent: 'splitter', desc: '按章节/篇幅切分' },
  { id: 'tone', agent: 'compiler', desc: '判定类型、基调与主题' },
  { id: 'world', agent: 'worldsmith', desc: '规则、势力、冲突、器物' },
  { id: 'cast', agent: 'castforge', desc: '角色、秘密、关系、弧光' },
  { id: 'plot', agent: 'cartographer', desc: '可通行地图与危险度' },
  { id: 'level', agent: 'levelwright', desc: '三幕、场景、选项、结局' },
  { id: 'passage', agent: 'levelwright', desc: '把原文段落原样装进每一场' },
  { id: 'adapt', agent: 'adapter', desc: '按你的要求就地改原文' },
  { id: 'script', agent: 'scriptor', desc: '把原文拆成旁白与台词' },
  { id: 'validate', agent: 'arbiter', desc: '查找死路与断裂' },
  { id: 'assemble', agent: 'compiler', desc: '装订成册并落盘' },
]

type LevelOut = NonNullable<ReturnType<typeof coerceLevel>>

/**
 * 把分批编译出来的若干卷拼成一本完整蓝图。
 *
 * 关键约束：每一卷内部按章号排好序，「原典」这条路必须一场接一场地串下去，
 * 卷与卷之间也要接上——否则读者会在某一场卡住，书就读不完了。
 */
function mergeBatches(parts: LevelOut[]): LevelOut {
  const scenes = parts.flatMap((p) => p.scenes)
  const acts = parts.flatMap((p) => p.acts)
  const endings: LevelOut['endings'] = []
  for (const part of parts) {
    for (const e of part.endings) {
      if (endings.length >= 6) break
      if (endings.some((x) => x.title === e.title)) continue
      endings.push({ ...e, id: endings.some((x) => x.id === e.id) ? `${e.id}_${endings.length}` : e.id })
    }
  }
  if (endings.length < 2) {
    endings.push({ id: 'ending_good', title: '读到最后一页', kind: 'good', condition: '走到终章', epilogue: '你在最后一页停下。' })
    endings.push({ id: 'ending_bad', title: '中途合上书', kind: 'bad', condition: '元气耗尽', epilogue: '书还摊开在那一页。' })
  }

  /* 每一卷按章号排出阅读顺序 */
  const byAct = new Map<string, typeof scenes>()
  for (const scene of scenes) {
    const list = byAct.get(scene.actId) ?? []
    list.push(scene)
    byAct.set(scene.actId, list)
  }
  const readingOrder: typeof scenes = []
  for (const act of acts) {
    const list = byAct.get(act.id) ?? []
    list.sort((a, b) => (a.sourceRef?.chapter ?? 0) - (b.sourceRef?.chapter ?? 0))
    readingOrder.push(...list)
    act.sceneIds = list.map((s) => s.id)
    act.chapterRange = [list[0]?.sourceRef?.chapter ?? 1, list[list.length - 1]?.sourceRef?.chapter ?? 1]
  }

  /* 原典链路：i → i+1，跨卷也要接上；最后一场留在终章，由结局判定收尾 */
  for (let i = 0; i < readingOrder.length - 1; i++) {
    const cur = readingOrder[i]!
    const next = readingOrder[i + 1]!
    const canon = cur.branches.find((b) => b.kind === 'canon')
    if (canon && canon.to === next.id) continue
    const label = next.title ? `继续读下去：${next.title}` : '继续读下去'
    if (canon) {
      canon.to = next.id
      canon.text = label
      canon.covers = []
    } else {
      cur.branches.unshift({
        id: `br_${cur.id}_canon`,
        text: label,
        intent: '顺着原典往下读',
        kind: 'canon',
        to: next.id,
        covers: [],
      })
    }
  }
  for (const scene of scenes) {
    scene.branches = scene.branches.filter((b) => b.to !== scene.id || b.kind !== 'canon')
    if (!scene.branches.length) {
      scene.branches.push({
        id: `br_${scene.id}_wait`,
        text: '在这里停一会儿',
        intent: '停留',
        kind: 'canon',
        to: scene.id,
        covers: [],
      })
    }
  }

  const first = parts[0]!
  return {
    acts,
    scenes,
    endings: endings.slice(0, 6),
    systems: first.systems,
    opening: first.opening,
    victory: parts.map((p) => p.victory).find((v) => v && v.length > 4) ?? '走到终章并作出选择。',
    defeat: parts.map((p) => p.defeat).find((v) => v && v.length > 4) ?? '元气耗尽，或危机累积到极限。',
  }
}

export interface CompileOptions {
  meta: ProjectMeta
  text: string
  settings: Settings
  emit: (event: CompileEvent) => void
  signal?: AbortSignal
  /** 演示模式：跳过真实网络调用的等待动画（本地引擎本来就是即时的） */
  onProgress?: (progress: number, label: string) => void
}

/* ────────────────────── 分镜师的增量修补（可选的第二次过场） ────────────────────── */

interface ScriptAddition {
  after: string
  text: string
  why: string
}

interface ScriptEnrich {
  added: number
  omissions: number
}

/**
 * 让分镜师看一遍已经拆好的分镜，补几句过渡、并提出想删的地方。
 *
 * 硬约束（校验在本地做，不靠提示词）：
 * - 补写只能插在已有旁白后面，必须写清理由，每场最多两句；
 * - 想删的必须逐字存在于这一场的原文里，而且只会进 omissions 列表等作者确认；
 * - 改不了原文——它拿到的只有旁白文字，返回的「原句」对不上就整条丢弃。
 */
export async function enrichScripts(opts: {
  blueprint: Blueprint
  characters: Character[]
  backend: Backend
  /** 只过这几场（长书抽样，别把几百场全发给模型） */
  sceneIds?: string[]
  signal?: AbortSignal
}): Promise<ScriptEnrich> {
  let added = 0
  let omissions = 0
  const only = opts.sceneIds ? new Set(opts.sceneIds) : null
  const scenes = only ? opts.blueprint.scenes.filter((s) => only.has(s.id)) : opts.blueprint.scenes
  await pMap(scenes, 2, async (scene) => {
    if (!scene.script.length) return
    const payload = JSON.stringify({
      task: 'scriptor',
      title: scene.title,
      scene: {
        id: scene.id,
        title: scene.title,
        summary: scene.summary,
        atmosphere: scene.atmosphere,
        participants: scene.participants,
        mustEvents: scene.mustEvents,
        /* 只给旁白，不给原文全文：分镜师看到的越少，越不容易自己编 */
        narration: scene.script
          .filter((b) => b.source === 'origin' && (b.kind === 'view' || b.kind === 'action'))
          .slice(0, 12)
          .map((b) => b.text),
      },
      characters: opts.characters.map((c) => ({ id: c.id, name: c.name, role: c.role })),
    })
    let res: { additions: ScriptAddition[]; omissions: { from: string; reason: string }[] } | null = null
    try {
      const got = await askJson<{ additions: ScriptAddition[]; omissions: { from: string; reason: string }[] }>({
        backend: opts.backend,
        agent: 'scriptor',
        system: roleSystem('scriptor'),
        user: payload,
        coerce: (raw) => {
          const rec = raw as Record<string, unknown>
          const list = (v: unknown) => (Array.isArray(v) ? v : [])
          const additions = list(rec['additions'])
            .map((a) => a as Record<string, unknown>)
            .map((a) => ({
              after: String(a['after'] ?? '').trim().slice(0, 120),
              text: String(a['text'] ?? '').trim().slice(0, 200),
              why: String(a['why'] ?? '').trim().slice(0, 120),
            }))
            .filter((a) => a.text.length >= 2 && a.why.length >= 2)
            .slice(0, 2)
          const om = list(rec['omissions'])
            .map((a) => a as Record<string, unknown>)
            .map((a) => ({ from: String(a['from'] ?? '').trim().slice(0, 200), reason: String(a['reason'] ?? '').trim().slice(0, 200) }))
            .filter((a) => a.from.length >= 4)
            .slice(0, 2)
          return additions.length || om.length ? { additions, omissions: om } : null
        },
        retries: 1,
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
      res = got.value
    } catch {
      res = null
    }
    if (!res) return
    for (const add of res.additions) {
      const idx = scene.script.findIndex((b) => b.source === 'origin' && b.text.includes(add.after) && add.after.length >= 2)
      if (idx < 0) continue
      scene.script.splice(idx + 1, 0, {
        id: `${scene.id}_add${added + 1}`,
        kind: 'added',
        text: add.text,
        source: 'added',
        why: add.why,
      })
      added += 1
    }
    omissions += addOmissions(opts.blueprint, scene.id, 'scriptor', res.omissions).length
  })
  return { added, omissions }
}

/** 编译产物预览：让作者一眼看出旁白与台词是怎么交错的。 */
function scriptPreview(blueprint: Blueprint): string {
  return blueprint.scenes
    .slice(0, 3)
    .map((s) => {
      const head = s.script.slice(0, 4).map((b) => (b.kind === 'dialogue' ? `${b.who ?? '某人'}：「${b.text}」` : b.text))
      return `【${s.title}】\n${head.join('\n')}`
    })
    .join('\n\n')
}

/** 场景抽样：长书有上百场，分镜师只过其中若干场，控制成本。 */
function sampleScenes(blueprint: Blueprint, n: number): string[] {
  const scenes = blueprint.scenes
  if (scenes.length <= n) return scenes.map((s) => s.id)
  const picks = new Set<number>([0, scenes.length - 1])
  const stride = (scenes.length - 1) / Math.max(1, n - 1)
  for (let i = 0; picks.size < n && i <= n * 3; i++) picks.add(Math.round(i * stride))
  return Array.from(picks)
    .filter((i) => i >= 0 && i < scenes.length)
    .sort((a, b) => a - b)
    .slice(0, n)
    .map((i) => scenes[i]!.id)
}

/** 章节载荷：大书抽样，避免把整本书塞进上下文。 */
function chapterPayload(chapters: Chapter[], perChapter = 900, maxChapters = 12) {

  const make = (list: Chapter[], flag: boolean) =>
    list.map((c) => ({ index: c.index, title: c.title, text: truncate(c.text, perChapter), ...(flag ? { sampled: true } : {}) }))
  if (chapters.length <= maxChapters) return make(chapters, false)
  const picks = new Set<number>([0, chapters.length - 1])
  const step = (chapters.length - 1) / Math.max(1, maxChapters - 1)
  for (let i = 0; picks.size < maxChapters && i <= maxChapters * 2; i++) picks.add(Math.round(i * step))
  const list = Array.from(picks)
    .filter((i) => i >= 0 && i < chapters.length)
    .sort((a, b) => a - b)
    .slice(0, maxChapters)
  return make(
    list.map((i) => chapters[i]!),
    true,
  )
}

function compactAnalysis(a: Analysis) {
  return {
    names: a.names.slice(0, 8),
    places: a.places.slice(0, 8),
    orgs: a.orgs.slice(0, 6),
    artifacts: a.artifacts.slice(0, 8),
    genres: a.genres.slice(0, 3),
    tone: a.tone,
    themes: a.themes.slice(0, 5),
    keywords: a.keywords.slice(0, 8),
  }
}

export async function runCompile(options: CompileOptions): Promise<ProjectMeta> {
  const { meta, emit, signal } = options
  const t0 = Date.now()
  const steps: CompileStep[] = STEPS.map((s) => ({
    id: s.id,
    label: STEP_LABELS[s.id] ?? s.id,
    agent: s.agent,
    desc: s.desc,
    status: 'pending' as const,
  }))
  const state: CompileState = { steps, log: [], artifacts: [], progress: 0, startedAt: t0 }

  const snapshot = (): CompileState => ({ ...state, steps: steps.map((s) => ({ ...s })), log: state.log.slice() })
  const log = (agent: string, level: CompileLogEntry['level'], text: string) => {
    const entry: CompileLogEntry = { t: Date.now(), agent, level, text }
    state.log.push(entry)
    if (state.log.length > 200) state.log.splice(0, state.log.length - 200)
    emit({ type: 'log', entry })
  }
  const publish = () => emit({ type: 'state', state: snapshot() })
  const stepRef = (id: string) => steps.find((s) => s.id === id)!
  const rnd = () => Math.floor(Math.random() * 360)
  let spentTokens = 0
  const spend = (trace: { tokens?: number }) => {
    spentTokens += trace.tokens ?? 0
  }

  async function step<T>(id: string, agent: AgentKey, fn: () => Promise<T>): Promise<T> {
    const ref = stepRef(id)
    ref.status = 'running'
    ref.startedAt = Date.now()
    emit({ type: 'step', step: { ...ref } })
    options.onProgress?.(state.progress, ref.label)
    log(agent, 'info', `${AGENT_NAMES[agent] ?? agent} 开始：${ref.desc}`)
    try {
      const out = await fn()
      ref.status = 'done'
      ref.endedAt = Date.now()
      ref.note = `${((ref.endedAt - (ref.startedAt ?? ref.endedAt)) / 1000).toFixed(1)}s`
      const done = steps.filter((s) => s.status === 'done').length
      state.progress = Math.round((done / steps.length) * 100)
      emit({ type: 'step', step: { ...ref } })
      publish()
      return out
    } catch (err) {
      ref.status = 'error'
      ref.endedAt = Date.now()
      ref.note = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
      emit({ type: 'step', step: { ...ref } })
      publish()
      throw err
    }
  }

  const artifact = (name: string, preview: string) => {
    state.artifacts.push(name)
    emit({ type: 'artifact', name, preview: truncate(preview, 400) })
  }

  /* ── 0. 摄入 ── */
  const raw = options.text.trim()
  await step('ingest', 'splitter', async () => {
    const cjk = raw.replace(/\s+/g, '').length
    log('splitter', 'info', `原文 ${cjk} 字，${paragraphs(raw).length} 个自然段`)
    return cjk
  })

  /* ── 1. 章节 ── */
  const chapters = await step('chapters', 'splitter', async () => {
    const out = splitNovel(raw)
    log('splitter', 'info', `切分为 ${out.length} 章：${out.map((c) => c.title).join(' / ')}`)
    return out
  })
  artifact('chapter-plan', chapters.map((c) => `${c.index}. ${c.title}（${c.text.length} 字）`).join('\n'))

  const analysis = analyzeNovel(raw)
  const opening = openingExcerpt(chapters, 900)
  const genres = analysis.genres.slice(0, 3)

  const backend = await makeBackend(options.settings)
  log('compiler', 'info', `接入模型：${backend.label}`)

  const base = {
    title: meta.title,
    author: meta.author,
    chapters: chapterPayload(chapters),
    analysis: compactAnalysis(analysis),
  }

  /* ── 2. 总控：定调 ── */
  const metaOut: MetaOut = await step('tone', 'compiler', async () => {
    try {
      const res = await askJson<MetaOut>({
        backend,
        agent: 'compiler',
        system: roleSystem('compiler'),
        user: JSON.stringify({ task: 'compiler', ...base, excerpt: opening }),
        coerce: (v) => coerceMeta(v),
        retries: 1,
        ...(signal ? { signal } : {}),
      })
      spend(res.trace)
      log('compiler', 'info', `判定：${res.value.genre.join(' / ')} · ${res.value.tone}`)
      log('compiler', 'artifact', `一句话：${res.value.logline}`)
      return res.value
    } catch (err) {
      log('compiler', 'warn', `定调失败，改用本地统计结果：${err instanceof Error ? err.message.slice(0, 120) : '未知错误'}`)
      return {
        logline: '一个人想弄清一件旧事，而所有人都替他守着同一个谎言。',
        genre: genres.length ? genres : ['叙事'],
        tone: analysis.tone,
        themes: analysis.themes.slice(0, 4),
      }
    }
  })

  /* ── 3. 世界 ── */
  const worldOut: WorldOut = await step('world', 'worldsmith', async () => {
    const res = await askJson<WorldOut>({
      backend,
      agent: 'worldsmith',
      system: roleSystem('worldsmith'),
      user: JSON.stringify({
        task: 'world',
        ...base,
        genre: metaOut.genre,
        tone: metaOut.tone,
        themes: metaOut.themes,
        excerpt: opening,
      }),
      coerce: (v) => coerceWorld(v),
      ...(signal ? { signal } : {}),
    })
    spend(res.trace)
    log('worldsmith', 'info', `${res.value.world.name} · ${res.value.world.factions.length} 方势力 · ${res.value.world.rules.length} 条规矩`)
    artifact('world', `${res.value.world.name}\n${res.value.world.synopsis}`)
    return res.value
  })

  /* ── 4. 人物 ── */
  const characters: Character[] = await step('cast', 'castforge', async () => {
    const res = await askJson<Character[]>({
      backend,
      agent: 'castforge',
      system: roleSystem('castforge'),
      user: JSON.stringify({
        task: 'cast',
        ...base,
        tone: metaOut.tone,
        world: { name: worldOut.world.name, era: worldOut.world.era, factions: worldOut.world.factions },
        mustInclude: analysis.names.slice(0, 8).map((x) => x.name),
      }),
      coerce: (v) => coerceCast(v, analysis.names.slice(0, 6).map((x) => x.name)),
      ...(signal ? { signal } : {}),
    })
    spend(res.trace)
    log('castforge', 'info', `铸造 ${res.value.length} 人：${res.value.map((c) => c.name).join('、')}`)
    artifact('cast', res.value.map((c) => `${c.name}（${c.title}）— ${c.motivation}`).join('\n'))
    return res.value
  })

  /* ── 5. 地图 ── */
  const locations: GameLocation[] = await step('plot', 'cartographer', async () => {
    const res = await askJson<GameLocation[]>({
      backend,
      agent: 'cartographer',
      system: roleSystem('cartographer'),
      user: JSON.stringify({
        task: 'cartographer',
        ...base,
        world: { name: worldOut.world.name, geography: worldOut.world.geography },
        places: analysis.places.slice(0, 8).map((x) => x.name),
      }),
      coerce: (v) => coerceMap(v),
      ...(signal ? { signal } : {}),
    })
    spend(res.trace)
    log('cartographer', 'info', `${res.value.length} 个地点，${res.value.reduce((n, l) => n + l.connections.length, 0)} 条通路`)
    artifact('map', res.value.map((l) => `${l.name}（危险 ${l.danger}）→ ${l.connections.join('、') || '死路'}`).join('\n'))
    return res.value
  })

  /* ── 6. 关卡 ── */
  // 一次让模型写 12 场，输出窗口会被思维链吃穿（实测 stop=length）。所以：
  // 6 章一卷、最多 6 场；某一卷失败就把它对半劈开重来——长书宁可多问几次，也不要翻车。
  const CHAPTERS_PER_CALL = 6
  const level = await step('level', 'levelwright', async () => {
    const total = chapters.length
    const batchCount = Math.max(1, Math.ceil(total / CHAPTERS_PER_CALL))
    const size = Math.max(1, Math.ceil(total / batchCount))
    const spans: Array<[number, number]> = []
    for (let from = 0; from < total; from += size) spans.push([from, Math.min(total, from + size)])

    const planSlice = async (from: number, to: number, depth: number): Promise<LevelOut> => {
      const slice = chapters.slice(from, to)
      const sceneHint = Math.max(2, Math.min(6, slice.length))
      const tag = `第 ${from + 1}–${to} 章`
      try {
        const res = (await askJson({
          backend,
          agent: 'levelwright',
          system: roleSystem('levelwright'),
          user: JSON.stringify({
            task: 'level',
            title: meta.title,
            author: meta.author,
            batch: {
              index: depth + 1,
              count: batchCount,
              chapterFrom: from + 1,
              chapterTo: to,
              sceneCount: sceneHint,
              note: '只写这一批章节里的场景；sourceRef.chapter 用全书绝对章号',
            },
            chapters: chapterPayload(slice, 1500, Math.min(CHAPTERS_PER_CALL, slice.length)),
            analysis: compactAnalysis(analysis),
            genre: metaOut.genre,
            tone: metaOut.tone,
            world: { name: worldOut.world.name, rules: worldOut.world.rules, conflicts: worldOut.world.conflicts },
            characters: characters.map((c) => ({ id: c.id, name: c.name, role: c.role, motivation: c.motivation })),
            locations: locations.map((l) => ({ id: l.id, name: l.name, danger: l.danger })),
          }),
          coerce: (v) =>
            coerceLevel(v, {
              idPrefix: `c${from + 1}_`,
              actId: `act_${from + 1}`,
              actTitle: `第 ${from + 1}–${to} 章`,
              maxScenes: sceneHint + 3,
            }) as LevelOut | null,
          ...(signal ? { signal } : {}),
        })) as unknown as { value: LevelOut; attempts: number; trace: { tokens?: number } }
        spend(res.trace)
        const v = res.value
        log(
          'levelwright',
          'info',
          `${tag}：${v.scenes.length} 场 / ${v.scenes.reduce((n, s) => n + s.branches.length, 0)} 条选项 · ${(res.trace.tokens ?? 0).toLocaleString()} tokens${res.attempts > 1 ? ` · 修复 ${res.attempts - 1} 次` : ''}`,
        )
        return v
      } catch (err) {
        const msg = err instanceof Error ? err.message.slice(0, 90) : '未知错误'
        if (to - from > 2 && depth < 4) {
          const mid = Math.floor((from + to) / 2)
          log('levelwright', 'warn', `${tag} 失败（${msg}），劈成两半重来`)
          const left = await planSlice(from, mid, depth + 1)
          const right = await planSlice(mid, to, depth + 1)
          return { ...mergeBatches([left, right]), acts: [...left.acts, ...right.acts] }
        }
        throw err
      }
    }

    // 长书分批；两卷并发，否则一百章要等到天荒地老
    const parts = await pMap(spans, spans.length > 1 ? 2 : 1, ([from, to], i) => {
      if (spans.length > 1) log('levelwright', 'info', `第 ${i + 1}/${spans.length} 卷：第 ${from + 1}–${to} 章`)
      return planSlice(from, to, 0)
    })

    const merged = mergeBatches(parts)
    log('levelwright', 'info', `${merged.acts.length} 幕 / ${merged.scenes.length} 场 / ${merged.endings.length} 个结局`)
    artifact('level', merged.scenes.map((s) => `[${s.actId}] ${s.title} — ${s.objective}`).join('\n'))
    return merged
  })

  /* ── 7. 装订原文 ── */
  const blueprint: Blueprint = {
    acts: level.acts,
    scenes: level.scenes,
    endings: level.endings,
    systems: level.systems,
    opening: level.opening,
    victory: level.victory,
    defeat: level.defeat,
  }
  await step('passage', 'levelwright', async () => {
    const stats = attachPassages(blueprint, chapters, characters)
    log(
      'levelwright',
      'info',
      `把 ${stats.paragraphs} 段原文装进 ${stats.scenes} 场，抽出 ${stats.lines} 句原文对白`,
    )
    if (stats.emptyScenes.length) log('levelwright', 'warn', `这些场次没有分到原文：${stats.emptyScenes.join('、')}`)
    artifact('passage', blueprint.scenes.map((s) => `【${s.title}】${s.passage[0] ?? ''}`).join('\n'))
    return stats
  })

  /* ── 7b. 改编（只有玩家提了要求才动原文） ── */
  const adaptation = (meta.adaptation ?? '').trim()
  const adaptRes = await step('adapt', 'adapter', async () => {
    if (!adaptation) {
      log('adapter', 'info', '没有提出改编要求，正文保持原文原样，一个字都没有动')
      return { applied: 0, rejected: 0, scenes: 0, note: '未改编' }
    }
    const res = await adaptPassages({ blueprint, adaptation, backend, ...(signal ? { signal } : {}) })
    if (res.applied) {
      log(
        'adapter',
        'info',
        `按你的要求就地改了 ${res.applied} 处（涉及 ${res.scenes} 场）${res.rejected ? `，另有 ${res.rejected} 处没在原文里找到，已跳过` : ''}`,
      )
    } else {
      log('adapter', 'warn', `没能落地改编要求：${res.note}`)
    }
    artifact('adapt', blueprint.scenes.map((s) => `【${s.title}】${s.passage[0] ?? ''}`).join('\n'))
    return res
  })

  /* ── 7c. 分镜：把原文拆成旁白与台词 ── */
  await step('script', 'scriptor', async () => {
    const stats = attachScripts(blueprint, characters)
    log('scriptor', 'info', `把 ${stats.beats} 句原文拆成旁白与台词：台词 ${stats.dialogue} 句，补写 ${stats.added} 句`)
    /* 有真模型时，让分镜师再过一遍：它只能补过渡句（标注 added），不能改原文；
       想删的内容一律进 omissions，等作者确认。长书只抽样若干场，控制成本。 */
    if (!backend.local && blueprint.scenes.length) {
      const sample = sampleScenes(blueprint, 12)
      const made = await enrichScripts({ blueprint, characters, backend, sceneIds: sample, ...(signal ? { signal } : {}) })
      if (made.added || made.omissions) {
        log(
          'scriptor',
          'info',
          `分镜师看过 ${sample.length} 场，补了 ${made.added} 句过渡${made.omissions ? `，另外提了 ${made.omissions} 处想删的地方——等你在编辑器里确认，不会自动删` : ''}`,
        )
      } else {
        log('scriptor', 'info', `分镜师看过 ${sample.length} 场，觉得不需要补写，也没提删除`)
      }
    }
    artifact('script', scriptPreview(blueprint))
    return stats
  })

  /* ── 8. 校验 ── */
  let issues: Issue[] = []
  await step('validate', 'arbiter', async () => {
    const res = await askJson<Issue[]>({
      backend,
      agent: 'arbiter',
      system: roleSystem('arbiter'),
      user: JSON.stringify({
        task: 'validate',
        title: meta.title,
        world: worldOut.world,
        characters: characters.map((c) => ({ id: c.id, name: c.name, role: c.role })),
        locations,
        scenes: level.scenes.map((s) => ({ id: s.id, actId: s.actId, title: s.title, participants: s.participants, exits: s.exits, check: s.check })),
        endings: level.endings,
      }),
      coerce: (v) => coerceIssues(v),
      retries: 1,
      ...(signal ? { signal } : {}),
    })
    issues = res.value
    spend(res.trace)
    if (!issues.length) log('arbiter', 'info', '没有发现结构性问题')
    for (const issue of issues.slice(0, 6)) {
      log('arbiter', issue.severity === 'high' ? 'error' : issue.severity === 'medium' ? 'warn' : 'info', `[${issue.target}] ${issue.message} → ${issue.fix}`)
    }
    return issues
  })

  /* ── 9. 装订 ── */
  const finalMeta = await step('assemble', 'compiler', async () => {
    const bible: WorldBible = {
      title: meta.title,
      logline: metaOut.logline,
      genre: metaOut.genre,
      tone: metaOut.tone,
      themes: metaOut.themes,
      source: {
        chars: raw.replace(/\s+/g, '').length,
        chapters: chapters.length,
        excerpt: raw.replace(/\s+/g, ' ').trim().slice(0, 200),
      },
      world: worldOut.world as WorldCore,
      characters,
      locations,
      items: worldOut.items,
      glossary: worldOut.glossary,
    }

    writeNovel(meta.id, raw)
    writeBible(meta.id, bible)
    writeBlueprint(meta.id, blueprint)

    const done: ProjectMeta = {
      ...(readMeta(meta.id) ?? meta),
      id: meta.id,
      title: meta.title,
      author: meta.author,
      status: 'ready',
      updatedAt: nowIso(),
      hue: rnd(),
      glyph: (bible.title.replace(/\s/g, '').charAt(0) || '墨'),
      logline: bible.logline,
      stats: {
        sourceChars: raw.replace(/\s+/g, '').length,
        chapters: chapters.length,
        scenes: blueprint.scenes.length,
        characters: characters.length,
        turns: 0,
      },
      hasSave: false,
      ...(adaptation ? { adaptation, adaptationApplied: adaptRes.applied } : {}),
    }
    writeMeta(done)
    log('compiler', 'artifact', `蓝图已落盘：${blueprint.scenes.length} 场，${blueprint.endings.length} 结局`)
    if (spentTokens) log('compiler', 'info', `本次编译一共用了 ${spentTokens.toLocaleString()} tokens（游玩期不会再有任何模型调用）`)
    return done
  })

  state.endedAt = Date.now()
  state.progress = 100
  publish()
  emit({ type: 'done', meta: finalMeta })
  return finalMeta
}
