/**
 * HTTP 接口
 *
 * 两组流式接口最重要：
 *   GET  /api/projects/:id/compile              编译过程（CompileEvent）
 *   POST /api/projects/:id/sessions/:sid/turn   一个回合（TurnEvent）
 * 其余都是普通 JSON。前端只依赖这些，不关心智能体内部怎么分工。
 */

import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type {
  CompileEvent,
  GameState,
  ProjectMeta,
  ProviderInfo,
  SessionData,
  Settings,
  TurnEvent,
} from '../../../shared/types.ts'
import { runCompile } from '../pipeline/compile.ts'
import { runTurn } from '../game/turn.ts'
import { initState } from '../game/engine.ts'
import { ASSETS_DIR } from '../util/fsx.ts'
import { readText } from '../util/fsx.ts'
import {
  deleteProject,
  ensureProject,
  listProjects,
  listSessionIds,
  readBible,
  readBlueprint,
  readMeta,
  readNovel,
  readSession,
  writeMeta,
  writeNovel,
  writeSession,
} from '../store/projects.ts'
import { DEFAULT_SETTINGS, getSettings, parseSettingsPatch, publicSettings } from '../llm/settings.ts'
import { PROVIDER_PRESETS, modelsOf } from '../llm/providers.ts'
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
        models: (ids.length ? ids : []).slice(0, 60).map((id) => ({ id, name: id })),
      }
    }),
  )
  return c.json({ providers: list, defaults: DEFAULT_SETTINGS })
})

/* ─────────────────────────── 工程 ─────────────────────────── */

api.get('/projects', (c) => c.json({ projects: listProjects() }))

interface NewProjectBody {
  title?: string
  author?: string
  text?: string
}

function createProject(title: string, author: string, text: string): ProjectMeta {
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
  const meta = createProject((body.title ?? '').trim(), (body.author ?? '').trim(), text)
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
  const meta = readMeta(id)
  if (!meta) return c.json({ error: '工程不存在' }, 404)
  return c.json({ project: meta, bible: readBible(id), blueprint: readBlueprint(id) })
})

api.delete('/projects/:id', (c) => {
  const id = c.req.param('id')
  if (!readMeta(id)) return c.json({ error: '工程不存在' }, 404)
  deleteProject(id)
  return c.json({ ok: true })
})

/* ─────────────────────────── 编译 ─────────────────────────── */

api.get('/projects/:id/compile', async (c) => {
  const id = c.req.param('id')
  const meta = readMeta(id)
  if (!meta) return c.json({ error: '工程不存在' }, 404)
  const text = readNovel(id)
  if (!text.trim()) return c.json({ error: '原文为空' }, 400)

  writeMeta({ ...meta, status: 'compiling', updatedAt: nowIso(), error: undefined })
  const settings = getSettings()

  return streamSSE(c, async (stream) => {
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
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const fresh = readMeta(id) ?? meta
      writeMeta({ ...fresh, status: 'error', error: truncate(message, 400), updatedAt: nowIso() })
      emit({ type: 'error', message })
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

api.post('/projects/:id/sessions', (c) => {
  const id = c.req.param('id')
  const meta = readMeta(id)
  const bible = readBible(id)
  const blueprint = readBlueprint(id)
  if (!meta || !bible || !blueprint) return c.json({ error: '工程尚未编译完成' }, 400)

  const session: SessionData = {
    id: newId('save'),
    projectId: id,
    state: initState(bible, blueprint),
    turns: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  }
  writeSession(session)
  writeMeta({ ...meta, hasSave: true, updatedAt: nowIso() })

  const opening = blueprint.scenes.find((s) => s.id === session.state.sceneId)
  // 开场就给三个能直接点的选项，玩家不用先想"我该打什么字"
  const starters = blueprint.scenes.find((s) => s.id === session.state.sceneId)?.check
    ? [
        { id: 'start_look', text: '先看清这地方有什么', intent: '四处打量，把环境和人都收进眼里' },
        { id: 'start_act', text: '直接动手，试那件该试的事', intent: '不多想，按目标开始行动' },
        { id: 'start_wait', text: '按兵不动，先听动静', intent: '先观察，等别人先开口' },
      ]
    : [
        { id: 'start_go', text: '往里走，看看深处', intent: '朝场景深处移动' },
        { id: 'start_look', text: '先看清这地方有什么', intent: '四处打量，把环境和人都收进眼里' },
        { id: 'start_ask', text: '找个在场的人问一句', intent: '向在场的人打听线索' },
      ]
  return c.json({
    session,
    opening: {
      title: opening?.title ?? '',
      situation: blueprint.opening.situation,
      hook: blueprint.opening.hook,
      sceneId: session.state.sceneId,
      locationId: session.state.locationId,
      actId: session.state.actId,
      choices: starters,
    },
  })
})

api.get('/projects/:id/sessions/:sid', (c) => {
  const session = readSession(c.req.param('id'), c.req.param('sid'))
  if (!session) return c.json({ error: '存档不存在' }, 404)
  return c.json({ session })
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

  const body = (await c.req.json().catch(() => ({}))) as { input?: string }
  const input = (body.input ?? '').trim()
  if (!input) return c.json({ error: '请先写下你要做的事' }, 400)

  const settings = getSettings()

  return streamSSE(c, async (stream) => {
    const emit = (event: TurnEvent) => {
      void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {})
    }
    try {
      const result = await runTurn({
        session,
        bible,
        blueprint,
        settings,
        input,
        emit,
        signal: c.req.raw.signal,
      })
      const next: SessionData = {
        ...session,
        state: result.state as GameState,
        turns: [...session.turns, result.record],
        updatedAt: nowIso(),
      }
      writeSession(next)
      writeMeta({
        ...meta,
        hasSave: true,
        updatedAt: nowIso(),
        stats: { ...meta.stats, turns: next.turns.length },
      })
    } catch (err) {
      emit({ type: 'error', message: truncate(err instanceof Error ? err.message : String(err), 400) })
    }
    await stream.writeSSE({ data: '[done]' }).catch(() => {})
  })
})
