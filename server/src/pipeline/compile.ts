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
import { analyzeNovel, type Analysis } from '../llm/local/analyze.ts'
import { askJson } from '../agents/role.ts'
import { roleSystem } from '../agents/prompts.ts'
import { splitNovel, openingExcerpt, type Chapter } from './chapters.ts'
import { attachPassages } from './passage.ts'
import { adaptPassages } from './adapt.ts'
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
import { nowIso, truncate } from '../util/misc.ts'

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
  { id: 'validate', agent: 'arbiter', desc: '查找死路与断裂' },
  { id: 'assemble', agent: 'compiler', desc: '装订成册并落盘' },
]

export interface CompileOptions {
  meta: ProjectMeta
  text: string
  settings: Settings
  emit: (event: CompileEvent) => void
  signal?: AbortSignal
  /** 演示模式：跳过真实网络调用的等待动画（本地引擎本来就是即时的） */
  onProgress?: (progress: number, label: string) => void
}

/** 章节载荷：每章截断，避免把整本书塞进上下文。 */
function chapterPayload(chapters: Chapter[], perChapter = 1400) {
  return chapters.map((c) => ({ index: c.index, title: c.title, text: truncate(c.text, perChapter) }))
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
    log('splitter', 'info', `原文 ${cjk} 字，${raw.split(/\n{2,}/).length} 个自然段`)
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
    log('cartographer', 'info', `${res.value.length} 个地点，${res.value.reduce((n, l) => n + l.connections.length, 0)} 条通路`)
    artifact('map', res.value.map((l) => `${l.name}（危险 ${l.danger}）→ ${l.connections.join('、') || '死路'}`).join('\n'))
    return res.value
  })

  /* ── 6. 关卡 ── */
  const level = await step('level', 'levelwright', async () => {
    const res = await askJson({
      backend,
      agent: 'levelwright',
      system: roleSystem('levelwright'),
      user: JSON.stringify({
        task: 'level',
        ...base,
        world: { name: worldOut.world.name, rules: worldOut.world.rules, conflicts: worldOut.world.conflicts },
        characters: characters.map((c) => ({ id: c.id, name: c.name, role: c.role, motivation: c.motivation })),
        locations: locations.map((l) => ({ id: l.id, name: l.name, danger: l.danger })),
      }),
      coerce: (v) => coerceLevel(v),
      ...(signal ? { signal } : {}),
    })
    const value = res.value
    log('levelwright', 'info', `${value.acts.length} 幕 / ${value.scenes.length} 场 / ${value.endings.length} 个结局`)
    artifact('level', value.scenes.map((s) => `[${s.actId}] ${s.title} — ${s.objective}`).join('\n'))
    return value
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
    return done
  })

  state.endedAt = Date.now()
  state.progress = 100
  publish()
  emit({ type: 'done', meta: finalMeta })
  return finalMeta
}
