/**
 * 一个回合（AVG 版）
 *
 * 玩家的输入是一个选项，或者一句自由行动。回合沿着这样一条线走：
 *
 *   选了什么 → 去哪一场（没有这一场就现场写一场）→ 要不要检定
 *   → 在场的人说话 → 叙事者按原典写正文 → 史官落账 → 原典校书人核对 → 给出下一组选项
 *
 * 任何一个智能体失败都不允许把回合搞崩：司命失败就当作平淡行动，
 * 演员失败就用留白，叙事者失败就用结构化叙述兜底，校书人失败就只做本地核对。
 */

import type {
  Blueprint,
  Branch,
  CanonVerdict,
  Character,
  Choice,
  Ending,
  GameState,
  Lang,
  NpcLine,
  Scene,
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
import {
  coerceCanon,
  coerceDelta,
  coerceDirector,
  coerceHooks,
  coerceNpc,
  coerceNpcList,
  coerceScene,
  coveredIndexes,
  type DirectorOut,
} from '../pipeline/coerce.ts'
import {
  applyDelta,
  branchChoices,
  checkEnding,
  currentScene,
  findBranch,
  location,
  moveTo,
  npcPool,
  requirementGap,
  roll,
  stateBrief,
} from './engine.ts'
import { newId, nowIso, truncate } from '../util/misc.ts'

export interface TurnOptions {
  session: SessionData
  bible: WorldBible
  blueprint: Blueprint
  settings: Settings
  /** 玩家点的选项；与自由输入二选一 */
  choiceId?: string
  input: string
  emit: (event: TurnEvent) => void
  signal?: AbortSignal
}

export interface TurnResult {
  record: TurnRecord
  state: GameState
  ending?: Ending
  /** 回合中长出了新场景（待展开的分支被写出来了），调用方需要落盘 */
  blueprintChanged: boolean
}

export class TurnError extends Error {}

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

/** 把原典信息整理成叙事者/校书人都能用的形状。 */
function canonPayload(scene: Scene, playerName = '') {
  // 原典事件里出现的玩家名字换成「你」：叙事与校书人比对的是同一份文本
  const toYou = (line: string) => (playerName ? line.split(playerName).join('你') : line)
  return {
    chapter: scene.sourceRef?.chapter ?? 0,
    title: scene.sourceRef?.title ?? '',
    excerpt: scene.sourceRef?.excerpt ?? '',
    mustEvents: scene.mustEvents.slice(0, 4).map(toYou),
  }
}

export async function runTurn(options: TurnOptions): Promise<TurnResult> {
  const { session, bible, blueprint, settings, emit, signal } = options
  const backend: Backend = await makeBackend(settings)
  const seed = `${session.id}:${session.state.turn}`
  const started = performance.now()
  const traces: AgentTrace[] = []
  const phases: { label: string; ms: number }[] = []
  let blueprintChanged = false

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
    covered: { ...(session.state.covered ?? {}) },
  }
  const sceneNow = currentScene(blueprint, state)
  const locNow = location(bible, sceneNow.locationId)
  const world = compactWorld(bible)
  const npcs: NpcLine[] = []
  let check: TurnRecord['check'] | undefined
  let narration = ''
  let delta: StateDelta = {}
  let branch: Branch | undefined
  let freshScene = false

  /* ── 0. 选了什么 ── */
  if (options.choiceId) {
    branch = findBranch(blueprint, state, options.choiceId)
    if (!branch) throw new TurnError('这个选项已经不在当前场景里了')
    const gap = requirementGap(state, branch.requires)
    if (gap) throw new TurnError(`这条路还走不通：${gap}`)
  }
  const input = (branch?.text ?? options.input).trim().slice(0, 600) || '沉默地观察四周'
  let decision: DirectorOut | null = null

  /* ── 1a. 选项路径：转场（必要时现场写一场） ── */
  if (branch) {
    let target = branch.to
    if (target === null) {
      const tSmith = performance.now()
      phaseStart('smith', `${AGENT_NAMES['scenesmith']}补写岔路`)
      const rejoin = sceneNow.exits[0]?.to ?? null
      try {
        const res = await askJson<Scene>({
          backend,
          agent: 'scenesmith',
          system: roleSystem('scenesmith'),
          user: JSON.stringify({
            task: 'scenesmith',
            title: bible.title,
            branch: { id: branch.id, text: branch.text, intent: branch.intent, kind: branch.kind },
            branchText: branch.text,
            fromScene: {
              id: sceneNow.id,
              actId: sceneNow.actId,
              title: sceneNow.title,
              summary: sceneNow.summary,
              atmosphere: sceneNow.atmosphere,
              locationId: sceneNow.locationId,
            },
            rejoin,
            newSceneId: `scene_x${blueprint.scenes.length + 1}`,
            characters: bible.characters.map((c) => ({ id: c.id, name: c.name, role: c.role })),
            locations: bible.locations.map((l) => ({ id: l.id, name: l.name })),
            world,
            mustEvents: sceneNow.mustEvents,
            seed,
          }),
          coerce: (v) => coerceScene(v),
          retries: 1,
          ...(signal ? { signal } : {}),
        })
        traces.push(res.trace)
        const made = normalizeFreshScene(res.value, blueprint, sceneNow)
        blueprint.scenes.push(made)
        blueprintChanged = true
        target = made.id
        freshScene = true
      } catch (err) {
        if (err instanceof RoleError) {
          traces.push({ agent: 'scenesmith', label: AGENT_NAMES['scenesmith'], ms: 0, inputChars: 0, outputChars: 0, raw: err.message, ok: false })
        }
        const made = fallbackScene(branch, blueprint, sceneNow)
        blueprint.scenes.push(made)
        blueprintChanged = true
        target = made.id
        freshScene = true
      }
      phaseDone('smith', `${AGENT_NAMES['scenesmith']}补写岔路`, tSmith)
    }

    if (target && target !== state.sceneId) {
      moveTo(state, blueprint, target)
      const moved = currentScene(blueprint, state)
      emit({ type: 'scene', sceneId: moved.id, title: moved.title, locationId: moved.locationId, actId: moved.actId, fresh: freshScene })
    }

    if (branch.check) {
      check = roll({ seed: `${seed}:check`, stat: branch.check.stat, dc: branch.check.dc, state })
      emit({ type: 'check', check })
      state = applyDelta(state, check.success ? branch.effects ?? {} : branch.failEffects ?? {}, blueprint)
    } else if (branch.effects) {
      state = applyDelta(state, branch.effects, blueprint)
    }

    if (branch.covers?.length) {
      const key = currentScene(blueprint, state).id
      const merged = new Set([...(state.covered[key] ?? []), ...branch.covers])
      state = { ...state, covered: { ...state.covered, [key]: Array.from(merged).sort((a, b) => a - b) } }
    }

    emit({ type: 'trace', trace: stubTrace('director', `选择：${branch.text}`) })
  } else {
    /* ── 1b. 自由行动：仍然交给司命判定 ── */
    const tDirector = performance.now()
    phaseStart('direct', `${AGENT_NAMES['director']}判定意图`)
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

    if (decision.transition.to && decision.transition.to !== state.sceneId) {
      moveTo(state, blueprint, decision.transition.to)
      const moved = currentScene(blueprint, state)
      emit({ type: 'scene', sceneId: moved.id, title: moved.title, locationId: moved.locationId, actId: moved.actId })
    }
    if (decision.check) {
      check = roll({ seed: `${seed}:check`, stat: decision.check.stat, dc: decision.check.dc, state })
      emit({ type: 'check', check })
    }
  }

  /* ── 2. 演员：让在场的人说话 ── */
  const tAct = performance.now()
  const activated = branch ? [] : (decision?.activatedNpcIds ?? [])
  const pool = npcPool(bible, blueprint, state, activated)
  phaseStart('cast', `${AGENT_NAMES['actor']}入戏`)
  if (pool.length) {
    const sceneAfter = currentScene(blueprint, state)
    const common = {
      task: 'act',
      title: bible.title,
      turn: state.turn,
      seed,
      playerInput: input,
      choice: branch ? { text: branch.text, intent: branch.intent, kind: branch.kind } : null,
      scene: { title: sceneAfter.title, atmosphere: sceneAfter.atmosphere, summary: sceneAfter.summary },
      canon: canonPayload(sceneAfter),
      check: check ?? null,
      tone: decision?.tone ?? '克制',
      stakes: decision?.stakes ?? '',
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

  /* ── 3. 叙事者：按原典把这一回合写成散文 ── */
  const tNarr = performance.now()
  phaseStart('narrate', `${AGENT_NAMES['narrator']}执笔`)
  const sceneAfter = currentScene(blueprint, state)
  const locAfter = location(bible, sceneAfter.locationId)
  const player = bible.characters.find((c) => c.role === 'player')
  const canon = canonPayload(sceneAfter, player?.name ?? '')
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
        playerName: player?.name ?? '',
        choice: branch ? { text: branch.text, intent: branch.intent, kind: branch.kind } : null,
        intent: decision?.intent ?? branch?.intent ?? '推进',
        tone: decision?.tone ?? '克制',
        stakes: decision?.stakes ?? '',
        moved: sceneAfter.id !== sceneBefore,
        fresh: freshScene,
        verbosity: settings.verbosity,
        lengthHint: VERBOSITY_HINT[settings.verbosity],
        langHint: LANG_HINT[settings.lang] ?? '',
        canon,
        scene: {
          id: sceneAfter.id,
          title: sceneAfter.title,
          summary: sceneAfter.summary,
          atmosphere: sceneAfter.atmosphere,
          objective: sceneAfter.objective,
          locationName: locAfter?.name ?? sceneAfter.locationId,
          mustEvents: sceneAfter.mustEvents,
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
    narration = fallbackNarration(sceneAfter, npcs, check, branch)
  }
  phaseDone('narrate', `${AGENT_NAMES['narrator']}执笔`, tNarr)

  /* ── 4. 史官：状态增量 ── */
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
        choice: branch ? { text: branch.text, kind: branch.kind } : null,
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

  /* ── 5. 原典校书人：这段文字还对得起原著吗 ── */
  const tGuard = performance.now()
  phaseStart('canon', `${AGENT_NAMES['guard']}核对原典`)
  const guardCtx = {
    quote: canon.excerpt,
    mustEvents: canon.mustEvents,
    narration,
    names: bible.characters.map((c) => c.name),
    places: bible.locations.map((l) => l.name),
    fresh: freshScene,
  }
  let verdict: CanonVerdict = coerceCanon({}, guardCtx)
  try {
    const res = await askJson<Record<string, unknown>>({
      backend,
      agent: 'guard',
      system: roleSystem('guard'),
      user: JSON.stringify({
        task: 'guard',
        title: bible.title,
        narration: truncate(narration, 1200),
        mustEvents: canon.mustEvents,
        excerpt: canon.excerpt,
        fresh: freshScene,
        characters: bible.characters.map((c) => ({ name: c.name, role: c.role })),
        locations: bible.locations.map((l) => l.name),
      }),
      coerce: (v) => (typeof v === 'object' && v !== null ? v : null),
      retries: 0,
      ...(signal ? { signal } : {}),
    })
    traces.push(res.trace)
    verdict = coerceCanon(res.value, guardCtx)
  } catch (err) {
    if (err instanceof RoleError) traces.push({ agent: 'guard', label: AGENT_NAMES['guard'], ms: 0, inputChars: 0, outputChars: 0, raw: err.message, ok: false })
  }
  phaseDone('canon', `${AGENT_NAMES['guard']}核对原典`, tGuard)
  emit({ type: 'canon', canon: verdict })

  // 叙事里真的演到的事件也算「复现」：面板上的 N/M 与忠实度说的是同一件事
  const playedScene = currentScene(blueprint, state)
  const doneIdx = coveredIndexes(narration, playedScene.mustEvents)
  if (doneIdx.length) {
    const merged = new Set([...(state.covered[playedScene.id] ?? []), ...doneIdx])
    state = { ...state, covered: { ...state.covered, [playedScene.id]: Array.from(merged).sort((a, b) => a - b) } }
    emit({ type: 'state', state })
  }

  /* ── 6. 伏笔官：偶尔补一条线索 ── */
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
      if (res.value.length) state = applyDelta(state, { foreshadowAdd: res.value }, blueprint)
    } catch {
      /* 伏笔是加分项，失败就算了 */
    }
  }

  /* ── 7. 下一组选项与结局 ── */
  const choices: Choice[] = branchChoices(blueprint, state)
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
      ...(branch ? { branchId: branch.id, branchText: branch.text } : {}),
      narration,
      npcs,
      ...(check ? { check } : {}),
      delta,
      choices,
      sceneBefore,
      sceneAfter: state.sceneId,
      trace: traces,
      canon: verdict,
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
  return hit
    ? { record, state, ending: hit.ending, blueprintChanged }
    : { record, state, blueprintChanged }
}

