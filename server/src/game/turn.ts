/**
 * 一个回合
 *
 * 六个智能体依次/并行上场，但任何一个失败都不允许把回合搞崩：
 * 司命失败就当作平淡行动，演员失败就用留白，叙事者失败就用结构化叙述兜底。
 * 玩家看到的永远是一段能读的散文 + 一组能点的选项。
 */

import type {
  Blueprint,
  Character,
  Choice,
  Ending,
  GameState,
  Lang,
  NpcLine,
  SessionData,
  Settings,
  StateDelta,
  TurnEvent,
  TurnRecord,
  WorldBible,
} from '../../../shared/types.ts'
import { AGENT_NAMES } from '../../../shared/types.ts'
import type { AgentTrace } from '../../../shared/types.ts'
import { makeBackend, type Backend } from '../llm/backend.ts'
import { askJson, pMap, runRole, RoleError } from '../agents/role.ts'
import { roleSystem } from '../agents/prompts.ts'
import { coerceDelta, coerceDirector, coerceHooks, coerceNpc, coerceNpcList, type DirectorOut } from '../pipeline/coerce.ts'
import {
  applyDelta,
  checkEnding,
  currentScene,
  exitChoices,
  location,
  moveTo,
  npcPool,
  roll,
  stateBrief,
} from './engine.ts'
import { newId, nowIso, truncate } from '../util/misc.ts'

export interface TurnOptions {
  session: SessionData
  bible: WorldBible
  blueprint: Blueprint
  settings: Settings
  input: string
  emit: (event: TurnEvent) => void
  signal?: AbortSignal
}

export interface TurnResult {
  record: TurnRecord
  state: GameState
  ending?: Ending
}

/** 叙事的长度约束，写进提示词。 */
const VERBOSITY_HINT: Record<Settings['verbosity'], string> = {
  brief: '2 段，每段 2-3 句，总长不超过 120 字。',
  normal: '3-4 段，总长 200-300 字。',
  rich: '4-6 段，总长 350-500 字。',
}

const LANG_HINT: Partial<Record<Lang, string>> = {
  en: 'Write the narration in English.',
}

function compactWorld(bible: WorldBible) {
  return {
    name: bible.world.name,
    era: bible.world.era,
    genre: bible.genre,
    tone: bible.tone,
    themes: bible.themes,
    rules: bible.world.rules.slice(0, 4),
    factions: bible.world.factions.map((f) => ({ name: f.name, stance: f.stance })),
    conflict: bible.world.conflicts[0] ?? null,
  }
}

function npcCard(c: Character) {
  return {
    id: c.id,
    name: c.name,
    role: c.role,
    title: c.title,
    appearance: c.appearance,
    personality: c.personality,
    motivation: c.motivation,
    secret: c.secret,
    relationships: c.relationships.slice(0, 3),
  }
}

