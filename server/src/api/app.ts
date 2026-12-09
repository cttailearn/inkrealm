/**
 * HTTP 接口
 *
 * 只有编译是流式的（智能体一步步把小说做成游戏）：
 *   GET  /api/projects/:id/compile              编译过程（CompileEvent）
 * 游玩期全部是普通 JSON：一次选择 → 判定 → 结算 → 翻到下一场原文，不调用任何模型。
 */

import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type {
  Blueprint,
  BranchDraft,
  CompileEvent,
  EditResult,
  ProjectMeta,
  ProviderInfo,
  ReadResponse,
  SaveInfo,
  ScenePatch,
  SessionData,
  Settings,
  TurnResponse,
} from '../../../shared/types.ts'
import { talentSummary } from '../../../shared/types.ts'
import { runCompile, extendCompile } from '../pipeline/compile.ts'
import { resumeInfo } from '../pipeline/checkpoint.ts'
import { auditBlueprint } from '../pipeline/audit.ts'
import { classifyFailure } from '../pipeline/failure.ts'
import { splitNovel } from '../pipeline/chapters.ts'
import { PlayError, playTurn, readOn } from '../game/play.ts'
import { advanceReading, avatarOptions, branchChoices, initState } from '../game/engine.ts'
import { viewScene } from '../pipeline/variants.ts'
import { makeBackend } from '../llm/backend.ts'
import {
  EditError,
  acceptProposal,
  addBranch,
  listProposals,
  mergeScenes,
  patchScene,
  rejectProposal,
  removeBranch,
  removeScene,
  repairBlueprint,
  splitScene,
  suggestBranches,
  updateBranch,
} from '../edit/ops.ts'
import { resolveOmission, scriptOf } from '../pipeline/beats.ts'
import { ASSETS_DIR } from '../util/fsx.ts'
import { readText } from '../util/fsx.ts'
import {
  deleteProject,
  deleteSession,
  ensureProject,
  listProjects,
  listSessionIds,
  readBible,
  readBlueprint,
  readMeta,
  readNovel,
  readSession,
  writeBlueprint,
  writeMeta,
  writeNovel,
  writeSession,
} from '../store/projects.ts'
import { DEFAULT_SETTINGS, getSettings, parseSettingsPatch, publicSettings } from '../llm/settings.ts'
import { deleteProfile, getProfile, listProfiles, saveProfile } from '../llm/profiles.ts'
import { probeModels, testConnection } from '../llm/probe.ts'
import type { ProbeRequest, ProfileEntry, TestRequest } from '../../../shared/types.ts'
import { isAgentKey, listPrompts, resetPrompts, savePrompt } from '../agents/prompts-store.ts'
import { PROVIDER_PRESETS, modelsOf, presetOf } from '../llm/providers.ts'
import { exists } from '../util/fsx.ts'
import { newId, nowIso, truncate } from '../util/misc.ts'

export const api = new Hono()

/** 目录里这些模型不适合当默认（批量、预览版、专用管线） */
const NOISY_MODEL =
  /(batch|preview|research|embed|tts|whisper|vision|audio|image|diffusion|codex|healthcare|deprecated|legacy|router|:free)/i

api.get('/health', (c) =>
  c.json({
    ok: true,
    name: '墨境 InkRealm',
    version: '0.1.0',
    projects: listProjects().length,
    engine: 'pi-ai + pi-agent-core',
  }),
)

/* ─────────────────────────── 设置 ─────────────────────────── */

api.get('/settings', (c) => c.json(publicSettings()))

api.post('/settings', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Partial<Settings>
  parseSettingsPatch(body)
  return c.json(publicSettings())
})

api.get('/providers', async (c) => {
  const s = getSettings()
  const list: ProviderInfo[] = await Promise.all(
    PROVIDER_PRESETS.map(async (p) => {
      const fromCatalog = await modelsOf(p.id).catch(() => [] as string[])
      const ids = fromCatalog.length ? fromCatalog : p.defaultModel ? [p.defaultModel] : []
      const sane = ids.filter((id) => !NOISY_MODEL.test(id))
      const fallback = sane[0] ?? ids[0] ?? ''
      const defaultModel = p.defaultModel && ids.includes(p.defaultModel) ? p.defaultModel : fallback
      return {
        id: p.id,
        name: p.label,
        local: Boolean(p.local),
        configured:
          Boolean(p.local) ||
          Boolean((process.env[p.hint] ?? '').trim()) ||
          (s.provider === p.id && Boolean(s.apiKey)),
        hint: p.hint,
        defaultModel,
        ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
        models: (ids.length ? ids : []).slice(0, 60).map((id) => ({ id, name: id })),
      }
    }),
  )
  return c.json({ providers: list, defaults: DEFAULT_SETTINGS })
})

/* ─────────────────────── 模型拉取与能力画像 ─────────────────────── */

/** 填好 URL 与 Key 之后，问这个端点到底有哪些模型。 */
api.post('/models/probe', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Partial<ProbeRequest>
  const s = getSettings()
  const provider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : s.provider
  // 地址留空就退回这个来源的官方地址——内置来源本来就知道自己该问谁
  const typedBase = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : ''
  const baseUrl = typedBase || (provider === s.provider ? s.baseUrl.trim() : '') || presetOf(provider)?.baseUrl || ''
  // 密钥留空表示「用已保存的那个」——避免为了拉个列表还得重新粘贴一遍
  const typed = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
  const apiKey = typed || (provider === s.provider ? s.apiKey : '') || (presetOf(provider)?.hint ? (process.env[presetOf(provider)!.hint] ?? '') : '')
  const result = await probeModels({ baseUrl, apiKey, provider })
  return c.json(result)
})