function stubTrace(agent: AgentTrace['agent'], note: string): AgentTrace {
  return {
    agent,
    label: AGENT_NAMES[agent] ?? agent,
    ms: 0,
    inputChars: 0,
    outputChars: 0,
    raw: note,
    ok: true,
  }
}

/** 现场写出来的场景要补齐 id、落点与出口，保证能走回去。 */
function normalizeFreshScene(made: Scene, blueprint: Blueprint, from: Scene): Scene {
  const ids = new Set(blueprint.scenes.map((s) => s.id))
  let id = made.id || `scene_x${blueprint.scenes.length + 1}`
  while (ids.has(id)) id = `${id}_x`
  const rejoin = from.exits[0]?.to ?? null
  const branches = made.branches.length
    ? made.branches
    : [
        { id: `br_${id}_back`, text: '把这里的事记下，回到刚才那条路', intent: '回到主线', kind: 'canon' as const, to: rejoin, covers: [0] },
      ]
  return {
    ...made,
    id,
    actId: made.actId || from.actId,
    locationId: made.locationId || from.locationId,
    mustEvents: made.mustEvents.length ? made.mustEvents : [`你在${from.title}之外走出了一条岔路。`],
    exits: rejoin ? [{ to: rejoin, label: '回到刚才那条路', condition: '无' }] : [],
    branches,
  }
}