export async function runTurn(options: TurnOptions): Promise<TurnResult> {
  const { session, bible, blueprint, settings, emit, signal } = options
  const backend: Backend = await makeBackend(settings)
  const input = options.input.trim().slice(0, 600) || '沉默地观察四周'
  const seed = `${session.id}:${session.state.turn}`
  const started = performance.now()
  const traces: AgentTrace[] = []
  const phases: { label: string; ms: number }[] = []

  const phaseStart = (key: string, label: string) => emit({ type: 'phase', phase: key, label, status: 'start' })
  const phaseDone = (key: string, label: string, t: number) => {
    const ms = Math.round(performance.now() - t)
    phases.push({ label, ms })
    emit({ type: 'phase', phase: key, label, status: 'done', ms })
  }

  const sceneBefore = session.state.sceneId
  let state: GameState = {
    ...session.state,
    turn: session.state.turn + 1,
    stats: { ...session.state.stats },
    clocks: { ...session.state.clocks },
  }
  const sceneNow = currentScene(blueprint, state)
  const locNow = location(bible, sceneNow.locationId)
  const world = compactWorld(bible)
  const npcs: NpcLine[] = []
  let check: TurnRecord['check'] | undefined
  let narration = ''
  let delta: StateDelta = {}

  /* ── 1. 司命：这一句话意味着什么 ── */
  const tDirector = performance.now()
  phaseStart('direct', `${AGENT_NAMES['director']}判定意图`)
  let decision: DirectorOut
  try {
    const res = await askJson<DirectorOut>({
      backend,
      agent: 'director',
      system: roleSystem('director'),
      user: JSON.stringify({
        task: 'direct',
        title: bible.title,
        turn: state.turn,
        seed,
        playerInput: input,
        scene: {
          id: sceneNow.id,
          title: sceneNow.title,
          summary: sceneNow.summary,
          atmosphere: sceneNow.atmosphere,
          objective: sceneNow.objective,
          location: locNow ? `${locNow.name}（${locNow.atmosphere}）` : sceneNow.locationId,
          exits: sceneNow.exits.map((e) => ({ to: e.to, label: e.label, condition: e.condition })),
          participants: sceneNow.participants,
          check: sceneNow.check ?? null,
        },
        state: stateBrief(bible, blueprint, state),
        world,
        characters: bible.characters.map(npcCard),
        foreshadow: state.foreshadow,
        agenda: state.agenda,
      }),
      coerce: (v) => coerceDirector(v, new Set(blueprint.scenes.map((s) => s.id)), new Set(bible.characters.map((c) => c.id))),
      ...(signal ? { signal } : {}),
    })
    decision = res.value
    traces.push(res.trace)
  } catch (err) {
    decision = {
      intent: '打量',
      tone: '克制',
      transition: { to: null, reason: '' },
      activatedNpcIds: sceneNow.participants.slice(0, 2),
      check: null,
      stakes: '对方在等你先动。',
      suggestions: [],
    }
    if (err instanceof RoleError) traces.push({ agent: 'director', label: AGENT_NAMES['director'], ms: 0, inputChars: 0, outputChars: 0, raw: err.message, ok: false })
  }
  phaseDone('direct', `${AGENT_NAMES['director']}判定意图`, tDirector)
  emit({ type: 'trace', trace: traces[traces.length - 1]! })

  /* ── 2. 移动 ── */
  if (decision.transition.to && decision.transition.to !== state.sceneId) {
    moveTo(state, blueprint, decision.transition.to)
    const moved = currentScene(blueprint, state)
    emit({ type: 'scene', sceneId: moved.id, title: moved.title, locationId: moved.locationId, actId: moved.actId })
  }

  /* ── 3. 检定 ── */
  if (decision.check) {
    check = roll({ seed: `${seed}:check`, stat: decision.check.stat, dc: decision.check.dc, state })
    emit({ type: 'check', check })
  }

  /* ── 4. 演员：让在场的人说话 ── */
  const tAct = performance.now()
  const pool = npcPool(bible, blueprint, state, decision.activatedNpcIds)
  phaseStart('cast', `${AGENT_NAMES['actor']}入戏`)
  if (pool.length) {
    const sceneAfter = currentScene(blueprint, state)
    const common = {
      task: 'act',
      title: bible.title,
      turn: state.turn,
      seed,
      playerInput: input,
      scene: { title: sceneAfter.title, atmosphere: sceneAfter.atmosphere, summary: sceneAfter.summary },
      check: check ?? null,
      tone: decision.tone,
      stakes: decision.stakes,
    }
    try {
      if (settings.speed === 'fast') {
        const res = await askJson<NpcLine[]>({
          backend,
          agent: 'actor',
          system: roleSystem('actor'),
          user: JSON.stringify({ ...common, characters: pool.map(npcCard), state: stateBrief(bible, blueprint, state) }),
          coerce: (v) => coerceNpcList(v),
          retries: 1,
          ...(signal ? { signal } : {}),
        })
        traces.push(res.trace)
        npcs.push(...res.value)
      } else {
        const results = await pMap(pool, 2, async (c) => {
          try {
            const res = await askJson<NpcLine>({
              backend,
              agent: 'actor',
              system: roleSystem('actor'),
              user: JSON.stringify({ ...common, character: npcCard(c), state: stateBrief(bible, blueprint, state) }),
              coerce: (v) => coerceNpc(v),
              retries: 1,
              ...(signal ? { signal } : {}),
            })
            return { npc: res.value as NpcLine | null, trace: res.trace, who: c.id }
          } catch {
            return { npc: null, trace: null, who: c.id }
          }
        })
        for (const r of results) {
          if (r.trace) traces.push(r.trace)
          if (r.npc) npcs.push({ ...r.npc, characterId: r.npc.characterId || r.who })
        }
      }
    } catch (err) {
      if (err instanceof RoleError) traces.push({ agent: 'actor', label: AGENT_NAMES['actor'], ms: 0, inputChars: 0, outputChars: 0, raw: err.message, ok: false })
    }
  }
  phaseDone('cast', `${AGENT_NAMES['actor']}入戏`, tAct)
  for (const npc of npcs) emit({ type: 'npc', npc })

  /* ── 5. 叙事者：把这一回合写成散文 ── */
  const tNarr = performance.now()
  phaseStart('narrate', `${AGENT_NAMES['narrator']}执笔`)
  const sceneAfter = currentScene(blueprint, state)
  const locAfter = location(bible, sceneAfter.locationId)
  try {
    const res = await runRole({
      backend,
      agent: 'narrator',
      system: roleSystem('narrator'),
      user: JSON.stringify({
        task: 'narrate',
        title: bible.title,
        turn: state.turn,
        seed,
        playerInput: input,
        intent: decision.intent,
        tone: decision.tone,
        stakes: decision.stakes,
        moved: sceneAfter.id !== sceneBefore,
        verbosity: settings.verbosity,
        lengthHint: VERBOSITY_HINT[settings.verbosity],
        langHint: LANG_HINT[settings.lang] ?? '',
        scene: {
          id: sceneAfter.id,
          title: sceneAfter.title,
          summary: sceneAfter.summary,
          atmosphere: sceneAfter.atmosphere,
          objective: sceneAfter.objective,
          locationName: locAfter?.name ?? sceneAfter.locationId,
        },
        world,
        npcs,
        check: check ?? null,
        state: stateBrief(bible, blueprint, state),
      }),
      onDelta: (deltaText) => emit({ type: 'token', text: deltaText }),
      rawLimit: 2000,
      ...(signal ? { signal } : {}),
    })
    narration = res.text.trim()
    traces.push(res.trace)
  } catch {
    narration = fallbackNarration(sceneAfter, npcs, check, decision)
  }
  phaseDone('narrate', `${AGENT_NAMES['narrator']}执笔`, tNarr)

  /* ── 6. 史官：状态增量 ── */
  const tArch = performance.now()
  phaseStart('archive', `${AGENT_NAMES['archivist']}归档`)
  try {
    const res = await askJson({
      backend,
      agent: 'archivist',
      system: roleSystem('archivist'),
      user: JSON.stringify({
        task: 'archive',
        title: bible.title,
        turn: state.turn,
        playerInput: input,
        npcs,
        check: check ?? null,
        scene: { id: sceneAfter.id, title: sceneAfter.title, objective: sceneAfter.objective },
        narration: truncate(narration, 900),
        state: stateBrief(bible, blueprint, state),
        statsSchema: blueprint.systems.stats.map((s) => ({ key: s.key, label: s.label, min: s.min, max: s.max })),
        clocksSchema: blueprint.systems.clocks.map((c) => ({ key: c.key, label: c.label, max: c.max })),
        inventory: bible.items.map((i) => ({ id: i.id, name: i.name })),
      }),
      coerce: (v) => coerceDelta(v),
      retries: 1,
      ...(signal ? { signal } : {}),
    })
    delta = res.value
    traces.push(res.trace)
  } catch (err) {
    delta = { clocks: blueprint.systems.clocks[0] ? { [blueprint.systems.clocks[0].key]: 1 } : {}, note: '归档失败，按惯例推进' }
    if (err instanceof RoleError) traces.push({ agent: 'archivist', label: AGENT_NAMES['archivist'], ms: 0, inputChars: 0, outputChars: 0, raw: err.message, ok: false })
  }
  state = applyDelta(state, delta, blueprint)
  phaseDone('archive', `${AGENT_NAMES['archivist']}归档`, tArch)

  /* ── 7. 伏笔官：偶尔补一条线索 ── */
  if (state.turn % 2 === 1 && state.foreshadow.length < 3) {
    try {
      const res = await askJson<string[]>({
        backend,
        agent: 'foreseer',
        system: roleSystem('foreseer'),
        user: JSON.stringify({
          task: 'foresee',
          title: bible.title,
          turn: state.turn,
          existing: state.foreshadow,
          narration: truncate(narration, 600),
          scene: { title: sceneAfter.title, summary: sceneAfter.summary },
        }),
        coerce: (v) => {
          const hooks = coerceHooks(v)
          return hooks.length ? hooks : null
        },
        retries: 0,
        ...(signal ? { signal } : {}),
      })
      traces.push(res.trace)
      if (res.value.length) {
        state = applyDelta(state, { foreshadowAdd: res.value }, blueprint)
      }
    } catch {
      /* 伏笔是加分项，失败就算了 */
    }
  }

  /* ── 8. 选项与结局 ── */
  const choices: Choice[] = []
  const seen = new Set<string>()
  const push = (choice: Choice) => {
    const key = choice.text.replace(/\s+/g, '')
    if (!key || seen.has(key)) return
    seen.add(key)
    choices.push(choice)
  }
  for (const c of exitChoices(blueprint, state)) {
    if (choices.length >= 2) break
    push(c)
  }
  for (const suggestion of decision.suggestions) {
    if (choices.length >= 4) break
    push({ id: `sug_${choices.length + 1}`, text: suggestion, intent: '自由' })
  }
  emit({ type: 'choices', choices })

  function buildRecord(): TurnRecord {
    const usage = {
      input: Math.round(traces.reduce((n, t) => n + t.inputChars, 0) / 3.2),
      output: Math.round(traces.reduce((n, t) => n + t.outputChars, 0) / 2.2),
      ms: Math.round(performance.now() - started),
      model: backend.label,
    }
    return {
      id: newId('turn'),
      turn: state.turn,
      at: nowIso(),
      playerInput: input,
      narration,
      npcs,
      ...(check ? { check } : {}),
      delta,
      choices,
      sceneBefore,
      sceneAfter: state.sceneId,
      trace: traces,
      usage,
    }
  }

  const hit = checkEnding(blueprint, state)
  if (hit) {
    state = { ...state, endingId: hit.ending.id }
    narration = `${narration}\n\n—— ${hit.ending.title} ——\n${hit.ending.epilogue}`
  }

  const record = buildRecord()
  emit({ type: 'state', state })
  emit({ type: 'done', record, ...(hit ? { ending: hit.ending } : {}) })
  return hit ? { record, state, ending: hit.ending } : { record, state }
}

/** 叙事者失败时的兜底：仍然给玩家一段能读的、有信息量的文字。 */
function fallbackNarration(
  scene: ReturnType<typeof currentScene>,
  npcs: NpcLine[],
  check: TurnRecord['check'] | undefined,
  decision: DirectorOut,
): string {
  const parts: string[] = []
  parts.push(`${scene.title}。${scene.summary}`)
  if (decision.intent) parts.push(`你选择了${decision.intent}，空气里的${scene.atmosphere}更明显了些。`)
  for (const npc of npcs) parts.push(`${npc.name}${npc.action ? `${npc.action}，` : ''}${npc.line}`)
  if (check) parts.push(check.success ? `这一下你撑住了（${check.label} ${check.roll}+${check.total - check.roll} vs ${check.dc}）。` : `你差了一口气（${check.label} ${check.roll}+${check.total - check.roll} vs ${check.dc}）。`)
  if (decision.stakes) parts.push(decision.stakes)
  return parts.join('\n\n')
}
