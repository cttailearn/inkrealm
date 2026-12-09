/**
 * 编译流水线：小说 → 世界圣经 + 可玩蓝图
 *
 * 十一步：前五步产出世界、人物与可扮演的主角，第六步画地图，第七步排关卡，
 * 第八步把原文段落装进场景，第九步按需改编，第十步拆分镜与专属支线，
 * 最后交叉校验、纯代码装订。
 *
 * 长篇可以只先编一段：`CompileOptions.chapters` 给出本次编到第几章，
 * 剩下的以后用 `extendCompile` 接着编——续编只追加新的场景与原文，
 * 已经读过的正文一个字都不会动。
 */

import type {
  AgentKey,
  Avatar,
  Blueprint,
  Branch,
  Character,
  CompileEvent,
  CompileLogEntry,
  GameLocation,
  ProjectMeta,
  Scene,
  Settings,
  StepStamp,
  WorldBible,
  WorldCore,
  ChapterCoverage,
} from '../../../shared/types.ts'
import type { Backend } from '../llm/backend.ts'
import { AGENT_NAMES, STEP_LABELS } from '../../../shared/types.ts'
import { DEFAULT_CLOCKS, DEFAULT_STATS } from '../../../shared/types.ts'
import { backendForRole, makeBackend } from '../llm/backend.ts'
import { analyzeNovel, type Analysis } from '../llm/local/analyze.ts'
import { askJson, askJsonShrink, pMap } from '../agents/role.ts'
import { agentSystem } from '../agents/prompts-store.ts'
import { splitNovel, openingExcerpt, type Chapter } from './chapters.ts'
import { attachPassages } from './passage.ts'
import { adaptPassages } from './adapt.ts'
import { designVariants } from './variant-design.ts'
import { addOmissions, attachScripts } from './beats.ts'
import { makeRunner, type Runner, type StepDef } from './runner.ts'
import { checkpointSteps, clearCheckpoint, clearExtendCheckpoint, fingerprintOf, newCheckpoint, readCheckpoint, readExtendCheckpoint, staleRecipeCheckpoint, writeCheckpoint, writeExtendCheckpoint, type Checkpoint } from './checkpoint.ts'
import { buildRecipe, recipeDiff, recipeKey as recipeKeyOf, RECIPE_VERSION } from './recipe.ts'
import {
  coerceAvatars,
  coerceCast,
  coerceCheckpoints,
  coerceIssues,
  coerceLevel,
  coerceMap,
  coerceMeta,
  coerceRoster,
  coerceSceneBranches,
  coerceThreads,
  coerceWorld,
  type Issue,
  type MetaOut,
  type RosterOut,
  type ThreadResult,
  type WorldOut,
} from './coerce.ts'
import { attributeVoices, voiceCoverage } from './voice.ts'
import { auditBlueprint } from './audit.ts'
import { repairSelfLoops } from '../edit/ops.ts'
import {
  readBible,
  readBlueprint,
  readMeta,
  writeBlueprint,
  writeBible,
  writeMeta,
  writeNovel,
} from '../store/projects.ts'
import { nowIso, paragraphs, truncate } from '../util/misc.ts'

export const STEPS: StepDef[] = [
  { id: 'ingest', agent: 'splitter', desc: '读入原文，统计规模' },
  { id: 'chapters', agent: 'splitter', desc: '按章节/篇幅切分' },
  { id: 'tone', agent: 'compiler', desc: '判定类型、基调与主题' },
  { id: 'world', agent: 'worldsmith', desc: '规则、势力、冲突、器物' },
  { id: 'cast', agent: 'castforge', desc: '角色、秘密、关系、弧光' },
  { id: 'avatar', agent: 'avatarmaker', desc: '挑出可以扮演的人，各铸几项能力' },
  { id: 'plot', agent: 'cartographer', desc: '可通行地图与危险度' },
  { id: 'level', agent: 'levelwright', desc: '分幕、场景、原文出处（只定结构）' },
  { id: 'options', agent: 'levelwright', desc: '逐场写选项，每条都要有依据' },
  { id: 'passage', agent: 'levelwright', desc: '把原文段落原样装进每一场' },
  { id: 'roster', agent: 'rosterkeeper', desc: '按卷补齐名册，写下这一卷的账本' },
  { id: 'adapt', agent: 'adapter', desc: '按你的要求就地改原文' },
  { id: 'script', agent: 'scriptor', desc: '把原文拆成旁白与台词' },
  { id: 'voice', agent: 'voicemaster', desc: '补上每句台词是谁说的' },
  { id: 'checkpoints', agent: 'levelwright', desc: '在正文里挑出可以中途停下的地方' },
  { id: 'threads', agent: 'threadweaver', desc: '给每个主角织出专属的路' },
  { id: 'variant', agent: 'variantor', desc: '换个身份走进去，这一页读出什么差别' },
  { id: 'audit', agent: 'arbiter', desc: '结构体检：死路、悬空、无依据的选项' },
  { id: 'assemble', agent: 'compiler', desc: '装订成册并落盘' },
]

/** 续编步骤：只跑「新章节 → 新场景 → 新原文 → 分镜 → 校验 → 装订」。 */
export const EXTEND_STEPS: StepDef[] = [
  { id: 'chapters', agent: 'splitter', desc: '切开新的章节' },
  { id: 'level', agent: 'levelwright', desc: '给新章节写场景（只定结构）' },
  { id: 'options', agent: 'levelwright', desc: '给新场景逐场写选项' },
  { id: 'passage', agent: 'levelwright', desc: '把新章节的原文装进新场景' },
  { id: 'roster', agent: 'rosterkeeper', desc: '把新出场的人补进名册' },
  { id: 'adapt', agent: 'adapter', desc: '按你的要求就地改原文' },
  { id: 'script', agent: 'scriptor', desc: '把新原文拆成旁白与台词' },
  { id: 'voice', agent: 'voicemaster', desc: '补上新台词的说话人' },
  { id: 'checkpoints', agent: 'levelwright', desc: '在新正文里挑出可以停下的地方' },
  { id: 'threads', agent: 'threadweaver', desc: '给新章节织专属支线' },
  { id: 'variant', agent: 'variantor', desc: '给新场景编排原文变体' },
  { id: 'audit', agent: 'arbiter', desc: '检查新旧接缝' },
  { id: 'assemble', agent: 'compiler', desc: '接上前文并落盘' },
]

export type LevelOut = NonNullable<ReturnType<typeof coerceLevel>>

/** 已经编好的分卷：键是章节区间的 0 基下标（`from-to`）。 */
export type LevelCache = Record<string, LevelOut>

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

/**
 * 串起「原典」这条路：第 i 场必须有一条 canon 指向第 i+1 场。
 *
 * 首次编译时把整本蓝图都串一遍；续编时只需要把新场景、以及新旧接缝串好，
 * 绝不能碰老场景已有的分支——那可能已经被编辑器改过、被玩家读到过。
 */