/** 真的发一句话过去，验证这一整套配置（密钥 / 模型名 / 推理强度 / 上限）通不通。 */
api.post('/models/test', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Partial<TestRequest>
  const result = await testConnection(body, getSettings())
  return c.json(result)
})

/** 单个模型的能力：上下文、输出上限、多模态、推理强度。 */api.get('/models/profile', (c) => {
  const provider = c.req.query('provider') ?? ''
  const model = c.req.query('model') ?? ''
  if (!provider || !model) return c.json({ error: '需要 provider 与 model' }, 400)
  return c.json({ profile: getProfile(provider, model), profiles: listProfiles() })
})

api.post('/models/profile', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Partial<ProfileEntry>
  if (typeof body.provider !== 'string' || !body.provider.trim()) return c.json({ error: '需要 provider' }, 400)
  if (typeof body.model !== 'string' || !body.model.trim()) return c.json({ error: '需要 model' }, 400)
  const profile = saveProfile({
    provider: body.provider.trim(),
    model: body.model.trim(),
    ...(typeof body.contextWindow === 'number' ? { contextWindow: body.contextWindow } : {}),
    ...(typeof body.maxTokens === 'number' ? { maxTokens: body.maxTokens } : {}),
    ...(typeof body.vision === 'boolean' ? { vision: body.vision } : {}),
    ...(typeof body.reasoning === 'boolean' ? { reasoning: body.reasoning } : {}),
    ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
  })
  return c.json({ profile, profiles: listProfiles() })
})

api.delete('/models/profile', (c) => {
  const provider = c.req.query('provider') ?? ''
  const model = c.req.query('model') ?? ''
  if (!provider || !model) return c.json({ error: '需要 provider 与 model' }, 400)
  return c.json({ removed: deleteProfile(provider, model), profiles: listProfiles() })
})

/* ─────────────────────────── 智能体提示词 ─────────────────────────── */

api.get('/prompts', (c) => c.json({ prompts: listPrompts() }))

api.post('/prompts/:key', async (c) => {
  const key = c.req.param('key')
  if (!isAgentKey(key)) return c.json({ error: `没有这个智能体：${key}` }, 404)
  const body = (await c.req.json().catch(() => ({}))) as { text?: unknown }
  try {
    const prompts = savePrompt(key, typeof body.text === 'string' ? body.text : '')
    return c.json({ prompts })
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '保存失败' }, 400)
  }
})

api.delete('/prompts/:key', (c) => {
  const key = c.req.param('key')
  if (!isAgentKey(key)) return c.json({ error: `没有这个智能体：${key}` }, 404)
  return c.json({ prompts: resetPrompts(key) })
})

api.delete('/prompts', (c) => c.json({ prompts: resetPrompts() }))

/* ─────────────────────────── 工程 ─────────────────────────── */

/**
 * 正在跑的编译。
 *
 * 编译是 SSE：只要浏览器断开或服务重启，进程里的任务就没了，
 * 但 meta.json 上还留着 status='compiling'——书架会永远显示「正在编译」。
 * 用这张内存表来分辨「真的在编译」与「上次编译中途断了」。
 */
const activeCompiles = new Set<string>()

/**
 * 把僵尸 compiling 状态改成 error，让用户能点「重新编译」。
 *
 * 已经处于 error / draft 的项目也顺手补一次断点信息：这份 meta 可能是
 * 旧版本写下的（那时还不知道断点在哪），刷新一次就能拿到「能不能接着编」。
 */
/**
 * 把「永远转圈」的步骤收掉，返回是否改过。
 *
 * meta.steps 是编译时顺手写下的进度快照，有两种情况会停在 running：
 * 1. 工程其实已经编完（status=ready）。装订那一步自己先把 meta 写成了 ready，
 *    runner 随后发出的「assemble 完成」就写不进去了——于是刷新页面永远看到
 *    最后一步还在转。
 * 2. 编译被中断（服务重启 / 页面关掉）：那一步确实没跑完。
 *
 * 前者按完成记（时长用 meta 的落盘时间算，和 runner 的算法一致），
 * 后者按中断记，免得用户对着一个不会动的转圈猜发生了什么。
 */
function settleSteps(meta: ProjectMeta, interrupted: boolean): boolean {
  if (!meta.steps?.some((s) => s.status === 'running')) return false
  const at = Date.parse(meta.updatedAt) || Date.now()
  const steps = meta.steps.map((s) => {
    if (s.status !== 'running') return s
    const endedAt = at
    return interrupted
      ? { ...s, status: 'error' as const, endedAt, note: '上次编译在这一步中断' }
      : {
          ...s,
          status: 'done' as const,
          endedAt,
          note: `${((endedAt - (s.startedAt ?? endedAt)) / 1000).toFixed(1)}s`,
        }
  })
  meta.steps = steps
  return true
}