function fallbackScene(branch: Branch, blueprint: Blueprint, from: Scene): Scene {
  const rejoin = from.exits[0]?.to ?? null
  const id = `scene_x${blueprint.scenes.length + 1}`
  return {
    id,
    actId: from.actId,
    title: '没有灯的那一段',
    locationId: from.locationId,
    summary: `${branch.text}之后，你到了这里。这一场书里没有写，规矩却还是那些规矩。`,
    atmosphere: from.atmosphere,
    beats: [branch.text, '这里的事得你自己判断'],
    participants: from.participants.slice(0, 2),
    objective: '把这条岔路走到底，然后回到原典那条线上',
    exits: rejoin ? [{ to: rejoin, label: '回到刚才那条路', condition: '无' }] : [],
    mustEvents: [`你${branch.text}，这件事不在原著里。`],
    branches: [
      {
        id: `br_${id}_back`,
        text: rejoin ? '把这件事记下，回到刚才那条路上' : '把这件事记下，继续往前',
        intent: '回到主线',
        kind: 'canon',
        to: rejoin,
        effects: { stats: { insight: 1 } },
        covers: [0],
      },
      { id: `br_${id}_deep`, text: '再往深处走一点', intent: '继续这条暗线', kind: 'side', to: null, covers: [0] },
    ],
  }
}

/** 叙事者失败时的兜底：仍然给玩家一段能读的、有信息量的文字。 */
function fallbackNarration(scene: Scene, npcs: NpcLine[], check: TurnRecord['check'] | undefined, branch?: Branch): string {
  const parts: string[] = []
  parts.push(`${scene.title}。${scene.summary}`)
  if (branch) parts.push(`你选了「${branch.text}」——${branch.intent}。`)
  if (scene.mustEvents[0]) parts.push(scene.mustEvents[0])
  for (const npc of npcs) parts.push(`${npc.name}${npc.action ? `${npc.action}，` : ''}${npc.line}`)
  if (check) parts.push(check.success ? '这一下你撑住了。' : '你差了一口气，代价这就来了。')
  return parts.join('\n\n')
}