export function chainCanon(blueprint: Blueprint, fromIndex = 0): { rewired: number; linked: number } {
  const order = blueprint.acts.flatMap((act) => {
    const list = blueprint.scenes.filter((s) => s.actId === act.id)
    list.sort((a, b) => (a.sourceRef?.chapter ?? 0) - (b.sourceRef?.chapter ?? 0))
    return list
  })
  const scenes = order.length ? order : blueprint.scenes
  let rewired = 0
  let linked = 0

  for (let i = Math.max(0, fromIndex); i < scenes.length - 1; i++) {
    const cur = scenes[i]!
    const next = scenes[i + 1]!
    const canon = cur.branches.find((b) => b.kind === 'canon')
    if (canon && canon.to === next.id) continue
    const label = next.title ? `继续读下去：${next.title}` : '继续读下去'
    if (canon) {
      canon.to = next.id
      canon.text = label
      canon.covers = []
      rewired += 1
    } else {
      cur.branches.unshift({
        id: `br_${cur.id}_canon`,
        text: label,
        intent: '顺着原典往下读',
        kind: 'canon',
        to: next.id,
        covers: [],
      })
      linked += 1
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
  return { rewired, linked }
}

/* ────────────────────── 分镜师的增量修补（可选的第二次过场） ────────────────────── */

interface ScriptAddition {
  after: string
  text: string
  why: string
}

interface ScriptPatch {
  additions: ScriptAddition[]
  omissions: { from: string; reason: string }[]
}

/* ─────────────────────────────── 共用的小工具 ─────────────────────────────── */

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

/** 把设置里的分批参数收成一份，首编与续编共用，避免两处各写一份常量。 */
export function levelTuning(settings: Settings): { chaptersPerBatch: number; scenesPerBatch: number; concurrency: number } {
  const clamp = (v: number, min: number, max: number, fallback: number) => {
    const n = Math.round(Number(v))
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
  }
  return {
    chaptersPerBatch: clamp(settings.chaptersPerBatch, 1, 30, 6),
    scenesPerBatch: clamp(settings.scenesPerBatch, 2, 12, 6),
    concurrency: clamp(settings.levelConcurrency, 1, 4, 2),
  }
}

/**
 * 补齐被漏掉的专属支线。
 *
 * 模型不偏心，但它会数错人：五个主角里有一个一条专属路都没有，
 * 玩家挑到这个人的时候，前面那道「挑一个人来当」的选择就白问了。
 * 这里按数据本身补——**每个主角至少两条**（一场一次，另一场再来一次），
 * 并且**每项能力至少有一条路**（能力是玩家亲手选的，选了就必须看得出来）。
 *
 * 补出来的路同样只用真实场景做目标，文案用这个人的 drive 与能力名生成，
 * 不引入任何原文里没有的人与物。
 */
export function fillThreads(blueprint: Blueprint, avatars: Avatar[]): number {
  if (!avatars.length || !blueprint.scenes.length) return 0
  const sceneIds = new Set(blueprint.scenes.map((s) => s.id))
  const allText = new Set(
    blueprint.scenes.flatMap((s) => s.branches.map((b) => b.text.replace(/\s+/g, ''))),
  )
  const perAvatar = new Map<string, number>()
  const perTalent = new Map<string, number>()
  for (const sc of blueprint.scenes) {
    for (const b of sc.branches) {
      if (b.requires?.avatar) perAvatar.set(b.requires.avatar, (perAvatar.get(b.requires.avatar) ?? 0) + 1)
      if (b.requires?.talent) perTalent.set(b.requires.talent, (perTalent.get(b.requires.talent) ?? 0) + 1)
    }
  }

  /** 从哪一场织出去：优先有下一场的，避免所有补的路都堆在最后一场 */
  const slots = blueprint.scenes
    .map((s, i) => ({ scene: s, next: blueprint.scenes[i + 1]?.id ?? blueprint.scenes[0]?.id ?? s.id }))
    .filter((x) => sceneIds.has(x.next))

  let filled = 0
  let slot = 0
  const nextSlot = () => slots[slot++ % slots.length]!

  for (const av of avatars) {
    /* 这个人一条都没有、或者只有一条：补到两条 */
    const have = perAvatar.get(av.id) ?? 0
    const need = have >= 2 ? 0 : 2 - have
    for (let k = 0; k < need; k++) {
      const s = nextSlot()
      /* 文案要贴着这个人的 drive 写：不同主角补出来的路不该长得一样 */
      const text = k === 0 ? `按自己的章法先动一步：${av.drive.slice(0, 12)}` : '照老规矩来一回，看会走到哪'
      const key = text.replace(/\s+/g, '')
      if (allText.has(key)) continue
      allText.add(key)
      const branch: Branch = {
        id: `br_fill_${av.id}_${k + 1}`,
        text,
        intent: av.drive.slice(0, 20),
        kind: 'secret',
        to: s.next,
        requires: { avatar: av.id },
        hint: '这条路只有这个身份的人会想到',
        /*
         * 补齐分支也得有依据。
         *
         * 这不是模型编的剧情，是「这个人本来就有的行事方式」被摆上桌面，
         * 所以依据写他的内驱力，而不是替他编一句原文里没有的台词。
         */
        evidence: `人物卡：${av.characterId}的行事方式是「${av.drive.slice(0, 40)}」，这一条照它来。`,
        effects: { flags: { [`thread_${av.id}_${k + 1}`]: true } },
      }
      s.scene.branches.push(branch)
      filled += 1
    }

    /* 每项能力至少一条路：能力不落地，等于没选 */
    for (const t of av.talents) {
      if ((perTalent.get(t.id) ?? 0) > 0) continue
      const s = nextSlot()
      const text = `用「${t.name}」试一试`
      const key = text.replace(/\s+/g, '')
      if (allText.has(key)) continue
      allText.add(key)
      s.scene.branches.push({
        id: `br_fill_${av.id}_${t.id}`,
        text,
        intent: t.blurb.slice(0, 20),
        kind: 'secret',
        to: s.next,
        requires: { talent: t.id },
        hint: `你得先有「${t.name}」`,
        evidence: `能力卡：${t.name}——${t.blurb.slice(0, 60)}`,
        ...(t.bonus ? { check: { stat: t.bonus.stat, dc: 9 + Math.min(3, Math.max(0, t.bonus.value)) } } : {}),
        effects: { flags: { [`used_${t.id}`]: true } },
      })
      perTalent.set(t.id, 1)
      filled += 1
    }
  }
  return filled
}

/** 把整本书切成「这一次要编的那几章」。 */
function takeChapters(chapters: Chapter[], from: number, to: number): Chapter[] {
  return chapters.slice(Math.max(0, from - 1), Math.min(chapters.length, to))
}

/**
 * 关卡规划：一次问 6 章，失败就劈半重来。
 *
 * 抽出来是因为首次编译与续编都要用，只是章节切片不同、id 前缀不同。
 */
async function planLevel(options: {
  chapters: Chapter[]
  chapterOffset: number
  totalChapters: number
  idBase: string
  batchCount: number
  batchIndex: number
  title: string
  author: string
  backend: Backend
  analysis: Analysis
  genre: string[]
  tone: string
  world: WorldCore
  characters: Character[]
  locations: GameLocation[]
  runner: Runner
  signal?: AbortSignal
  spend: (trace: { tokens?: number }) => void
  /** 关卡设计的分批粒度：一次几章、一次最多几场、同时跑几卷 */
  tuning: { chaptersPerBatch: number; scenesPerBatch: number; concurrency: number }
  /** 断点：已经编好的分卷直接复用，不再花钱重跑 */
  cache?: LevelCache
  /** 一卷刚编完就落盘，这样下一卷失败时这一卷的钱不算白花 */
  onSlice?: (key: string, value: LevelOut) => void
}): Promise<LevelOut> {
  const {
    chapters,
    chapterOffset,
    idBase,
    batchCount,
    batchIndex,
    backend,
    analysis,
    genre,
    tone,
    world,
    characters,
    locations,
    runner,
    signal,
    spend,
    cache,
  } = options

  const planSlice = async (from: number, to: number, depth: number): Promise<LevelOut> => {
    const slice = chapters.slice(from, to)
    const sceneHint = Math.max(2, Math.min(options.tuning.scenesPerBatch, slice.length))
    const absoluteFrom = chapterOffset + from + 1
    const absoluteTo = chapterOffset + to
    const tag = `第 ${absoluteFrom}–${absoluteTo} 章`

    /* 断点命中：上一次已经把这卷编出来了，直接拿来用 */
    const cacheKey = `${from}-${to}`
    const cached = cache?.[cacheKey]
    if (cached) {
      runner.log('levelwright', 'info', `${tag}：复用上次已经编好的一卷（${cached.scenes.length} 场）`)
      return cached
    }

    try {
      const res = (await askJsonShrink({
        backend,
        agent: 'levelwright',
        system: agentSystem('levelwright'),
        /* 这一趟只写结构：模型的输出小得多，不会写一半被思维链吃穿。
           选项留给 options 步骤逐场写。 */
        build: (scale) => JSON.stringify({
          task: 'level',
          outline: true,
          title: options.title,
          author: options.author,
          batch: {
            index: batchIndex,
            count: batchCount,
            chapterFrom: absoluteFrom,
            chapterTo: absoluteTo,
            sceneCount: Math.max(2, Math.round(sceneHint * scale)),
            note: '只写这一批章节里的场景结构；sourceRef.chapter 用全书绝对章号；branches 留空',
            ...(scale < 1
              ? {
                  brevity: `输出预算紧张：只写 ${Math.max(2, Math.round(sceneHint * scale))} 场，summary/objective 各不超过 30 字。`,
                }
              : {}),
          },
          chapters: chapterPayload(slice, 1500, Math.min(options.tuning.chaptersPerBatch, slice.length)),
          analysis: compactAnalysis(analysis),
          genre,
          tone,
          world: { name: world.name, rules: world.rules, conflicts: world.conflicts },
          characters: characters.map((c) => ({ id: c.id, name: c.name, role: c.role, motivation: c.motivation })),
          locations: locations.map((l) => ({ id: l.id, name: l.name, danger: l.danger })),
        }),
        coerce: (v) =>
          coerceLevel(v, {
            idPrefix: `${idBase}c${absoluteFrom}_`,
            actId: `${idBase}act_${absoluteFrom}`,
            actTitle: `第 ${absoluteFrom}–${absoluteTo} 章`,
            maxScenes: sceneHint + 3,
            outline: true,
          }) as LevelOut | null,
        ...(signal ? { signal } : {}),
        onShrink: (_s, why) =>
          runner.log('levelwright', 'warn', `${tag} 输出被截断（${why.slice(0, 50)}），改成更小的一卷再问一次`),
      })) as unknown as { value: LevelOut; attempts: number; trace: { tokens?: number } }
      spend(res.trace)
      const v = res.value
      runner.log(
        'levelwright',
        'info',
        `${tag}：${v.scenes.length} 场 / ${v.scenes.reduce((n, s) => n + s.branches.length, 0)} 条选项 · ${(res.trace.tokens ?? 0).toLocaleString()} tokens${res.attempts > 1 ? ` · 修复 ${res.attempts - 1} 次` : ''}`,
      )
      /* 每卷编完立刻落盘：下一卷失败时，这一卷的钱不算白花 */
      options.onSlice?.(cacheKey, v)
      return v
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 90) : '未知错误'
      if (to - from > 2 && depth < 4) {
        const mid = Math.floor((from + to) / 2)
        runner.log('levelwright', 'warn', `${tag} 失败（${msg}），劈成两半重来`)
        const left = await planSlice(from, mid, depth + 1)
        const right = await planSlice(mid, to, depth + 1)
        const merged = { ...mergeBatches([left, right]), acts: [...left.acts, ...right.acts] } as LevelOut
        /* 劈开重来得到的整卷也要落盘。
           只存两半的话，下次重试时整卷键仍然命不中，模型会把这一卷从头再写一遍——
           而两半其实已经在断点里躺着了，等于白烧一次。 */
        options.onSlice?.(cacheKey, merged)
        return merged
      }
      throw err
    }
  }

  const total = chapters.length
  const size = Math.max(1, Math.ceil(total / Math.max(1, batchCount)))
  const spans: Array<[number, number]> = []
  for (let from = 0; from < total; from += size) spans.push([from, Math.min(total, from + size)])

  const parts = await pMap(spans, spans.length > 1 ? Math.max(1, options.tuning.concurrency) : 1, ([from, to], i) => {
    if (spans.length > 1) {
      runner.log('levelwright', 'info', `第 ${i + 1}/${spans.length} 卷：第 ${chapterOffset + from + 1}–${chapterOffset + to} 章`)
    }
    return planSlice(from, to, 0)
  })
  return mergeBatches(parts)
}

/* ─────────────────────────────── 逐场选项趟 ─────────────────────────────── */

/**
 * 逐场落盘的节流器。
 *
 * 几百场场景跑完要一两个钟头，中途断了不能整段重来，所以每写完一场就该存一次。
 * 但断点里装着全部场景的原文与选项，文件可能好几兆：每场同步写一次，
 * 几百次磁盘写会把事件循环拖住，反而让编译更慢。
 *
 * 折中：最多每 3 秒落一次，另外留一个「最后一定写」的收尾，
 * 保证真正断掉时磁盘上的进度最多落后 3 秒。
 */
function makeSaver(write: () => void): { touch: () => void; flush: () => void } {
  let last = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  const flush = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    last = Date.now()
    write()
  }
  const touch = () => {
    const gap = Date.now() - last
    if (gap >= 3000) {
      flush()
      return
    }
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      last = Date.now()
      write()
    }, 3000 - gap)
    /* 定时器不该把进程吊着不退出 */
    if (typeof timer === 'object' && timer && 'unref' in timer) timer.unref()
  }
  return { touch, flush }
}

/**
 * 逐场写选项。
 *
 * 为什么单独一趟：一次调用既写结构又写选项时，输出预算被思维链吃穿，模型只能靠
 * 「少写几场」自救——结果整本书被摊成更少的场景。拆开之后，大纲趟的输出小得多，
 * 选项可以一场一场慢慢写，每场还能拿到「可以从这一场去哪几场」的显式清单，
 * 所以模型写不出悬空目标。
 *
 * 三件事在代码里收口，不指望模型：
 * 1. 每条 to 必须落在 targets 里（本场 + 所有其它场景）；
 * 2. 恰好一条 canon（`enforceCanon`）；
 * 3. 一条都写不出来就用出口合成，绝不留死路。
 */