function healMeta(meta: ProjectMeta): ProjectMeta {
  if (meta.status !== 'compiling' || activeCompiles.has(meta.id)) {
    if (meta.status === 'compiling') return meta
    /* 只有编完的工程才能把残留的 running 当成「其实跑完了」；error / draft 都是没跑完 */
    if (settleSteps(meta, meta.status !== 'ready')) writeMeta(meta)
    if (meta.resumable !== undefined) return meta
    const resume = resumeInfo(meta.id)
    const patched: ProjectMeta = {
      ...meta,
      resumable: Boolean(resume),
      ...(resume ? { resumeChapters: resume.chapters } : {}),
    }
    writeMeta(patched)
    return patched
  }
  const resume = resumeInfo(meta.id)
  const healed: ProjectMeta = {
    ...meta,
    status: 'error',
    resumable: Boolean(resume),
    ...(resume ? { resumeChapters: resume.chapters } : {}),
    error: resume
      ? `上次编译中断了（服务重启或页面关掉了）。点「接着编」会从断点继续，已经编好的部分不会重跑。`
      : '上次编译中断了（服务重启或页面关掉了）。点「重新编译」可以从头再来。',
    updatedAt: meta.updatedAt,
  }
  settleSteps(healed, true)
  writeMeta(healed)
  return healed
}

api.get('/projects', (c) => c.json({ projects: listProjects().map(healMeta) }))

interface NewProjectBody {
  title?: string
  author?: string
  text?: string
  /** 复核要求：为空即一字不改地照原文生成 */
  adaptation?: string
}

function createProject(title: string, author: string, text: string, adaptation = ''): ProjectMeta {
  const id = newId('proj')
  ensureProject(id)
  writeNovel(id, text)
  const meta: ProjectMeta = {
    id,
    title: title || '未命名之书',
    author: author || '佚名',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    status: 'draft',
    hue: Math.floor(Math.random() * 360),
    glyph: (title || '书').trim().charAt(0) || '书',
    stats: { sourceChars: text.replace(/\s+/g, '').length, chapters: 0, scenes: 0, characters: 0, turns: 0 },
    hasSave: false,
    ...(adaptation.trim() ? { adaptation: adaptation.trim().slice(0, 400) } : {}),
  }
  writeMeta(meta)
  return meta
}

api.post('/projects', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as NewProjectBody
  const text = (body.text ?? '').trim()
  if (text.length < 300) {
    return c.json({ error: '原文太短了：至少需要 300 字才能编译成一部可玩的文字游戏。' }, 400)
  }
  const meta = createProject((body.title ?? '').trim(), (body.author ?? '').trim(), text, body.adaptation ?? '')
  return c.json({ project: meta })
})

/**
 * 大文件直传：正文走原始 body，元信息走 query。
 * 以万计的长篇用 JSON 传一次要多转义一层，还容易撞上行数上限。
 */
api.post('/projects/raw', async (c) => {
  const q = c.req.query()
  const text = (await c.req.text()).trim()
  if (text.length < 300) {
    return c.json({ error: '原文太短了：至少需要 300 字才能编译成一部可玩的文字游戏。' }, 400)
  }
  const meta = createProject((q['title'] ?? '').trim(), (q['author'] ?? '').trim(), text, q['adaptation'] ?? '')
  return c.json({ project: meta })
})

api.post('/projects/demo', (c) => {
  const file = `${ASSETS_DIR}/demo-novel.md`
  if (!exists(file)) return c.json({ error: '演示小说不存在' }, 404)
  const text = readText(file)
  const meta = createProject('烛龙引', '佚名', text)
  return c.json({ project: meta })
})

api.get('/projects/:id', (c) => {
  const id = c.req.param('id')
  const raw = readMeta(id)
  if (!raw) return c.json({ error: '工程不存在' }, 404)
  const meta = healMeta(raw)
  const blueprint = readBlueprint(id)
  /* 编辑器、书架都从这个接口拿蓝图：顺手做一次数据修复（重复 id、章末死选项），
     否则用户会在编辑器里对着一堆点不动的选项发愣。只改一次，之后是只读。 */
  if (blueprint && repairBlueprint(blueprint)) writeBlueprint(id, blueprint)
  return c.json({ project: meta, bible: readBible(id), blueprint })
})

api.delete('/projects/:id', (c) => {
  const id = c.req.param('id')
  if (!readMeta(id)) return c.json({ error: '工程不存在' }, 404)
  deleteProject(id)
  return c.json({ ok: true })
})

/* ─────────────────────────── 编译 ─────────────────────────── */

/**
 * 章节目录：只切章，不调用任何模型。
 * 建工程后先看一眼全书有多长，好决定「这次先编多少章」。
 */
api.get('/projects/:id/outline', (c) => {
  const id = c.req.param('id')
  const meta = readMeta(id)
  if (!meta) return c.json({ error: '工程不存在' }, 404)
  const text = readNovel(id)
  if (!text.trim()) return c.json({ error: '原文为空' }, 400)
  const chapters = splitNovel(text)
  return c.json({
    total: chapters.length,
    /** 已编到第几章（续编从这里往下接） */
    done: meta.coverage?.to ?? 0,
    chapters: chapters.map((ch) => ({ index: ch.index, title: ch.title, chars: ch.text.replace(/\s+/g, '').length })),
  })
})