async function planOptions(options: {
  blueprint: Blueprint
  /** 地点表：选项文案要说出「往哪儿去」，得有人名地名的依据 */
  locations: GameLocation[]
  characters: Character[]
  backend: Backend
  runner: Runner
  signal?: AbortSignal
  spend: (trace: { tokens?: number }) => void
  concurrency: number
  /** 只写这些场景的选项；不填就全书 */
  sceneIds?: string[]
  /**
   * 逐场落盘的断点：每写完一场就交出去一次。
   *
   * 一本书几百场，每场一次模型调用，这一整步跑上一两个钟头很正常。
   * 只在整步结束时才落盘，中途断一次就是几百次调用全白烧——
   * 所以这里一场一存，重来时已写好的场景直接复用。
   */
  cache?: Record<string, Branch[]>
  onScene?: (sceneId: string, branches: Branch[]) => void
}): Promise<{ scenes: number; branches: number; fallback: number }> {
  const { blueprint, characters, backend, runner, locations } = options
  const wanted = options.sceneIds ? new Set(options.sceneIds) : null
  const targets = blueprint.scenes.map((s) => s.id)
  const order = blueprint.acts.flatMap((act) => {
    const list = blueprint.scenes.filter((s) => s.actId === act.id)
    list.sort((a, b) => (a.sourceRef?.chapter ?? 0) - (b.sourceRef?.chapter ?? 0))
    return list
  })
  const scenes = order.length === blueprint.scenes.length ? order : blueprint.scenes
  const nextOf = new Map<string, string>()
  scenes.forEach((s, i) => {
    const next = scenes[i + 1]
    if (next) nextOf.set(s.id, next.id)
  })

  const todo = scenes.filter((s) => !wanted || wanted.has(s.id))
  const roster = characters.map((c) => ({ id: c.id, name: c.name, role: c.role, title: c.title }))
  let written = 0
  let fallback = 0

  /* 已经写过选项的场景直接从断点取回：一整个钟头的调用不该白烧 */
  const cache = options.cache
  if (cache) {
    let reused = 0
    for (const scene of todo) {
      const saved = cache[scene.id]
      if (Array.isArray(saved) && saved.length) {
        scene.branches = saved
        written += saved.length
        reused += 1
      }
    }
    if (reused) runner.log('levelwright', 'info', `${reused} 场选项复用上次的结果，没有重新调用模型`)
  }
  const pending = todo.filter((s) => !(s.branches.length > 0 && cache?.[s.id]))

  await pMap(
    pending,
    Math.max(1, Math.min(4, options.concurrency * 2)),
    async (scene) => {
      if (options.signal?.aborted) return
      const nextId = nextOf.get(scene.id)
      /* 选项文案要说出「往哪儿去」，所以目标场景的名字得一起给过去。
         只给 id 的话，写出来的句子就成了「往去」。 */
      const titleOf = (id?: string): string => blueprint.scenes.find((s) => s.id === id)?.title ?? ''
      const altId = targets.find((t) => t && t !== scene.id && t !== nextId)
      const task = {
        task: 'sceneBranches',
        scene: {
          id: scene.id,
          title: scene.title,
          summary: scene.summary,
          objective: scene.objective,
          atmosphere: scene.atmosphere,
          participants: scene.participants,
          mustEvents: scene.mustEvents,
          locationName: locations.find((l) => l.id === scene.locationId)?.name ?? scene.title,
          passage: scene.passage.slice(0, 4),
        },
        targets,
        ...(nextId ? { nextId, nextTitle: titleOf(nextId) } : {}),
        ...(altId ? { alternateId: altId, alternateTitle: titleOf(altId) } : {}),
        evidence: scene.sourceRef?.excerpt ?? '',
        characters: roster,
        stats: blueprint.systems.stats.map((s) => s.key),
      }
      try {
        const res = await askJson({
          backend,
          agent: 'levelwright',
          system: agentSystem('levelwright'),
          user: JSON.stringify(task),
          coerce: (v) =>
            coerceSceneBranches(v, {
              sceneId: scene.id,
              targets,
              ...(nextId ? { nextId } : {}),
            }) as Branch[] | null,
          retries: 1,
          ...(options.signal ? { signal: options.signal } : {}),
        })
        options.spend(res.trace)
        const list = res.value
        scene.branches = list
        written += list.length
        options.onScene?.(scene.id, list)
      } catch (err) {
        if (options.signal?.aborted) throw err
        /* 写不出选项不是致命错误：出口还在，合成一条就能往下走 */
        const synth: Branch[] = scene.exits.slice(0, 3).map((e, k) => ({
          id: `br_${scene.id}_${k + 1}`,
          text: e.label,
          intent: '顺着原典往下走',
          kind: 'canon' as const,
          to: e.to,
          by: 'levelwright' as const,
          evidence: '由这一场的出口合成：模型没给出可用的选项',
        }))
        scene.branches = synth
        fallback += 1
        /* 合成的出口也存下来：否则重来时这一场又会再失败一次 */
        options.onScene?.(scene.id, synth)
        const msg = err instanceof Error ? err.message.slice(0, 70) : '未知错误'
        runner.log('levelwright', 'warn', `「${scene.title}」的选项没写出来（${msg}），先用出口合成 ${synth.length} 条`)
      }
    },
  )

  runner.log(
    'levelwright',
    'info',
    `${todo.length} 场写好了选项：${written} 条${fallback ? `，其中 ${fallback} 场是用出口合成的` : ''}`,
  )
  return { scenes: todo.length, branches: written, fallback }
}

/* ─────────────────────── 按角色分档的模型 ─────────────────────── */

/**
 * 给全局后端挂上「这个角色该用哪个后端」。
 *
 * 挂在这里而不是每个 askJson 调用处：十几个智能体、几十处调用，
 * 一处一处改既容易漏，也会让每个调用点都多一堆无关代码。
 *
 * 同一卷里同一个角色的模型会被反复解析，这里顺手记住上一次的结果，
 * 免得每一步都去问一遍 provider 目录。
 */
function attachRoleModels(
  backend: Backend,
  settings: Settings,
  log: (agent: string, level: CompileLogEntry['level'], text: string) => void,
): void {
  const roleModels = settings.roleModels
  if (!roleModels || !Object.keys(roleModels).length) return

  const cache = new Map<string, Promise<Backend | undefined>>()
  const notes = new Set<string>()

  backend.forRole = async (agent: string) => {
    if (!roleModels[agent]) return undefined
    let pending = cache.get(agent)
    if (!pending) {
      pending = backendForRole(agent, backend, settings).then((res) => {
        if (res.fallbackNote && !notes.has(res.fallbackNote)) {
          notes.add(res.fallbackNote)
          log('compiler', 'warn', res.fallbackNote)
        }
        return res.backend === backend ? undefined : res.backend
      })
      cache.set(agent, pending)
    }
    return pending
  }

  /* 一次性把「哪些角色用了别的模型」说清楚：不然用户只能从账单里发现 */
  const lines = Object.entries(roleModels)
    .map(([agent, rm]) => `${AGENT_NAMES[agent] ?? agent}→${rm.model ?? settings.model}`)
    .sort()
  if (lines.length) log('compiler', 'info', `按角色分档的模型：${lines.join('，')}`)
}

/* ─────────────────────────────── 首次编译 ─────────────────────────────── */

export interface CompileOptions {
  meta: ProjectMeta
  text: string
  settings: Settings
  emit: (event: CompileEvent) => void
  signal?: AbortSignal
  /** 演示模式：跳过真实网络调用的等待动画（本地引擎本来就是即时的） */
  onProgress?: (progress: number, label: string) => void
  /** 本次只编到第几章（含）。不填就编全书。 */
  chapters?: number
}