api.get('/projects/:id/compile', async (c) => {
  const id = c.req.param('id')
  const meta = readMeta(id)
  if (!meta) return c.json({ error: '工程不存在' }, 404)
  const text = readNovel(id)
  if (!text.trim()) return c.json({ error: '原文为空' }, 400)

  /* 同一个工程不能同时跑两份编译：两个进程会抢着写同一份断点与蓝图。
     页面刷新后想看进度，就该去读 meta 里的进度，而不是再发一次编译。 */
  if (activeCompiles.has(id)) {
    return c.json(
      {
        error: '这本书正在编译中',
        compiling: true,
        progress: meta.progress ?? 0,
        stage: meta.stage,
        steps: meta.steps ?? [],
      },
      409,
    )
  }

  const limit = Number.parseInt(c.req.query('chapters') ?? '', 10)
  const asked = Number.isFinite(limit) && limit > 0 ? limit : undefined
  /**
   * 断点续编优先：断点的指纹把「编到第几章」算在内，同一段原文编 30 章
   * 与编 100 章不是同一件事。上次编了 100 章、这次默认按 30 章重发，
   * 指纹一变，那几十卷已经编好的内容就全作废了——所以只要断点在、
   * 用户没有明确要求换个范围，就按断点记的章数接上去。
   */
  const resume = resumeInfo(id)
  const chapters = asked ?? (resume ? resume.chapters : undefined)

  writeMeta({ ...meta, status: 'compiling', updatedAt: nowIso(), error: undefined, progress: 0, stage: undefined })
  const settings = getSettings()
  activeCompiles.add(id)

  return streamSSE(c, async (stream) => {
    /* 一步要跑好几分钟（真实模型写一整卷的场景），这期间 SSE 上一个字节都不发。
       浏览器和中间代理都会把长时间静默的连接当死连接掐掉，所以固定发注释行保活。 */
    const beat = setInterval(() => {
      void stream.writeSSE({ data: ': keep' }).catch(() => {})
    }, 15_000)
    const emit = (event: CompileEvent) => {
      void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {})
    }
    try {
      await runCompile({
        meta,
        text,
        settings,
        emit,
        signal: c.req.raw.signal,
        ...(chapters ? { chapters } : {}),
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const fresh = readMeta(id) ?? meta
      const resume = resumeInfo(id)
      /* 连接断了不等于这本书编译失败：用户关了标签页、手机切了网络、或者客户端读超时，
         都会让 c.req.raw.signal 中止。这种情况把状态退回「还没编」，用户可以原样再点一次，
         而不是看到一条「编译失败」的红字和一份被写坏的 meta。 */
      if (c.req.raw.signal.aborted) {
        writeMeta({
          ...fresh,
          status: 'draft',
          error: undefined,
          stage: undefined,
          resumable: Boolean(resume),
          ...(resume ? { resumeChapters: resume.chapters } : {}),
          updatedAt: nowIso(),
        })
      } else {
        writeMeta({
          ...fresh,
          status: 'error',
          error: truncate(message, 400),
          stage: undefined,
          resumable: Boolean(resume),
          ...(resume ? { resumeChapters: resume.chapters } : {}),
          updatedAt: nowIso(),
        })
        emit({ type: 'error', message, advice: classifyFailure(message, settings) })
      }
    } finally {
      clearInterval(beat)
      activeCompiles.delete(id)
    }
    await stream.writeSSE({ data: '[done]' }).catch(() => {})
  })
})

/**
 * 续编：把后面的章节接到已有蓝图上。
 *
 * 与首次编译分开，是因为规则不同：续编只追加，绝不重写已经编好的场景。
 */
api.get('/projects/:id/extend', async (c) => {
  const id = c.req.param('id')
  const meta = readMeta(id)
  if (!meta) return c.json({ error: '工程不存在' }, 404)
  const text = readNovel(id)
  if (!text.trim()) return c.json({ error: '原文为空' }, 400)
  const blueprint = readBlueprint(id)
  if (!blueprint) return c.json({ error: '这本书还没有编译过，没法续编。' }, 400)

  const limit = Number.parseInt(c.req.query('chapters') ?? '', 10)
  const chapters = Number.isFinite(limit) && limit > 0 ? limit : undefined
  const already = meta.coverage?.to ?? 0
  const total = meta.coverage?.total ?? 0
  if (total && already >= total) {
    return c.json({ error: '全书已经都编进去了，没有新的章节可以续编。' }, 400)
  }
  if (activeCompiles.has(id)) {
    return c.json(
      { error: '这本书正在编译中', compiling: true, progress: meta.progress ?? 0, stage: meta.stage, steps: meta.steps ?? [] },
      409,
    )
  }

  writeMeta({ ...meta, status: 'compiling', updatedAt: nowIso(), error: undefined })
  const settings = getSettings()
  activeCompiles.add(id)

  return streamSSE(c, async (stream) => {
    const beat = setInterval(() => {
      void stream.writeSSE({ data: ': keep' }).catch(() => {})
    }, 15_000)
    const emit = (event: CompileEvent) => {
      void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {})
    }
    try {
      await extendCompile({
        meta,
        text,
        settings,
        emit,
        signal: c.req.raw.signal,
        ...(chapters ? { chapters } : {}),
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const fresh = readMeta(id) ?? meta
      /* 续编断了不能把整本书退回失败态：前半本还是能玩的。 */
      writeMeta({ ...fresh, status: 'ready', error: undefined, stage: undefined, progress: 100, updatedAt: nowIso() })
      if (!c.req.raw.signal.aborted) {
        emit({ type: 'error', message, advice: classifyFailure(message, settings) })
      }
    } finally {
      clearInterval(beat)
      activeCompiles.delete(id)
    }
    await stream.writeSSE({ data: '[done]' }).catch(() => {})
  })
})

/* ─────────────────────────── 存档与回合 ─────────────────────────── */

api.get('/projects/:id/sessions', (c) => {
  const id = c.req.param('id')
  const meta = readMeta(id)
  if (!meta) return c.json({ error: '工程不存在' }, 404)
  const ids = listSessionIds(id)
  const latest = ids.slice().sort().pop() ?? null
  const session = latest ? readSession(id, latest) : null
  return c.json({ sessionId: latest, turns: session?.turns.length ?? 0, ended: Boolean(session?.state.endingId) })
})

/** 存档列表：每个存档一行摘要，界面据此让玩家挑一个继续。 */
api.get('/projects/:id/saves', (c) => {
  const id = c.req.param('id')
  const meta = readMeta(id)
  if (!meta) return c.json({ error: '工程不存在' }, 404)
  const blueprint = readBlueprint(id)
  const bible = readBible(id)
  const saves: SaveInfo[] = []
  for (const sid of listSessionIds(id)) {
    const s = readSession(id, sid)
    if (!s) continue
    const scene = blueprint?.scenes.find((x) => x.id === s.state.sceneId)
    const ref = scene?.sourceRef
    const chapter = ref
      ? `第 ${ref.chapter}${ref.chapterTo && ref.chapterTo > ref.chapter ? `–${ref.chapterTo}` : ''} 章${ref.title ? ` · ${ref.title}` : ''}`
      : undefined
    const ending = s.state.endingId ? blueprint?.endings.find((e) => e.id === s.state.endingId) : undefined
    const avatar = s.state.avatarId ? (blueprint?.avatars ?? []).find((a) => a.id === s.state.avatarId) : undefined
    const person = avatar ? bible?.characters.find((ch) => ch.id === avatar.characterId) : undefined
    const talent = avatar?.talents.find((t) => t.id === s.state.talentId)
    /* 老存档没存标题，用「谁 · 哪一手」补一个给人看的名字，
       免得列表里全是空的。 */
    const label = [person?.name, talent?.name].filter(Boolean).join(' · ')
    saves.push({
      id: s.id,
      ...(s.title ? { title: s.title } : label ? { title: label } : {}),
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      turns: s.turns.length,
      sceneId: s.state.sceneId,
      sceneTitle: scene?.title ?? '',
      ...(chapter ? { chapter } : {}),
      ended: Boolean(s.state.endingId),
      ...(ending ? { endingTitle: ending.title } : {}),
      ...(person ? { avatarName: person.name, avatarHue: person.hue } : {}),
      ...(talent ? { talentName: talent.name } : {}),
    })
  }
  saves.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return c.json({ saves })
})

/** 给一份存档改名：只是标签，不影响任何进度。 */
api.patch('/projects/:id/saves/:sid', async (c) => {
  const id = c.req.param('id')
  const meta = readMeta(id)
  if (!meta) return c.json({ error: '工程不存在' }, 404)
  const sid = c.req.param('sid')
  const session = readSession(id, sid)
  if (!session) return c.json({ error: '没有这个存档' }, 404)
  const body = (await c.req.json().catch(() => ({}))) as { title?: unknown }
  const raw = typeof body.title === 'string' ? body.title.trim().replace(/\s+/g, ' ') : ''
  if (raw.length > 40) return c.json({ error: '名字太长了：最多 40 个字' }, 400)
  const next: SessionData = { ...session, updatedAt: session.updatedAt }
  if (raw) next.title = raw
  else delete next.title
  writeSession(next)
  return c.json({ ok: true, title: next.title ?? '' })
})

api.delete('/projects/:id/saves/:sid', (c) => {
  const id = c.req.param('id')
  const meta = readMeta(id)
  if (!meta) return c.json({ error: '工程不存在' }, 404)
  const sid = c.req.param('sid')
  const ok = deleteSession(id, sid)
  if (!ok) return c.json({ error: '没有这个存档' }, 404)
  const left = listSessionIds(id)
  writeMeta({ ...meta, hasSave: left.length > 0, updatedAt: nowIso() })
  return c.json({ ok: true, left: left.length })
})

/**
 * 可扮演的名单。
 *
 * 一本书编译完之后，玩家先在这里挑「我要当谁、带哪一项能力」，
 * 挑完才建档。名单为空表示这本书没有铸出主角（老工程），
 * 前端要退回「直接开始」的老流程。
 */
api.get('/projects/:id/avatars', (c) => {
  const id = c.req.param('id')
  const bible = readBible(id)
  const blueprint = readBlueprint(id)
  if (!bible || !blueprint) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  return c.json({ avatars: avatarOptions(bible, blueprint) })
})

api.post('/projects/:id/sessions', async (c) => {
  const id = c.req.param('id')
  const meta = readMeta(id)
  const bible = readBible(id)
  const blueprint = readBlueprint(id)
  if (!meta || !bible || !blueprint) return c.json({ error: '工程尚未编译完成' }, 400)
  if (repairBlueprint(blueprint)) writeBlueprint(id, blueprint)

  const body = (await c.req.json().catch(() => ({}))) as { title?: unknown; avatarId?: unknown; talentId?: unknown }
  const wanted = typeof body.title === 'string' ? body.title.trim().replace(/\s+/g, ' ').slice(0, 40) : ''

  /* 主角与能力必须真的存在——否则玩家可以伪造一个没有能力的身份开局 */
  const avatars = blueprint.avatars ?? []
  const avatarId = typeof body.avatarId === 'string' ? body.avatarId.trim() : ''
  const talentId = typeof body.talentId === 'string' ? body.talentId.trim() : ''
  const avatar = avatarId ? avatars.find((a) => a.id === avatarId) : undefined
  if (avatarId && !avatar) return c.json({ error: '没有这个人可以扮演' }, 400)
  if (avatar && !talentId) return c.json({ error: '请先选一项能力' }, 400)
  if (avatar && talentId && !avatar.talents.some((t) => t.id === talentId)) {
    return c.json({ error: '这个人没有这项能力' }, 400)
  }

  const session: SessionData = {
    id: newId('save'),
    projectId: id,
    /* 没给标题时用「谁 · 哪一手」当名字：存档列表里一列都是「第 1 章」的话，
       玩家根本认不出哪一局是自己当顾云桡的那一局。 */
    ...(() => {
      const talent = avatar?.talents.find((t) => t.id === talentId)
      const who = avatar ? bible.characters.find((ch) => ch.id === avatar.characterId)?.name : ''
      const fallback = [who, talent?.name].filter(Boolean).join(' · ')
      const title = wanted || fallback
      return title ? { title } : {}
    })(),
    state: initState(bible, blueprint, avatar ? { avatarId: avatar.id, talentId } : undefined),
    turns: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  }
  writeSession(session)
  writeMeta({ ...meta, hasSave: true, updatedAt: nowIso() })

  const opening = blueprint.scenes.find((s) => s.id === session.state.sceneId)
  /* 开局先读第一口气：读到第一个段内选择点为止（没有选择点就是整场）。
     这样一开场就能选，而不是先读完两万字。 */
  const first = advanceReading(blueprint, session.state)
  session.state = first.state
  writeSession(session)
  // 开场选项直接来自第一场设计好的分支，玩家不用先想「我该打什么字」
  const starters = branchChoices(blueprint, first.state)
  const person = avatar ? bible.characters.find((ch) => ch.id === avatar.characterId) : undefined
  const talent = avatar?.talents.find((t) => t.id === talentId)
  /* 开场也可能有变体：用你选的身份走进第一页，读到的可能与原文不同 */
  const openingView = opening ? viewScene(opening, first.state) : null
  const firstPassage = (openingView?.passage ?? []).slice(first.from, first.upto)
  const firstText = firstPassage.join('')
  return c.json({
    session,
    opening: {
      title: opening?.title ?? '',
      situation: blueprint.opening.situation,
      hook: blueprint.opening.hook,
      sceneId: session.state.sceneId,
      locationId: session.state.locationId,
      actId: session.state.actId,
      passage: firstPassage,
      lines: (opening?.lines ?? []).filter((l) => firstText.includes(l.line)),
      script: opening
        ? scriptOf(blueprint, opening.id, bible.characters).filter((b) =>
            typeof b.para === 'number' ? b.para >= first.from && b.para < first.upto : firstText.includes(b.text.slice(0, 8)),
          )
        : [],
      choices: starters,
      checkpoint: first.checkpoint ?? null,
      remaining: first.remaining,
      actor: avatar
        ? {
            avatarId: avatar.id,
            characterId: avatar.characterId,
            name: person?.name ?? avatar.characterId,
            hue: person?.hue ?? 30,
            situation: avatar.situation,
            drive: avatar.drive,
            talentId: talent?.id ?? '',
            talentName: talent?.name ?? '',
            talentDesc: talent?.desc ?? '',
            talentNote: talent
              ? talentSummary(talent, blueprint.systems.stats, blueprint.systems.clocks, bible.items)
              : '',
          }
        : {
            avatarId: '',
            characterId: bible.characters.find((ch) => ch.role === 'player')?.id ?? '',
            name: bible.characters.find((ch) => ch.role === 'player')?.name ?? '',
            hue: bible.characters.find((ch) => ch.role === 'player')?.hue ?? 30,
            situation: '',
            drive: '',
            talentId: '',
            talentName: '',
            talentDesc: '',
            talentNote: '',
          },
    },
  })
})

api.get('/projects/:id/sessions/:sid', (c) => {
  const session = readSession(c.req.param('id'), c.req.param('sid'))
  if (!session) return c.json({ error: '存档不存在' }, 404)
  return c.json({ session })
})

/** 接着往下读：只推进阅读游标，不消耗回合、不掷骰、不改数值，游玩期零模型调用。 */
api.post('/projects/:id/sessions/:sid/read', (c) => {
  const projectId = c.req.param('id')
  const sessionId = c.req.param('sid')
  const bible = readBible(projectId)
  const blueprint = readBlueprint(projectId)
  const session = readSession(projectId, sessionId)
  if (!bible || !blueprint || !session) return c.json({ error: '存档或蓝图不存在' }, 404)
  if (session.state.endingId) return c.json({ error: '故事已经结束，请开始新的存档' }, 400)
  try {
    const result = readOn({ session, bible, blueprint, maxTurns: getSettings().maxTurns })
    writeSession(session)
    return c.json({
      state: result.state,
      passage: result.passage,
      beats: result.beats,
      npcs: result.npcs,
      checkpoint: result.checkpoint ?? null,
      remaining: result.remaining,
      choices: result.choices,
      ...(result.ending ? { ending: result.ending } : {}),
    } satisfies ReadResponse)
  } catch (err) {
    if (err instanceof PlayError) return c.json({ error: err.message }, 400)
    return c.json({ error: truncate(err instanceof Error ? err.message : String(err), 400) }, 500)
  }
})

api.post('/projects/:id/sessions/:sid/turn', async (c) => {
  const projectId = c.req.param('id')
  const sessionId = c.req.param('sid')
  const meta = readMeta(projectId)
  const bible = readBible(projectId)
  const blueprint = readBlueprint(projectId)
  const session = readSession(projectId, sessionId)
  if (!meta || !bible || !blueprint || !session) return c.json({ error: '存档或蓝图不存在' }, 404)
  if (session.state.endingId) return c.json({ error: '故事已经结束，请开始新的存档' }, 400)
  if (repairBlueprint(blueprint)) writeBlueprint(projectId, blueprint)

  const body = (await c.req.json().catch(() => ({}))) as { choiceId?: string }
  const choiceId = (body.choiceId ?? '').trim()
  if (!choiceId) return c.json({ error: '请选一个选项' }, 400)

  // 游玩期不调用任何模型：判定、结算、翻到下一场的原文，全在本地完成
  try {
    const result = playTurn({ session, bible, blueprint, choiceId, maxTurns: getSettings().maxTurns })
    writeSession(session)
    writeMeta({
      ...meta,
      hasSave: true,
      updatedAt: nowIso(),
      stats: { ...meta.stats, turns: session.turns.length },
    })
    return c.json(result satisfies TurnResponse)
  } catch (err) {
    if (err instanceof PlayError) return c.json({ error: err.message }, 400)
    return c.json({ error: truncate(err instanceof Error ? err.message : String(err), 400) }, 500)
  }
})

/* ─────────────────────────── 编辑器 ─────────────────────────── */
/*
 * 编译完成之后蓝图层就是可编辑的数据：改一场的结构、改一条选项、加一条选项，
 * 或者让「分支设计师」在一个场景里补几条路。所有改动立刻写回 blueprint.json，
 * 已有的存档下一次选择就用上新分支；游玩期依旧不调用模型。
 */

function needBlueprint(id: string) {
  const meta = readMeta(id)
  const blueprint = readBlueprint(id)
  if (!meta || !blueprint) return null
  // 老数据可能有重复的分支 id（早期「AI 补分支」的 bug），也可能有「章末选项指向本场」
  // 的死选项（玩家选了只会原地打转）——读的时候顺手修掉
  if (repairBlueprint(blueprint)) writeBlueprint(id, blueprint)
  return { meta, blueprint }
}

api.get('/projects/:id/blueprint', (c) => {
  const found = needBlueprint(c.req.param('id'))
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  return c.json({ blueprint: found.blueprint })
})

api.patch('/projects/:id/scenes/:sid', async (c) => {
  const found = needBlueprint(c.req.param('id'))
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  const body = (await c.req.json().catch(() => ({}))) as ScenePatch
  try {
    const scene = patchScene(found.blueprint, c.req.param('sid'), body)
    writeBlueprint(c.req.param('id'), found.blueprint)
    writeMeta({ ...found.meta, updatedAt: nowIso() })
    return c.json({ blueprint: found.blueprint, scene } satisfies EditResult)
  } catch (err) {
    if (err instanceof EditError) return c.json({ error: err.message }, 400)
    throw err
  }
})

api.post('/projects/:id/scenes/:sid/branches', async (c) => {
  const found = needBlueprint(c.req.param('id'))
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  const body = (await c.req.json().catch(() => ({}))) as BranchDraft
  try {
    const branch = addBranch(found.blueprint, c.req.param('sid'), body)
    writeBlueprint(c.req.param('id'), found.blueprint)
    writeMeta({ ...found.meta, updatedAt: nowIso() })
    const scene = found.blueprint.scenes.find((s) => s.id === c.req.param('sid'))!
    return c.json({ blueprint: found.blueprint, scene, branch })
  } catch (err) {
    if (err instanceof EditError) return c.json({ error: err.message }, 400)
    throw err
  }
})

api.patch('/projects/:id/scenes/:sid/branches/:bid', async (c) => {
  const found = needBlueprint(c.req.param('id'))
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  const body = (await c.req.json().catch(() => ({}))) as BranchDraft
  try {
    const branch = updateBranch(found.blueprint, c.req.param('sid'), c.req.param('bid'), body)
    writeBlueprint(c.req.param('id'), found.blueprint)
    writeMeta({ ...found.meta, updatedAt: nowIso() })
    const scene = found.blueprint.scenes.find((s) => s.id === c.req.param('sid'))!
    return c.json({ blueprint: found.blueprint, scene, branch })
  } catch (err) {
    if (err instanceof EditError) return c.json({ error: err.message }, 400)
    throw err
  }
})

api.delete('/projects/:id/scenes/:sid/branches/:bid', (c) => {
  const found = needBlueprint(c.req.param('id'))
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  try {
    const branch = removeBranch(found.blueprint, c.req.param('sid'), c.req.param('bid'))
    writeBlueprint(c.req.param('id'), found.blueprint)
    writeMeta({ ...found.meta, updatedAt: nowIso() })
    const scene = found.blueprint.scenes.find((s) => s.id === c.req.param('sid'))!
    return c.json({ blueprint: found.blueprint, scene, branch })
  } catch (err) {
    if (err instanceof EditError) return c.json({ error: err.message }, 400)
    throw err
  }
})

/** AI 补分支：只在编辑器里点按钮时调用模型，游玩期没有任何智能体。提议制——点头才进选项。 */
api.post('/projects/:id/scenes/:sid/suggest', async (c) => {
  const found = needBlueprint(c.req.param('id'))
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  const bible = readBible(c.req.param('id'))
  if (!bible) return c.json({ error: '世界设定不存在，先把这本书编译完' }, 400)
  const body = (await c.req.json().catch(() => ({}))) as { note?: string }
  try {
    const backend = await makeBackend(getSettings())
    const res = await suggestBranches({
      blueprint: found.blueprint,
      bible,
      sceneId: c.req.param('sid'),
      note: body.note,
      backend,
      signal: c.req.raw.signal,
    })
    writeBlueprint(c.req.param('id'), found.blueprint)
    writeMeta({ ...found.meta, updatedAt: nowIso() })
    return c.json({ proposals: res.proposals, note: res.note, blueprint: found.blueprint })
  } catch (err) {
    if (err instanceof EditError) return c.json({ error: err.message }, 400)
    const message = err instanceof Error ? err.message : String(err)
    return c.json({ error: truncate(`补分支失败：${message}`, 400) }, 500)
  }
})

/* 提议：AI 补出来的分支先停在这里，作者点头才真的进选项 */
api.get('/projects/:id/proposals', (c) => {
  const found = needBlueprint(c.req.param('id'))
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  const sceneId = c.req.query('sceneId')
  return c.json({ proposals: listProposals(found.blueprint, sceneId || undefined) })
})

api.post('/projects/:id/proposals/:pid', async (c) => {
  const projectId = c.req.param('id')
  const found = needBlueprint(projectId)
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  const body = (await c.req.json().catch(() => ({}))) as { accept?: boolean }
  try {
    if (body.accept === false) {
      const proposal = rejectProposal(found.blueprint, c.req.param('pid'))
      writeBlueprint(projectId, found.blueprint)
      writeMeta({ ...found.meta, updatedAt: nowIso() })
      return c.json({ proposal, blueprint: found.blueprint })
    }
    const branch = acceptProposal(found.blueprint, c.req.param('pid'))
    const proposal = (found.blueprint.proposals ?? []).find((p) => p.id === c.req.param('pid'))
    writeBlueprint(projectId, found.blueprint)
    writeMeta({ ...found.meta, updatedAt: nowIso() })
    return c.json({ proposal, branch, blueprint: found.blueprint })
  } catch (err) {
    if (err instanceof EditError) return c.json({ error: err.message }, 400)
    throw err
  }
})

/* 场景拆分 / 合并 / 删除：只搬动原文段落的归属，一个字都不改 */
api.post('/projects/:id/scenes/:sid/split', async (c) => {
  const projectId = c.req.param('id')
  const found = needBlueprint(projectId)
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  const body = (await c.req.json().catch(() => ({}))) as { atPara?: number }
  try {
    const res = splitScene(found.blueprint, c.req.param('sid'), Number(body.atPara))
    writeBlueprint(projectId, found.blueprint)
    writeMeta({ ...found.meta, updatedAt: nowIso(), stats: { ...found.meta.stats, scenes: found.blueprint.scenes.length } })
    return c.json({ blueprint: found.blueprint, scene: res.first, created: res.second })
  } catch (err) {
    if (err instanceof EditError) return c.json({ error: err.message }, 400)
    throw err
  }
})

api.post('/projects/:id/scenes/:sid/merge', async (c) => {
  const projectId = c.req.param('id')
  const found = needBlueprint(projectId)
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  const body = (await c.req.json().catch(() => ({}))) as { into?: string }
  try {
    const scene = mergeScenes(found.blueprint, c.req.param('sid'), String(body.into ?? ''))
    writeBlueprint(projectId, found.blueprint)
    writeMeta({ ...found.meta, updatedAt: nowIso(), stats: { ...found.meta.stats, scenes: found.blueprint.scenes.length } })
    return c.json({ blueprint: found.blueprint, scene })
  } catch (err) {
    if (err instanceof EditError) return c.json({ error: err.message }, 400)
    throw err
  }
})

api.delete('/projects/:id/scenes/:sid', (c) => {
  const projectId = c.req.param('id')
  const found = needBlueprint(projectId)
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  try {
    const scene = removeScene(found.blueprint, c.req.param('sid'))
    writeBlueprint(projectId, found.blueprint)
    writeMeta({ ...found.meta, updatedAt: nowIso(), stats: { ...found.meta.stats, scenes: found.blueprint.scenes.length } })
    return c.json({ blueprint: found.blueprint, removed: scene })
  } catch (err) {
    if (err instanceof EditError) return c.json({ error: err.message }, 400)
    throw err
  }
})

/* 结构体检：纯代码算出来的确定性检查，改完蓝图随时重跑 */
api.get('/projects/:id/audit', (c) => {
  const projectId = c.req.param('id')
  const found = needBlueprint(projectId)
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  const bible = readBible(projectId) ?? undefined
  const report = auditBlueprint(found.blueprint, bible)
  found.blueprint.audit = report
  writeBlueprint(projectId, found.blueprint)
  return c.json({ audit: report })
})

/* 删除提议：编译期或分镜师说「这一句可以省」，只有作者点确认才真的从原文里拿掉 */
api.get('/projects/:id/omissions', (c) => {
  const found = needBlueprint(c.req.param('id'))
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  return c.json({ omissions: found.blueprint.omissions ?? [] })
})

api.post('/projects/:id/omissions/:oid', async (c) => {
  const projectId = c.req.param('id')
  const found = needBlueprint(projectId)
  if (!found) return c.json({ error: '蓝图不存在，先把这本书编译完' }, 404)
  const bible = readBible(projectId)
  if (!bible) return c.json({ error: '世界设定不存在，先把这本书编译完' }, 400)
  const body = (await c.req.json().catch(() => ({}))) as { approve?: boolean }
  const res = resolveOmission(found.blueprint, bible.characters, c.req.param('oid'), body.approve === true)
  if (!res) return c.json({ error: '没有这条删除提议，刷新一下再看' }, 404)
  writeBlueprint(projectId, found.blueprint)
  writeMeta({ ...found.meta, updatedAt: nowIso() })
  return c.json({
    omission: res.omission,
    scene: res.scene,
    removed: res.removed,
    blueprint: found.blueprint,
  })
})