export async function runCompile(options: CompileOptions): Promise<ProjectMeta> {
  const { meta, emit, signal } = options
  /* 每一步跑完都把「用什么配方跑的」记下来：改了提示词或换了模型重跑某一步时，
     编辑器里能一眼看出前后两版是谁写的。 */
  const stamps: Record<string, StepStamp> = {}
  const stampRecipe = buildRecipe(options.settings)

  /**
   * 进度落盘。
   *
   * 编译是 SSE：页面一关、或者服务一重启，进程里那点进度就全没了，
   * 用户回来只能看到一句「编译中」，不知道自己那几十分钟花到了哪。
   * 所以每一步的状态变化都顺手写进 meta.json——刷新页面能接着看，
   * 断点续编时也能一眼看出「上次编到哪一步」。
   */
  let runnerRef: Runner | null = null
  const persistProgress = (detail?: string) => {
    const r = runnerRef
    if (!r) return
    const current = readMeta(meta.id)
    if (!current) return
    const running = r.state.steps.find((s) => s.status === 'running')
    try {
      if (current.status === 'ready') {
        /*
         * 装订那一步（见本文件「9. 装订」）自己先把 meta 写成 ready，
         * 等 runner 随后发出「assemble 完成」时 status 已经是 ready 了。
         * 这里若照旧直接 return，meta.json 里的 steps 就永远停在 assemble=running，
         * 刷新页面看到的是「编完了，但最后一步还在转」。
         * ready 之后只剩收尾，所以只把 steps 补齐，progress / stage 不再动。
         */
        writeMeta({ ...current, steps: r.state.steps.map((s) => ({ ...s })) })
        return
      }
      writeMeta({
        ...current,
        progress: r.state.progress,
        ...(running ? { stage: detail ? `${running.label} · ${detail}` : running.label } : {}),
        steps: r.state.steps.map((s) => ({ ...s })),
        updatedAt: nowIso(),
      })
    } catch {
      /* 进度写不进去不该让编译挂掉 */
    }
  }
  const emitWithProgress = (event: CompileEvent) => {
    emit(event)
    if (event.type === 'step') persistProgress()
  }

  const runner = makeRunner(STEPS, emitWithProgress, options.onProgress, (id) => {
    const def = STEPS.find((s) => s.id === id)
    stamps[id] = {
      at: Date.now(),
      agent: def?.agent ?? 'compiler',
      provider: options.settings.provider,
      model: options.settings.model,
      temperature: options.settings.temperature,
      prompt: stampRecipe.prompts[def?.agent ?? ''] ?? '',
    }
  })
  runnerRef = runner
  const { log, step, artifact } = runner
  let spentTokens = 0
  const spend = (trace: { tokens?: number }) => {
    spentTokens += trace.tokens ?? 0
  }
  const rnd = () => Math.floor(Math.random() * 360)

  /* ── 0. 摄入 ── */
  const raw = options.text.trim()
  await step('ingest', 'splitter', async () => {
    const cjk = raw.replace(/\s+/g, '').length
    log('splitter', 'info', `原文 ${cjk} 字，${paragraphs(raw).length} 个自然段`)
    return cjk
  })

  /* ── 1. 章节 ── */
  const allChapters = await step('chapters', 'splitter', async () => {
    const out = splitNovel(raw)
    log('splitter', 'info', `切分为 ${out.length} 章：${out.map((c) => c.title).join(' / ')}`)
    return out
  })

  const totalChapters = allChapters.length
  const limit = typeof options.chapters === 'number' && options.chapters > 0 ? Math.min(totalChapters, Math.floor(options.chapters)) : totalChapters
  const chapters = takeChapters(allChapters, 1, limit)
  const coverage: ChapterCoverage = { from: 1, to: limit, total: totalChapters }
  if (limit < totalChapters) {
    log('splitter', 'info', `这次只编前 ${limit} 章（全书 ${totalChapters} 章）。剩下的以后可以「续编」接上，已经读过的正文不会被改动。`)
  }
  artifact('chapter-plan', chapters.map((c) => `${c.index}. ${c.title}（${c.text.length} 字）`).join('\n'))

  const scopeText = chapters.map((c) => c.text).join('\n\n')
  const analysis = analyzeNovel(scopeText)
  const opening = openingExcerpt(chapters, 900)
  const genres = analysis.genres.slice(0, 3)

  const backend = await makeBackend(options.settings)
  log('compiler', 'info', `接入模型：${backend.label}`)
  attachRoleModels(backend, options.settings, log)
  if (backend.profile) {
    const p = backend.profile
    log(
      'compiler',
      'info',
      `输出预算：单次最多 ${p.maxTokens.toLocaleString()} tokens · 上下文 ${p.contextWindow.toLocaleString()}${
        p.effort && p.effort !== 'off' ? ` · 思考强度 ${p.effort}` : ''
      }`,
    )
  }
  const tuning = levelTuning(options.settings)

  const base = {
    title: meta.title,
    author: meta.author,
    chapters: chapterPayload(chapters),
    analysis: compactAnalysis(analysis),
  }

  /* 断点：换书、换范围、改章节数、换模型、改提示词都会让指纹变掉，旧断点自然失效 */
  const fingerprint = fingerprintOf(raw, limit)
  const recipe = buildRecipe(options.settings)
  const recipeKey = recipeKeyOf(recipe)
  const saved = readCheckpoint(meta.id, fingerprint, recipeKey)
  const stale = saved ? null : staleRecipeCheckpoint(meta.id, fingerprint)
  const cp: Checkpoint = saved ?? newCheckpoint(fingerprint, limit, recipe)
  if (stale) {
    const diff = stale.recipe ? recipeDiff(stale.recipe, recipe) : []
    log(
      'compiler',
      'warn',
      `这次不能接上次的断点：配方变了${diff.length ? `（${diff.join('；')}）` : ''}。换过模型或提示词，前后半本就不是同一套写法——从头编，整本才一致。`,
    )
  }
  const reused = checkpointSteps(saved)
  if (reused.length) {
    emit({ type: 'resume', reused, savedChars: reused.length })
    log('compiler', 'info', `接上次的断点继续：${reused.map((k) => STEP_LABELS[k] ?? k).join('、')} 已编好，直接复用，不再重跑`)
  }
  const saveCp = () => {
    cp.savedAt = new Date().toISOString()
    try {
      writeCheckpoint(meta.id, cp)
    } catch {
      /* 断点写不进去不该让编译挂掉 */
    }
  }

  /**
   * 后段步骤的断点：这些步骤不改结构，只是往已有结构上补东西（分镜、归因、
   * 段内选择点、支线、变体）。重跑时直接拿上次的结果，不必再烧一遍 token。
   *
   * `key` 用步骤 id：同一份原文 + 同一份配方，这一步的输入就是确定的。
   */
  const remember = async <T,>(key: string, fn: () => Promise<T>): Promise<T> => {
    const cached = cp.later?.[key] as T | undefined
    if (cached !== undefined && cached !== null) {
      log('compiler', 'info', `复用上次的「${STEP_LABELS[key] ?? key}」结果，不再重跑这一步`)
      return cached
    }
    const out = await fn()
    cp.later = { ...(cp.later ?? {}), [key]: out }
    saveCp()
    return out
  }

  /* ── 2. 总控：定调 ── */
  const metaOut: MetaOut = await step('tone', 'compiler', async () => {
    if (cp.tone) {
      log('compiler', 'info', `复用上次判定的基调：${cp.tone.genre.join(' / ')} · ${cp.tone.tone}`)
      return cp.tone
    }
    try {
      const res = await askJson<MetaOut>({
        backend,
        agent: 'compiler',
        system: agentSystem('compiler'),
        user: JSON.stringify({ task: 'compiler', ...base, excerpt: opening }),
        coerce: (v) => coerceMeta(v),
        retries: 1,
        ...(signal ? { signal } : {}),
      })
      spend(res.trace)
      log('compiler', 'info', `判定：${res.value.genre.join(' / ')} · ${res.value.tone}`)
      log('compiler', 'artifact', `一句话：${res.value.logline}`)
      cp.tone = res.value
      saveCp()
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
    if (cp.world) {
      log('worldsmith', 'info', `复用上次搭好的世界：${cp.world.world.name} · ${cp.world.world.factions.length} 方势力`)
      artifact('world', `${cp.world.world.name}\n${cp.world.world.synopsis}`)
      return cp.world
    }
    const res = await askJsonShrink<WorldOut>({
      backend,
      agent: 'worldsmith',
      system: agentSystem('worldsmith'),
      build: (scale) => JSON.stringify({
        task: 'world',
        ...base,
        genre: metaOut.genre,
        tone: metaOut.tone,
        themes: metaOut.themes,
        excerpt: opening,
        ...(scale < 1
          ? { brevity: `输出预算紧张：地理 2 处、势力 2 方、规矩 2 条、冲突 1 桩即可，每条 desc 不超过 40 字。` }
          : {}),
      }),
      coerce: (v) => coerceWorld(v),
      ...(signal ? { signal } : {}),
      onShrink: (_s, why) => log('worldsmith', 'warn', `输出被截断（${why.slice(0, 60)}），改成更小的世界再问一次`),
    })
    spend(res.trace)
    log('worldsmith', 'info', `${res.value.world.name} · ${res.value.world.factions.length} 方势力 · ${res.value.world.rules.length} 条规矩`)
    artifact('world', `${res.value.world.name}\n${res.value.world.synopsis}`)
    cp.world = res.value
    saveCp()
    return res.value
  })

  /* ── 4. 人物 ── */
  const characters: Character[] = await step('cast', 'castforge', async () => {
    if (cp.cast?.length) {
      log('castforge', 'info', `复用上次铸好的人物：${cp.cast.map((c) => c.name).join('、')}`)
      artifact('cast', cp.cast.map((c) => `${c.name}（${c.title}）— ${c.motivation}`).join('\n'))
      return cp.cast
    }
    const res = await askJsonShrink<Character[]>({
      backend,
      agent: 'castforge',
      system: agentSystem('castforge'),
      build: (scale) => JSON.stringify({
        task: 'cast',
        ...base,
        tone: metaOut.tone,
        world: { name: worldOut.world.name, era: worldOut.world.era, factions: worldOut.world.factions },
        mustInclude: analysis.names.slice(0, 8).map((x) => x.name),
        ...(scale < 1
          ? { brevity: '输出预算紧张：只写 3 个人（1 位主角 + 2 位关键人物），每个字段都短，secret 一句话说完。' }
          : {}),
      }),
      coerce: (v) => coerceCast(v, analysis.names.slice(0, 6).map((x) => x.name)),
      ...(signal ? { signal } : {}),
      onShrink: (_s, why) => log('castforge', 'warn', `输出被截断（${why.slice(0, 60)}），先铸 3 个人，剩下的续编再补`),
    })
    spend(res.trace)
    log('castforge', 'info', `铸造 ${res.value.length} 人：${res.value.map((c) => c.name).join('、')}`)
    artifact('cast', res.value.map((c) => `${c.name}（${c.title}）— ${c.motivation}`).join('\n'))
    cp.cast = res.value
    saveCp()
    return res.value
  })

  /* ── 5. 主角 ──
     为什么放在地图之前：主角只依赖人物表，不依赖关卡。
     关卡之后再跑也能拿到场景 id，但那会逼着我们把「谁值得扮演」
     和「这一场有什么选项」混在一次调用里，两边都做不深。 */
  const avatars: Avatar[] = await step('avatar', 'avatarmaker', async () => {
    if (cp.avatars?.length) {
      log('avatarmaker', 'info', `复用上次铸好的主角：${cp.avatars.map((a) => a.id).join('、')}`)
      artifact('avatar', cp.avatars.map((a) => `${a.id} → ${a.characterId}：${a.situation}`).join('\n'))
      return cp.avatars
    }
    const res = await askJsonShrink<Avatar[]>({
      backend,
      agent: 'avatarmaker',
      system: agentSystem('avatarmaker'),
      build: (scale) => JSON.stringify({
        task: 'avatar',
        ...base,
        genre: metaOut.genre,
        tone: metaOut.tone,
        world: { name: worldOut.world.name, era: worldOut.world.era },
        characters,
        items: worldOut.items,
        stats: DEFAULT_STATS,
        clocks: DEFAULT_CLOCKS,
        ...(scale < 1
          ? { brevity: '输出预算紧张：只铸 2 个主角（选最值得扮演的两人），每人 2 项能力，每个字段都短。' }
          : {}),
      }),
      coerce: (v) =>
        coerceAvatars(v, {
          characters,
          items: worldOut.items,
          statKeys: DEFAULT_STATS.map((s) => s.key),
          clockKeys: DEFAULT_CLOCKS.map((c) => c.key),
        }),
      ...(signal ? { signal } : {}),
      onShrink: (_s, why) => log('avatarmaker', 'warn', `输出被截断（${why.slice(0, 60)}），先铸 2 个主角`),
    })
    spend(res.trace)
    const byId = new Map(characters.map((c) => [c.id, c]))
    log('avatarmaker', 'info', `铸出 ${res.value.length} 个可扮演的人，共 ${res.value.reduce((n, a) => n + a.talents.length, 0)} 项能力`)
    for (const a of res.value) {
      const who = byId.get(a.characterId)
      log('avatarmaker', 'info', `　${who?.name ?? a.characterId}：${a.situation}（${a.talents.map((t) => t.name).join(' / ')}）`)
    }
    artifact(
      'avatar',
      res.value
        .map((a) => `${byId.get(a.characterId)?.name ?? a.characterId}\n　处境：${a.situation}\n　非要走不可：${a.drive}\n　能力：${a.talents.map((t) => `${t.name}——${t.blurb}`).join('；')}`)
        .join('\n\n'),
    )
    cp.avatars = res.value
    saveCp()
    return res.value
  })

  /* ── 6. 地图 ── */
  const locations: GameLocation[] = await step('plot', 'cartographer', async () => {
    if (cp.plot?.length) {
      log('cartographer', 'info', `复用上次画好的地图：${cp.plot.length} 个地点`)
      artifact('map', cp.plot.map((l) => `${l.name}（危险 ${l.danger}）→ ${l.connections.join('、') || '死路'}`).join('\n'))
      return cp.plot
    }
    const res = await askJsonShrink<GameLocation[]>({
      backend,
      agent: 'cartographer',
      system: agentSystem('cartographer'),
      build: (scale) => JSON.stringify({
        task: 'cartographer',
        ...base,
        world: { name: worldOut.world.name, geography: worldOut.world.geography },
        places: analysis.places.slice(0, 8).map((x) => x.name),
        ...(scale < 1 ? { brevity: '输出预算紧张：只画 3 个地点，desc 与 atmosphere 各不超过 30 字。' } : {}),
      }),
      coerce: (v) => coerceMap(v),
      ...(signal ? { signal } : {}),
      onShrink: (_s, why) => log('cartographer', 'warn', `输出被截断（${why.slice(0, 60)}），先画 3 个关键地点`),
    })
    spend(res.trace)
    log('cartographer', 'info', `${res.value.length} 个地点，${res.value.reduce((n, l) => n + l.connections.length, 0)} 条通路`)
    artifact('map', res.value.map((l) => `${l.name}（危险 ${l.danger}）→ ${l.connections.join('、') || '死路'}`).join('\n'))
    cp.plot = res.value
    saveCp()
    return res.value
  })

  /* ── 6. 关卡 ──
     一次让模型写 12 场，输出窗口会被思维链吃穿（实测 stop=length）。
     所以 6 章一卷、最多 6 场；某一卷失败就把它对半劈开重来。 */
  const level = await step('level', 'levelwright', async () => {
    cp.level = cp.level ?? {}
    const batchTotal = Math.max(1, Math.ceil(chapters.length / tuning.chaptersPerBatch))
    const merged = await planLevel({
      chapters,
      chapterOffset: 0,
      totalChapters: limit,
      idBase: '',
      batchCount: batchTotal,
      batchIndex: 1,
      title: meta.title,
      author: meta.author,
      backend,
      analysis,
      genre: metaOut.genre,
      tone: metaOut.tone,
      world: worldOut.world,
      characters,
      locations,
      runner,
      ...(signal ? { signal } : {}),
      spend,
      tuning,
      cache: cp.level,
      onSlice: (key, value) => {
        cp.level![key] = value
        saveCp()
        /* 这一步要跑十几二十分钟，中间一个字都不写的话，用户关掉页面就再也看不出编到哪了 */
        persistProgress(`已编好 ${Object.keys(cp.level ?? {}).length} / ${batchTotal} 卷`)
      },
    })
    chainCanon(merged)
    log('levelwright', 'info', `${merged.acts.length} 幕 / ${merged.scenes.length} 场 / ${merged.endings.length} 个结局`)
    artifact('level', merged.scenes.map((s) => `[${s.actId}] ${s.title} — ${s.objective}`).join('\n'))
    return merged
  })

  /* ── 6b. 逐场选项 ──
     大纲定完之后，一场一场写选项：每场都能拿到「可以从这一场去哪几场」的显式清单，
     所以写不出悬空目标；canon 由代码收口，保证恰好一条。 */
  const blueprint0: Blueprint = {
    acts: level.acts,
    scenes: level.scenes,
    endings: level.endings,
    systems: level.systems,
    opening: level.opening,
    victory: level.victory,
    defeat: level.defeat,
    avatars,
  }
  await step('options', 'levelwright', async () => {
    /* 逐场选项也走断点：每写完一场就落盘，中途断了不必重写几百场 */
    cp.branches = cp.branches ?? {}
    const branchSaver = makeSaver(saveCp)
    const res = await planOptions({
      blueprint: blueprint0,
      locations,
      characters,
      backend,
      runner,
      ...(signal ? { signal } : {}),
      spend,
      concurrency: tuning.concurrency,
      cache: cp.branches,
      onScene: (sceneId, branches) => {
        cp.branches![sceneId] = branches
        branchSaver.touch()
        persistProgress(`已写 ${Object.keys(cp.branches ?? {}).length} / ${blueprint0.scenes.length} 场的选项`)
      },
    })
    /* 整步跑完强制落一次：节流器里可能还压着最后几场 */
    branchSaver.flush()
    chainCanon(blueprint0)
    log(
      'levelwright',
      'info',
      `选项 ${res.branches} 条，覆盖 ${res.scenes} 场${res.fallback ? `（${res.fallback} 场用出口兜底）` : ''}`,
    )
    artifact(
      'options',
      blueprint0.scenes
        .slice(0, 8)
        .map((s) => `【${s.title}】${s.branches.map((b) => `${b.kind}:${b.text}`).join(' / ')}`)
        .join('\n'),
    )
    return res
  })

  /* ── 7. 装订原文 ── */
  const blueprint: Blueprint = blueprint0
  await step('passage', 'levelwright', async () => {
    const stats = attachPassages(blueprint, chapters, characters)
    log('levelwright', 'info', `把 ${stats.paragraphs} 段原文装进 ${stats.scenes} 场，抽出 ${stats.lines} 句原文对白`)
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

  /* ── 7c. 卷宗官：按卷补齐名册，写下这一卷的账本 ──
     世界与人物最初只抽了全书的一小部分章节来定，却要覆盖整本书：后面才出场的人
     在选项里就没有身份。这里按卷滚动补齐，名册跟着故事一起长。
     放在 passage 之后：要按真实的章节范围分卷，才能知道「这一卷」是哪几章。 */
  await step('roster', 'rosterkeeper', async () => {
    const knownNames = characters.map((c) => c.name)
    const knownPlaces = locations.map((l) => l.name)
    const usedLocationIds = locations.map((l) => l.id)
    const ledger: NonNullable<Blueprint['ledger']> = []
    let addedChars = 0
    let addedPlaces = 0
    /* 分卷：按 tuning.chaptersPerBatch 切，与关卡的分批粒度一致 */
    const size = Math.max(1, tuning.chaptersPerBatch)
    const total = chapters.length
    let failed = 0

    /**
     * 一卷一卷问，但几卷同时问。
     *
     * 原来是纯粹串行：一百章十七卷，每卷一次模型调用，赶上一次慢调用就是十几分钟，
     * 而且中间还要被前卷补出来的名字挡着。名册这件事各卷之间没有依赖
     * （新名字只是「别重复造人」的提示，重复了后面去重也来得及），所以并发是安全的。
     *
     * 并发度比关卡低一档：名册的 prompt 里塞着一整卷原文，是最占带宽的一类调用。
     */
    const spans: Array<{ from: number; to: number }> = []
    for (let from = 0; from < total; from += size) {
      spans.push({ from, to: Math.min(total, from + size) })
    }
    const pending = new Map(spans.map((s) => [`${s.from}-${s.to}`, s]))
    const rosterConcurrency = Math.max(1, Math.min(3, tuning.concurrency + 1))

    await pMap(spans, rosterConcurrency, async ({ from, to }) => {
      if (signal?.aborted) throw new Error('已取消')
      const slice = chapters.slice(from, to)
      try {
        const res = await askJson<RosterOut | null>({
          backend,
          agent: 'rosterkeeper',
          system: agentSystem('rosterkeeper'),
          user: JSON.stringify({
            task: 'roster',
            ...base,
            fromChapter: from + 1,
            toChapter: to,
            knownNames,
            knownPlaces,
            region: locations[0]?.region ?? '',
            chapters: chapterPayload(slice, 1200, slice.length),
          }),
          coerce: (v) =>
            coerceRoster(v, {
              knownNames,
              knownPlaces,
              from: from + 1,
              to,
              usedLocationIds,
            }),
          retries: 1,
          ...(signal ? { signal } : {}),
        })
        spend(res.trace)
        const out = res.value
        if (!out || 'details' in out) throw new Error('这一卷的名册说不出个所以然')
        /* 并发写共享数组：Node 是单线程，push 之间不会被打断，但 id/名字要去重 */
        for (const c of out.characters) {
          if (characters.some((x) => x.name === c.name)) continue
          characters.push(c)
          knownNames.push(c.name)
          addedChars += 1
        }
        for (const l of out.locations) {
          if (locations.some((x) => x.name === l.name)) continue
          if (usedLocationIds.includes(l.id)) l.id = `${l.id}_${locations.length}`
          locations.push(l)
          knownPlaces.push(l.name)
          usedLocationIds.push(l.id)
          addedPlaces += 1
        }
        ledger.push(out.ledger)
        log(
          'rosterkeeper',
          'info',
          `第 ${from + 1}–${to} 章：新出场 ${out.characters.length} 人 / ${out.locations.length} 地`,
        )
        pending.delete(`${from}-${to}`)
        persistProgress(`已读 ${spans.length - pending.size} / ${spans.length} 卷的名册`)
      } catch (err) {
        if (signal?.aborted) throw err
        failed += 1
        pending.delete(`${from}-${to}`)
        const msg = err instanceof Error ? err.message.slice(0, 70) : '未知错误'
        log('rosterkeeper', 'warn', `第 ${from + 1}–${to} 章的名册没读出来（${msg}），这一卷先用已有名册`)
      }
    })
    /* 并发完成的顺序是乱的：账本按章节顺序排好，读起来才对得上书 */
    ledger.sort((a, b) => a.from - b.from)
    blueprint.ledger = ledger
    if (addedChars || addedPlaces) {
      log('rosterkeeper', 'info', `全书名册补到 ${characters.length} 人 / ${locations.length} 地`)
      artifact(
        'roster',
        ledger
          .map((l) => `【第 ${l.from}–${l.to} 章】${l.summary}`)
          .join('\n'),
      )
    } else {
      log('rosterkeeper', 'info', '这一版没有新出场的人或地方，名册保持原样')
    }
    return { characters: addedChars, locations: addedPlaces, volumes: ledger.length, failed }
  })

  /* ── 7d. 分镜：把原文拆成旁白与台词 ── */
  await step('script', 'scriptor', async () => {
    const stats = attachScripts(blueprint, characters)
    log('scriptor', 'info', `把 ${stats.beats} 句原文拆成旁白与台词：台词 ${stats.dialogue} 句，补写 ${stats.added} 句`)
    await enrichWithScriptor({ blueprint, characters, backend, runner, signal })
    artifact('script', scriptPreview(blueprint))
    return stats
  })

  /* ── 7e. 台词归因：补上每句台词是谁说的 ──
     分镜师只认「名字 + 说话动词」这类硬证据，一本书里往往只标得出两成台词。
     剩下那些不是认不出，而是要读懂上下文——那正是模型擅长的。它只补 who，
     一个字都不改（`by: 'voicemaster'` 标出这些不来自原文的推断）。 */
  await step('voice', 'voicemaster', async () => {
    const before = voiceCoverage(blueprint)
    const res = await attributeVoices({
      blueprint,
      characters,
      backend,
      agent: 'voicemaster',
      ...(signal ? { signal } : {}),
      spend,
      log: (level, text) => log('voicemaster', level, text),
      onBatch: (done, total) => persistProgress(`已归因 ${done} / ${total} 批台词`),
    })
    const after = voiceCoverage(blueprint)
    if (res.assigned) {
      log(
        'voicemaster',
        'info',
        `补上 ${res.assigned} 句台词的说话人（${before.named}/${before.total} → ${after.named}/${after.total}）；只标人，一个字都没改`,
      )
    } else if (res.unattributed) {
      log('voicemaster', 'info', `还有 ${res.unattributed} 句台词说不出是谁讲的，就让它留白`)
    } else {
      log('voicemaster', 'info', '所有台词都已经标出了说话人')
    }
    artifact(
      'voice',
      blueprint.scenes
        .flatMap((s) => (s.script ?? []).filter((b) => b.kind === 'dialogue').slice(0, 6))
        .map((b) => `${b.who ?? '（还说不出是谁）'}：${b.text.slice(0, 28)}`)
        .join('\n'),
    )
    return { ...res, namedAfter: after.named, totalAfter: after.total }
  })

  /* ── 7f. 段内选择点：读到某一句就能选，不必等整章读完 ──
     一场两万字只给一次选择，中间全是读——那不是 AVG，那是带目录的书。
     这里在正文里挑 1-3 句让人坐不住的话，配几条只有到那一步才该出现的选项。
     锚点必须逐字来自正文，对不上就丢掉这个选择点：宁可少一个，也不凭空插一个位置。 */
  await step('checkpoints', 'levelwright', async () => {
    const targets = blueprint.scenes.map((s) => s.id)
    const order = blueprint.acts.flatMap((act) => {
      const list = blueprint.scenes.filter((s) => s.actId === act.id)
      list.sort((a, b) => (a.sourceRef?.chapter ?? 0) - (b.sourceRef?.chapter ?? 0))
      return list
    })
    const scenes = order.length === blueprint.scenes.length ? order : blueprint.scenes
    const nextOf = new Map<string, string>()
    scenes.forEach((s, i) => {
      const next = scenes[i + 1]
      if (next) nextOf.set(s.id, next.id)
    })
    let placed = 0
    let failed = 0
    await pMap(
      scenes,
      Math.max(1, tuning.concurrency * 2),
      async (scene) => {
        if (signal?.aborted) return
        if (!scene.passage.length || scene.passage.length < 2) return
        const nextId = nextOf.get(scene.id)
        try {
          const res = await askJson({
            backend,
            agent: 'levelwright',
            system: agentSystem('levelwright'),
            user: JSON.stringify({
              task: 'checkpoints',
              scene: {
                id: scene.id,
                title: scene.title,
                objective: scene.objective,
                participants: scene.participants,
                passage: scene.passage,
              },
              targets,
              ...(nextId ? { nextId } : {}),
              /* 选择点里的「先读下去」要指向本场：让读者在原来的位置接着读，
                 而不是跳过剩下的原文直接换场——那等于把原文删了一截。 */
              selfId: scene.id,
              characters: characters.map((c) => ({ id: c.id, name: c.name, role: c.role })),
            }),
            coerce: (v) =>
              coerceCheckpoints(v, {
                scene,
                targets,
                ...(nextId ? { nextId } : {}),
              }),
            retries: 1,
            ...(signal ? { signal } : {}),
          })
          spend(res.trace)
          const list = res.value
          if (Array.isArray(list) && list.length) {
            scene.checkpoints = list
            placed += list.length
          }
        } catch (err) {
          if (signal?.aborted) throw err
          failed += 1
          /* 没有段内选择点不影响主线：玩家读完这一场照样能选 */
        }
      },
    )
    if (placed) {
      log(
        'levelwright',
        'info',
        `在正文里放下 ${placed} 个段内选择点：读到那一句就能选，不必等整章读完`,
      )
      artifact(
        'checkpoints',
        scenes
          .filter((s) => s.checkpoints?.length)
          .slice(0, 8)
          .map((s) => `【${s.title}】${(s.checkpoints ?? []).map((c) => `第 ${c.para + 1} 段后「${c.anchor.slice(0, 14)}…」`).join(' / ')}`)
          .join('\n'),
      )
    } else {
      log('levelwright', 'warn', failed ? '这一版没有放下段内选择点：读到段落末尾再选' : '这一版的场景篇幅短，不需要段内选择点')
    }
    return { placed, failed }
  })

  /* ── 7d. 人物支线：给每个主角织出只有他才走得到的那几步 ──
     必须放在关卡之后（要知道有哪些场、哪些分支已经存在），
     放在分镜之后也行——它只改 branches，不碰 passage 与 script。 */
  await step('threads', 'threadweaver', async () => {
    if (!avatars.length) {
      log('threadweaver', 'info', '这本书没有铸出可扮演的主角，跳过专属支线')
      return { woven: 0, scenes: 0, note: '跳过' }
    }
    const existingText = new Set(
      blueprint.scenes.flatMap((s) => s.branches.map((b) => b.text.replace(/\s+/g, ''))),
    )
    const res = await askJsonShrink<ThreadResult | null>({
      backend,
      agent: 'threadweaver',
      system: agentSystem('threadweaver'),
      build: (scale) => JSON.stringify({
        task: 'threads',
        ...base,
        genre: metaOut.genre,
        tone: metaOut.tone,
        avatars: avatars.map((a) => ({
          id: a.id,
          characterId: a.characterId,
          name: characters.find((c) => c.id === a.characterId)?.name ?? '',
          drive: a.drive,
          talents: a.talents.map((t) => ({ id: t.id, name: t.name, blurb: t.blurb })),
        })),
        characters: characters.map((c) => ({ id: c.id, name: c.name, role: c.role, title: c.title })),
        scenes: blueprint.scenes.map((s) => ({
          id: s.id,
          title: s.title,
          objective: s.objective,
          participants: s.participants,
          branches: s.branches.map((b) => ({ id: b.id, text: b.text, kind: b.kind, to: b.to })),
        })),
        stats: blueprint.systems.stats,
        clocks: blueprint.systems.clocks,
        ...(scale < 1
          ? { brevity: '输出预算紧张：只挑 3 场、每个主角各 1 条，每条一句话。' }
          : {}),
      }),
      coerce: (v) =>
        coerceThreads(v, {
          characters,
          items: worldOut.items,
          statKeys: blueprint.systems.stats.map((s) => s.key),
          clockKeys: blueprint.systems.clocks.map((c) => c.key),
          sceneIds: blueprint.scenes.map((s) => s.id),
          branchIds: blueprint.scenes.flatMap((s) => s.branches.map((b) => b.id)),
          avatarIds: avatars.map((a) => a.id),
          existingText,
        }),
      ...(signal ? { signal } : {}),
      onShrink: (_s, why) => log('threadweaver', 'warn', `输出被截断（${why.slice(0, 60)}），先织 3 场`),
    })

    /* 本地引擎与「模型没织出可用支线」都会走到这里：不让它变成一个空步骤。
       织不出来不是错误——玩家照样能玩，只是少了「只有我走得到」的那几步。 */
    const woven = res.value ?? { threads: [], note: '这一轮没有织出可用的专属支线' }
    spend(res.trace)
    let count = 0
    for (const t of woven.threads) {
      const scene = blueprint.scenes.find((s) => s.id === t.sceneId)
      if (!scene) continue
      scene.branches.push(...t.branches)
      count += t.branches.length
    }
    /* 补齐：模型很容易漏掉某一个主角（它没有偏心，只是没数清人数），
       也可能忘了给能力织路。这里按数据本身补，不靠模型再想一遍——
       「挑主角」如果挑到沈砚就只有干看着，那不是设计取舍，那是洞。 */
    const filled = fillThreads(blueprint, avatars)
    count += filled
    if (filled) log('threadweaver', 'info', `补齐 ${filled} 条专属支线（有的主角被漏掉了）`)
    if (count) {
      log('threadweaver', 'info', `织出 ${count} 条专属支线，分布在 ${woven.threads.length} 场：只有对应的人看得见`)
      artifact(
        'threads',
        woven.threads
          .map((t) => {
            const scene = blueprint.scenes.find((s) => s.id === t.sceneId)
            return `【${scene?.title ?? t.sceneId}】${t.branches.map((b) => `${b.text}（${b.requires?.avatar ?? b.requires?.talent}）`).join(' / ')}`
          })
          .join('\n'),
      )
    } else {
      log('threadweaver', 'warn', woven.note || '没能织出专属支线，其余部分不受影响')
    }
    return { woven: count, scenes: woven.threads.length, note: woven.note }
  })

  /* ── 7e. 原文变体：换个身份、换项能力、换条来路，同一页该读出什么差别 ──
     必须放在 threads 之后：变体的条件要引用真实存在的 avatar / talent / branch id，
     而这个清单要到支线织完才算定型。这一步只往 scenes[].variants 里写替换对，
     不改 passage——所以没命中变体的玩家读到的仍是一个字没动的原文。 */
  await step('variant', 'variantor', async () => {
    if (!avatars.length) {
      log('variantor', 'info', '这本书没有可选主角，原文只有一种读法')
      return { variants: 0, edits: 0 }
    }
    /* 变体是加法：它失败不该把整本书带走。走到这一步时关卡、原文、分镜、支线都已经编好，
       最坏的结果是「这一版的正文和原文逐字相同」——那仍然是一本可以玩完的书。
       所以这一步自己吞掉错误，只在日志里说清楚为什么没有变体。 */
    let res: Awaited<ReturnType<typeof designVariants>>
    try {
      res = await designVariants({
        blueprint,
        avatars,
        backend,
        ...(signal ? { signal } : {}),
        limit: 24,
      })
    } catch (err) {
      if (signal?.aborted) throw err
      const message = err instanceof Error ? err.message : String(err)
      log('variantor', 'warn', `原文变体这一步没跑完（${message}），这一版正文与原文逐字相同`)
      return { variants: 0, edits: 0 }
    }
    if (res.variants) {
      log(
        'variantor',
        'info',
        `同一页看出 ${res.variants} 种读法：${res.scenes} 场各多了一版，共 ${res.edits} 处替换`,
      )
      artifact(
        'variant',
        blueprint.scenes
          .filter((s) => s.variants?.length)
          .slice(0, 6)
          .map((s) => {
            const lines = (s.variants ?? []).map((v) => {
              const who = v.when.avatar
                ? characters.find((c) => (avatars.find((a) => a.id === v.when.avatar)?.characterId ?? '') === c.id)?.name ??
                  v.when.avatar
                : v.when.talent ?? v.when.branch ?? '有条件'
              return `  · ${who}：${v.why ?? v.edits[0]?.to?.slice(0, 30) ?? ''}`
            })
            return `【${s.title}】\n${lines.join('\n')}`
          })
          .join('\n\n'),
      )
    } else {
      log('variantor', 'info', res.note || '没有哪一页值得区分身份，正文保持原样')
    }
    return { variants: res.variants, edits: res.edits }
  })

  /* ── 8. 结构体检 ──
     这一步以前只把问题写进日志：死路、悬空、没有依据的选项，编完之后没人管。
     现在换成一个纯代码的体检器，问题会**落进蓝图**（`blueprint.audit`），
     在编辑器里变成一份待办清单——能点进去、能改掉、能复查。
     模型（因果校验官）只作为补充意见：它看的是语义，代码看的是结构。 */
  await step('audit', 'arbiter', async () => {
    /*
     * 体检之前先收掉「章末选项指向本场」这类死选项。
     *
     * 它是智能体写选项时最常犯的错：玩家选完只会再看到同一组选项。
     * 不收的话，体检会把它们一条条列进待办，作者只能手工改几百条；
     * 而它们的正确写法是唯一的（接到主线下一场），交给代码改就行。
     * 用户在编辑器里亲手写的分支（by='author'）不动。
     */
    const looped = repairSelfLoops(blueprint)
    if (looped) {
      log('compiler', 'info', `收掉了 ${looped} 条「指向本场」的章末选项：已改成接到主线的下一场（原来的写法玩家选了只会原地打转）`)
    }
    const report = auditBlueprint(blueprint, { characters } as WorldBible)
    blueprint.audit = report
    const errors = report.issues.filter((i) => i.severity === 'error')
    const warns = report.issues.filter((i) => i.severity === 'warn')
    if (!report.issues.length) {
      log('arbiter', 'info', `结构体检通过：${report.rules} 条规则全部无问题`)
    } else {
      log(
        'arbiter',
        errors.length ? 'warn' : 'info',
        `结构体检：${errors.length} 处必须修、${warns.length} 处建议修（共 ${report.rules} 条规则）`,
      )
      for (const issue of report.issues.slice(0, 6)) {
        log('arbiter', issue.severity === 'error' ? 'warn' : 'info', `· ${issue.message}${issue.fix ? ` 建议：${issue.fix}` : ''}`)
      }
      artifact(
        'audit',
        report.issues
          .slice(0, 20)
          .map((i) => `[${i.severity}] ${i.code} · ${i.message}`)
          .join('\n'),
      )
    }
    /* 模型的语义意见：失败不影响成书，问题只写进日志供参考 */
    try {
      const issues = await validateBlueprint({ blueprint, backend, runner, signal, spend })
      if (issues.length) log('arbiter', 'info', `因果校验官另有 ${issues.length} 条意见（不进待办，供参考）`)
    } catch (err) {
      if (signal?.aborted) throw err
      log('arbiter', 'warn', '因果校验官这次没能给出意见，结构体检的结果不受影响')
    }
    return { issues: report.issues.length, errors: errors.length }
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
        chapters: totalChapters,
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
    blueprint.coverage = coverage
    blueprint.steps = stamps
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
        chapters: totalChapters,
        scenes: blueprint.scenes.length,
        characters: characters.length,
        turns: 0,
      },
      hasSave: false,
      coverage,
      recipe: stampRecipe,
      progress: 100,
      stage: undefined,
      resumable: false,
      ...(adaptation ? { adaptation, adaptationApplied: adaptRes.applied } : {}),
    }
    writeMeta(done)
    log('compiler', 'artifact', `蓝图已落盘：${blueprint.scenes.length} 场，${blueprint.endings.length} 结局`)
    if (limit < totalChapters) {
      log(
        'compiler',
        'info',
        `这次编到第 ${limit} 章。想继续往下读，点「续编后续章节」——只追加新的场景，前 ${limit} 章一个字都不会改。`,
      )
    }
    if (spentTokens) log('compiler', 'info', `本次编译一共用了 ${spentTokens.toLocaleString()} tokens（游玩期不会再有任何模型调用）`)
    return done
  })

  runner.finish()
  /* 整本编完，断点功成身退。下次再点编译就是真的从头开始。 */
  clearCheckpoint(meta.id)
  emit({ type: 'done', meta: finalMeta })
  return finalMeta
}

/* ─────────────────────────────── 续编 ─────────────────────────────── */

export interface ExtendOptions {
  meta: ProjectMeta
  text: string
  settings: Settings
  emit: (event: CompileEvent) => void
  signal?: AbortSignal
  /** 续编到第几章（含）。不填就编到全书末尾。 */
  chapters?: number
  onProgress?: (progress: number, label: string) => void
}

/**
 * 续编：把后面的章节接到已有蓝图末尾。
 *
 * 三条硬规则：
 * 1. 老场景的 passage / branches / script 一个字节都不重写——可能已经被编辑器改过、被玩家读过。
 * 2. 章节切分与首次编译完全一致（同一个 splitNovel），否则章号会对不上。
 * 3. 只在末尾追加新幕，并把「上一卷最后一场」的 canon 接向新场景。
 */
export async function extendCompile(options: ExtendOptions): Promise<ProjectMeta> {
  const { meta, emit, signal } = options
  /* 续编同样要把进度写进 meta：它和首次编译一样可能跑上十几分钟 */
  let runnerRef: Runner | null = null
  const persistProgress = (detail?: string) => {
    const r = runnerRef
    if (!r) return
    const current = readMeta(meta.id)
    if (!current) return
    const running = r.state.steps.find((s) => s.status === 'running')
    try {
      if (current.status === 'ready') {
        /* 与首次编译同一条纪律：装订自己把 meta 写成了 ready，
           收尾时只把 steps 补齐，否则 assemble 会永远停在 running。 */
        writeMeta({ ...current, steps: r.state.steps.map((s) => ({ ...s })) })
        return
      }
      writeMeta({
        ...current,
        progress: r.state.progress,
        ...(running ? { stage: detail ? `${running.label} · ${detail}` : running.label } : {}),
        steps: r.state.steps.map((s) => ({ ...s })),
        updatedAt: nowIso(),
      })
    } catch {
      /* 进度写不进去不该让续编挂掉 */
    }
  }
  const emitWithProgress = (event: CompileEvent) => {
    emit(event)
    if (event.type === 'step') persistProgress()
  }
  const runner = makeRunner(EXTEND_STEPS, emitWithProgress, options.onProgress)
  runnerRef = runner
  const { log, step, artifact } = runner
  let spentTokens = 0
  const spend = (trace: { tokens?: number }) => {
    spentTokens += trace.tokens ?? 0
  }

  const blueprint = readBlueprint(meta.id)
  const bible = readBible(meta.id)
  if (!blueprint || !bible) throw new Error('这本书还没有编译过，没法续编。')

  /* 续编也要能断点续跑：新章节可能有几百场，逐场写选项要一两个钟头，
     中途断了不能从头再来。指纹只认「续编到的章数」，与首次编译互不干扰。 */
  const extFingerprint = `extend|${meta.id}|${meta.stats.sourceChars}`
  const extRecipe = buildRecipe(options.settings)
  const savedExt = readExtendCheckpoint(meta.id, extFingerprint, recipeKeyOf(extRecipe))
  let extCp: Checkpoint = savedExt ?? newCheckpoint(extFingerprint, options.chapters ?? 0, extRecipe)
  const saveExtCp = () => {
    try {
      extCp.savedAt = nowIso()
      writeExtendCheckpoint(meta.id, extCp)
    } catch {
      /* 断点写不进去不该让续编挂掉 */
    }
  }
  if (savedExt) log('compiler', 'info', `接着上次的续编断点往下走（${savedExt.savedAt}）`)
  /* 续编一旦开跑就把断点建起来：哪怕第一次落盘之前就断了，也能从空断点识别出「有人在续编」 */
  if (options.chapters) extCp.chapters = options.chapters
  saveExtCp()

  const raw = options.text.trim()
  const allChapters = await step('chapters', 'splitter', async () => {
    const out = splitNovel(raw)
    log('splitter', 'info', `全书 ${out.length} 章`)
    return out
  })

  const totalChapters = allChapters.length
  const already = meta.coverage?.to ?? Math.max(0, ...blueprint.scenes.map((s) => s.sourceRef?.chapterTo ?? s.sourceRef?.chapter ?? 0))
  const limit =
    typeof options.chapters === 'number' && options.chapters > 0 ? Math.min(totalChapters, Math.floor(options.chapters)) : totalChapters
  if (limit <= already) {
    throw new Error(`已经编到第 ${already} 章了，没有新的章节可以续编。`)
  }
  const chapters = takeChapters(allChapters, already + 1, limit)
  const continuation: ChapterCoverage = { from: 1, to: limit, total: totalChapters }
  log('splitter', 'info', `续编第 ${already + 1}–${limit} 章（${chapters.length} 章），前 ${already} 章的正文与选项保持原样`)

  const scopeText = chapters.map((c) => c.text).join('\n\n')
  const analysis = analyzeNovel(scopeText)
  const backend = await makeBackend(options.settings)
  log('compiler', 'info', `接入模型：${backend.label}`)
  const tuning = levelTuning(options.settings)

  const idBase = `x${already + 1}_`
  const level = await step('level', 'levelwright', async () => {
    const merged = await planLevel({
      chapters,
      chapterOffset: already,
      totalChapters,
      idBase,
      batchCount: Math.max(1, Math.ceil(chapters.length / tuning.chaptersPerBatch)),
      batchIndex: 1,
      title: meta.title,
      author: meta.author,
      backend,
      analysis,
      genre: bible.genre,
      tone: bible.tone,
      world: bible.world,
      characters: bible.characters,
      locations: bible.locations,
      runner,
      ...(signal ? { signal } : {}),
      spend,
      tuning,
    })
    log('levelwright', 'info', `新增 ${merged.acts.length} 幕 / ${merged.scenes.length} 场`)
    artifact('level', merged.scenes.map((s) => `[${s.actId}] ${s.title} — ${s.objective}`).join('\n'))
    return merged
  })

  /* 追加：老场景原封不动，新场景接在后面 */
  const added = level.scenes
  const before = blueprint.scenes.length
  blueprint.scenes.push(...added)
  for (const act of level.acts) {
    if (!blueprint.acts.some((a) => a.id === act.id)) blueprint.acts.push(act)
  }
  const seenEnding = new Set(blueprint.endings.map((e) => e.title))
  for (const e of level.endings) {
    if (blueprint.endings.length >= 8) break
    if (seenEnding.has(e.title)) continue
    blueprint.endings.push({ ...e, id: blueprint.endings.some((x) => x.id === e.id) ? `${e.id}_x${blueprint.endings.length}` : e.id })
    seenEnding.add(e.title)
  }

  /* ── 逐场选项：只给新场景写，老场景的选项一个字都不碰 ── */
  await step('options', 'levelwright', async () => {
    /* 续编也逐场落盘：新场景同样可能几百个，断一次会烧掉一整轮 */
    extCp.branches = extCp.branches ?? {}
    const extSaver = makeSaver(saveExtCp)
    const res = await planOptions({
      blueprint,
      locations: bible.locations,
      characters: bible.characters,
      backend,
      runner,
      ...(signal ? { signal } : {}),
      spend,
      concurrency: tuning.concurrency,
      sceneIds: added.map((s) => s.id),
      cache: extCp.branches,
      onScene: (sceneId, branches) => {
        extCp.branches![sceneId] = branches
        extSaver.touch()
        persistProgress(`已写 ${Object.keys(extCp.branches ?? {}).length} / ${added.length} 场的选项`)
      },
    })
    extSaver.flush()
    log('levelwright', 'info', `新场景写了 ${res.branches} 条选项${res.fallback ? `（${res.fallback} 场用出口兜底）` : ''}`)
    artifact(
      'options',
      added.map((s) => `【${s.title}】${s.branches.map((b) => `${b.kind}:${b.text}`).join(' / ')}`).join('\n'),
    )
    return res
  })

  const addedIds = added.map((s) => s.id)
  await step('passage', 'levelwright', async () => {
    const stats = attachPassages(blueprint, chapters, bible.characters, {
      sceneIds: addedIds,
      chapterOffset: already,
    })
    log('levelwright', 'info', `把新 ${stats.paragraphs} 段原文装进 ${stats.scenes} 场，抽出 ${stats.lines} 句对白`)
    if (stats.emptyScenes.length) log('levelwright', 'warn', `这些新场次没有分到原文：${stats.emptyScenes.join('、')}`)
    artifact('passage', added.map((s) => `【${s.title}】${s.passage[0] ?? ''}`).join('\n'))
    return stats
  })

  /* 接缝：老卷末尾 → 新卷开头，以及新场景之间 */
  const joined = chainCanon(blueprint, before - 1)
  log('levelwright', 'info', `接上前文：改了 ${joined.rewired} 条老选项，新接 ${joined.linked} 条`)

  const adaptation = (meta.adaptation ?? '').trim()
  const adaptRes = await step('adapt', 'adapter', async () => {
    if (!adaptation) {
      log('adapter', 'info', '没有提出改编要求，新章节的正文也保持原文原样')
      return { applied: 0, rejected: 0, scenes: 0, note: '未改编' }
    }
    const scoped: Blueprint = {
      ...blueprint,
      scenes: blueprint.scenes.filter((s) => addedIds.includes(s.id)),
    }
    const res = await adaptPassages({ blueprint: scoped, adaptation, backend, ...(signal ? { signal } : {}) })
    if (res.applied) log('adapter', 'info', `按你的要求就地改了新章节里 ${res.applied} 处（涉及 ${res.scenes} 场）`)
    else log('adapter', 'warn', `新章节没能落地改编要求：${res.note}`)
    return res
  })

  await step('script', 'scriptor', async () => {
    const stats = attachScripts(blueprint, bible.characters)
    log('scriptor', 'info', `新场景拆出 ${stats.beats} 句：台词 ${stats.dialogue} 句，补写 ${stats.added} 句`)
    await enrichWithScriptor({ blueprint, characters: bible.characters, backend, runner, signal, sceneIds: addedIds })
    artifact('script', scriptPreview(blueprint))
    return stats
  })

  /* 新章节也要给已有的主角织专属支线，否则续编之后「只有我走得到」的路就断在旧章节里了 */
  await step('threads', 'threadweaver', async () => {
    const avatars = blueprint.avatars ?? []
    if (!avatars.length) {
      log('threadweaver', 'info', '这本书没有可扮演的主角，跳过专属支线')
      return { woven: 0, scenes: 0, note: '跳过' }
    }
    const existingText = new Set(blueprint.scenes.flatMap((s) => s.branches.map((b) => b.text.replace(/\s+/g, ''))))
    const res = await askJsonShrink<ThreadResult | null>({
      backend,
      agent: 'threadweaver',
      system: agentSystem('threadweaver'),
      build: (scale) => JSON.stringify({
        task: 'threads',
        title: meta.title,
        author: meta.author,
        genre: bible.genre,
        tone: bible.tone,
        avatars: avatars.map((a) => ({
          id: a.id,
          characterId: a.characterId,
          name: bible.characters.find((c) => c.id === a.characterId)?.name ?? '',
          drive: a.drive,
          talents: a.talents.map((t) => ({ id: t.id, name: t.name, blurb: t.blurb })),
        })),
        characters: bible.characters.map((c) => ({ id: c.id, name: c.name, role: c.role, title: c.title })),
        scenes: blueprint.scenes
          .filter((s) => addedIds.includes(s.id))
          .map((s) => ({
            id: s.id,
            title: s.title,
            objective: s.objective,
            participants: s.participants,
            branches: s.branches.map((b) => ({ id: b.id, text: b.text, kind: b.kind, to: b.to })),
          })),
        stats: blueprint.systems.stats,
        clocks: blueprint.systems.clocks,
        ...(scale < 1 ? { brevity: '输出预算紧张：只挑 3 场、每个主角各 1 条。' } : {}),
      }),
      coerce: (v) =>
        coerceThreads(v, {
          characters: bible.characters,
          items: bible.items,
          statKeys: blueprint.systems.stats.map((s) => s.key),
          clockKeys: blueprint.systems.clocks.map((c) => c.key),
          sceneIds: blueprint.scenes.map((s) => s.id),
          branchIds: blueprint.scenes.flatMap((s) => s.branches.map((b) => b.id)),
          avatarIds: avatars.map((a) => a.id),
          existingText,
        }),
      ...(signal ? { signal } : {}),
      onShrink: (_s, why) => log('threadweaver', 'warn', `输出被截断（${why.slice(0, 60)}），先织 3 场`),
    })
    const woven = res.value ?? { threads: [], note: '这一轮没有织出可用的专属支线' }
    spend(res.trace)
    let count = 0
    for (const t of woven.threads) {
      /* 续编只允许往新场景里加，老场景已经被人读过甚至改过 */
      if (!addedIds.includes(t.sceneId)) continue
      const scene = blueprint.scenes.find((s) => s.id === t.sceneId)
      if (!scene) continue
      scene.branches.push(...t.branches)
      count += t.branches.length
    }
    if (count) log('threadweaver', 'info', `新章节里织出 ${count} 条专属支线`)
    else log('threadweaver', 'warn', woven.note || '新章节没有织出专属支线，其余部分不受影响')
    return { woven: count, scenes: woven.threads.length, note: woven.note }
  })

  /* 新场景也要编排变体：否则续编之后，读者换个人走进新章节，读到的还是同一版 */
  await step('variant', 'variantor', async () => {
    const avatars = blueprint.avatars ?? []
    if (!avatars.length) {
      log('variantor', 'info', '这本书没有可选主角，原文只有一种读法')
      return { variants: 0, edits: 0 }
    }
    /* 与首次编译同一条纪律：续编是加法，变体失败不许把已经能玩的新章节判死。 */
    let res: Awaited<ReturnType<typeof designVariants>>
    try {
      res = await designVariants({
        blueprint,
        avatars,
        backend,
        ...(signal ? { signal } : {}),
        sceneIds: addedIds,
        limit: 16,
      })
    } catch (err) {
      if (signal?.aborted) throw err
      const message = err instanceof Error ? err.message : String(err)
      log('variantor', 'warn', `新场景的原文变体没跑完（${message}），这些场次的正文与原文逐字相同`)
      return { variants: 0, edits: 0 }
    }
    if (res.variants) log('variantor', 'info', `新场景多出 ${res.variants} 种读法，共 ${res.edits} 处替换`)
    else log('variantor', 'info', res.note || '新场景没有需要区分身份的地方，正文保持原样')
    return { variants: res.variants, edits: res.edits }
  })

  await step('validate', 'arbiter', async () => {
    /* 新章节里同样会有「指向本场」的章末选项；上一卷最后一场现在有了下一场，
       以前没处接的也一并收掉。 */
    const looped = repairSelfLoops(blueprint)
    if (looped) {
      log('compiler', 'info', `收掉了 ${looped} 条「指向本场」的章末选项：已改成接到主线的下一场`)
    }
    const issues = await validateBlueprint({ blueprint, backend, runner, signal, spend, only: addedIds })
    if (!issues.length) log('arbiter', 'info', '新旧接缝没有发现结构性问题')
  })

  const finalMeta = await step('assemble', 'compiler', async () => {
    blueprint.coverage = continuation
    writeBlueprint(meta.id, blueprint)
    const done: ProjectMeta = {
      ...(readMeta(meta.id) ?? meta),
      status: 'ready',
      updatedAt: nowIso(),
      stats: {
        sourceChars: meta.stats.sourceChars,
        chapters: totalChapters,
        scenes: blueprint.scenes.length,
        characters: bible.characters.length,
        turns: meta.stats.turns ?? 0,
      },
      coverage: continuation,
      progress: 100,
      stage: undefined,
      resumable: false,
      ...(adaptation ? { adaptation, adaptationApplied: (meta.adaptationApplied ?? 0) + adaptRes.applied } : {}),
    }
    writeMeta(done)
    log('compiler', 'artifact', `蓝图已更新：${blueprint.scenes.length} 场（新增 ${added.length} 场）`)
    log('compiler', 'info', `现在可以读到第 ${limit} 章了${limit < totalChapters ? `；全书共 ${totalChapters} 章` : '，全书都在里面了'}`)
    if (spentTokens) log('compiler', 'info', `本次续编用了 ${spentTokens.toLocaleString()} tokens（游玩期依旧不调用任何模型）`)
    return done
  })

  runner.finish()
  /* 续编完事也把断点清掉：下次续编是新的一段，不该复用上一段的场景选项 */
  try {
    clearExtendCheckpoint(meta.id)
  } catch {
    /* 清不掉不影响结果 */
  }
  emit({ type: 'done', meta: finalMeta })
  return finalMeta
}

/* ─────────────────────────── 编译期的小工序 ─────────────────────────── */

async function enrichWithScriptor(options: {
  blueprint: Blueprint
  characters: Character[]
  backend: Backend
  runner: Runner
  signal?: AbortSignal
  sceneIds?: string[]
}): Promise<void> {
  const { blueprint, characters, backend, runner, signal } = options
  if (backend.local || !blueprint.scenes.length) return
  const sample = options.sceneIds?.length ? options.sceneIds.slice(0, 12) : sampleScenes(blueprint, 12)
  const made = await enrichScripts({ blueprint, characters, backend, sceneIds: sample, ...(signal ? { signal } : {}) })
  if (made.added || made.omissions) {
    runner.log(
      'scriptor',
      'info',
      `分镜师看过 ${sample.length} 场，补了 ${made.added} 句过渡${made.omissions ? `，另外提了 ${made.omissions} 处想删的地方——等你在编辑器里确认，不会自动删` : ''}`,
    )
  } else {
    runner.log('scriptor', 'info', `分镜师看过 ${sample.length} 场，觉得不需要补写，也没提删除`)
  }
}

async function validateBlueprint(options: {
  blueprint: Blueprint
  backend: Backend
  runner: Runner
  signal?: AbortSignal
  spend: (trace: { tokens?: number }) => void
  only?: string[]
}): Promise<Issue[]> {
  const { blueprint, backend, runner, signal } = options
  const only = options.only?.length ? new Set(options.only) : null
  const scenes = only ? blueprint.scenes.filter((s) => only.has(s.id)) : blueprint.scenes
  const res = await askJson<Issue[]>({
    backend,
    agent: 'arbiter',
    system: agentSystem('arbiter'),
    user: JSON.stringify({
      task: 'validate',
      scenes: scenes.map((s) => ({ id: s.id, actId: s.actId, title: s.title, participants: s.participants, exits: s.exits, check: s.check })),
      endings: blueprint.endings,
    }),
    coerce: (v) => coerceIssues(v),
    retries: 1,
    ...(signal ? { signal } : {}),
  })
  options.spend(res.trace)
  for (const issue of res.value.slice(0, 6)) {
    runner.log(
      'arbiter',
      issue.severity === 'high' ? 'error' : issue.severity === 'medium' ? 'warn' : 'info',
      `[${issue.target}] ${issue.message} → ${issue.fix}`,
    )
  }
  return res.value
}

function scriptPreview(blueprint: Blueprint): string {
  return blueprint.scenes
    .slice(0, 3)
    .map((s) => s.script.slice(0, 4).map((b) => (b.kind === 'dialogue' ? `${b.who ?? '某人'}：${b.text}` : b.text)).join('\n'))
    .join('\n\n')
}

async function enrichScripts(options: {
  blueprint: Blueprint
  characters: Character[]
  backend: Backend
  signal?: AbortSignal
  sceneIds?: string[]
}): Promise<{ added: number; omissions: number }> {
  const { blueprint, characters, backend, signal } = options
  const only = options.sceneIds?.length ? new Set(options.sceneIds) : null
  const targets = blueprint.scenes.filter((s) => (only ? only.has(s.id) : true)).slice(0, 12)
  let added = 0
  let omissions = 0

  await pMap(
    targets,
    2,
    async (scene) => {
      const narration = scene.script.filter((b) => b.kind === 'view').slice(0, 12).map((b) => b.text)
      if (narration.length < 2) return
      try {
        const res = await askJson<ScriptPatch>({
          backend,
          agent: 'scriptor',
          system: agentSystem('scriptor'),
          user: JSON.stringify({
            task: 'scriptor',
            scene: { id: scene.id, title: scene.title, summary: scene.summary },
            narration,
            characters: characters.map((c) => ({ id: c.id, name: c.name, role: c.role })),
          }),
          coerce: (v) => {
            const addRaw = Array.isArray(v['additions']) ? (v['additions'] as unknown[]) : []
            const omRaw = Array.isArray(v['omissions']) ? (v['omissions'] as unknown[]) : []
            const additions: ScriptAddition[] = []
            for (const item of addRaw.slice(0, 2)) {
              if (!item || typeof item !== 'object') continue
              const rec = item as Record<string, unknown>
              const after = String(rec['after'] ?? '').trim()
              const text = String(rec['text'] ?? '').trim()
              if (after.length < 6 || text.length < 2) continue
              if (!narration.some((n) => n.includes(after))) continue
              additions.push({ after, text: text.slice(0, 120), why: String(rec['why'] ?? '').slice(0, 80) })
            }
            const omissions = omRaw
              .slice(0, 2)
              .map((item) => {
                const rec = (item ?? {}) as Record<string, unknown>
                return { from: String(rec['from'] ?? '').trim(), reason: String(rec['reason'] ?? '').slice(0, 120) }
              })
              .filter((x) => x.from.length >= 4)
            return { additions, omissions }
          },
          retries: 0,
          ...(signal ? { signal } : {}),
        })
        for (const add of res.value.additions) {
          const idx = scene.script.findIndex((b) => b.kind === 'view' && b.text.includes(add.after))
          if (idx < 0) continue
          const id = `${scene.id}_add${scene.script.length}`
          scene.script.splice(idx + 1, 0, {
            id,
            kind: 'added',
            text: add.text,
            source: 'added',
            why: add.why,
          })
          added += 1
        }
        if (res.value.omissions.length) {
          const before = blueprint.omissions?.length ?? 0
          addOmissions(blueprint, scene.id, 'scriptor', res.value.omissions)
          omissions += (blueprint.omissions?.length ?? 0) - before
        }
      } catch {
        /* 分镜师是可选的：失败就当它没说过 */
      }
    },
  )
  return { added, omissions }
}

export { mergeBatches, sampleScenes, chapterPayload, compactAnalysis, takeChapters, planLevel }
