/**
 * 产出校验与修复
 *
 * 模型不会一次就给出合规结构，也可能在字段上偷懒。这里的策略是：
 * 能修的修（补 id、补默认值、裁掉越界项），修不了的返回 null 触发一次修复重试。
 * 所有对模型输出的信任都止步于此。
 */

import type {
  Act,
  Blueprint,
  Branch,
  CanonVerdict,
  Character,
  CheckOutcome,
  Choice,
  ClockDef,
  Ending,
  GameLocation,
  GlossaryEntry,
  Item,
  NpcLine,
  Scene,
  StateDelta,
  StatDef,
  WorldCore,
  WorldRule,
} from '../../../shared/types.ts'
import { DEFAULT_CLOCKS, DEFAULT_STATS } from '../../../shared/types.ts'
import { asArray, asRecord, asString } from '../util/json.ts'
import { clamp, unique } from '../util/misc.ts'

const s = (v: unknown, d = '') => asString(v, d).trim().slice(0, 1200)
const n = (v: unknown, d = 0) => {
  const x = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(x) ? x : d
}
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const strList = (v: unknown, limit = 6): string[] =>
  unique(list(v).map((x) => s(x).slice(0, 120)).filter(Boolean)).slice(0, limit)
const rec = (v: unknown): Record<string, unknown> => asRecord(v) ?? {}

export interface Issue {
  severity: 'high' | 'medium' | 'low'
  target: string
  message: string
  fix: string
}

/* ─────────────────────────── 编译期 ─────────────────────────── */

export interface MetaOut {
  logline: string
  genre: string[]
  tone: string
  themes: string[]
}

export function coerceMeta(raw: Record<string, unknown>): MetaOut | null {
  const logline = s(raw['logline'])
  const genre = strList(raw['genre'] ?? raw['genres'], 3)
  if (!logline && !genre.length) return null
  return {
    logline: logline || '一个人想弄清一件旧事，而所有人都替他守着同一个谎言。',
    genre: genre.length ? genre : ['叙事'],
    tone: s(raw['tone']) || '克制',
    themes: strList(raw['themes'], 4).length ? strList(raw['themes'], 4) : ['真相', '代价'],
  }
}

export interface WorldOut {
  world: WorldCore
  items: Item[]
  glossary: GlossaryEntry[]
}

export function coerceWorld(raw: Record<string, unknown>): WorldOut | null {
  const src = raw['world'] && typeof raw['world'] === 'object' ? rec(raw['world']) : raw
  const name = s(src['name'])
  if (!name) return null

  const geography = list(src['geography'])
    .map((g) => rec(g))
    .map((g) => ({ name: s(g['name']).slice(0, 20), desc: s(g['desc']).slice(0, 200) }))
    .filter((g) => g.name)
    .slice(0, 8)

  const factions = list(src['factions'])
    .map((f, i) => rec(f))
    .map((f, i) => ({
      id: s(f['id']) || `fac_${i + 1}`,
      name: s(f['name']).slice(0, 24),
      goal: s(f['goal']).slice(0, 120),
      stance: s(f['stance']).slice(0, 60),
      desc: s(f['desc']).slice(0, 160),
    }))
    .filter((f) => f.name)
    .slice(0, 6)

  const rules: WorldRule[] = list(src['rules'])
    .map((r) => rec(r))
    .map((r) => ({
      name: s(r['name']).slice(0, 24),
      desc: s(r['desc']).slice(0, 200),
      constraint: s(r['constraint']).slice(0, 200),
    }))
    .filter((r) => r.name)
    .slice(0, 6)

  const conflicts = list(src['conflicts'])
    .map((c) => rec(c))
    .map((c) => ({ name: s(c['name']).slice(0, 30), sides: s(c['sides']).slice(0, 60), stakes: s(c['stakes']).slice(0, 160) }))
    .filter((c) => c.name)
    .slice(0, 4)

  const world: WorldCore = {
    name,
    era: s(src['era']) || '一个不方便留下记录的年代',
    synopsis: s(src['synopsis']) || `${name}有一套自己的规矩，违反的人要自己付账。`,
    geography,
    factions,
    rules,
    conflicts,
  }

  const items: Item[] = list(raw['items'])
    .map((it, i) => rec(it))
    .map((it, i) => ({
      id: s(it['id']) || `item_${i + 1}`,
      name: s(it['name']).slice(0, 24),
      kind: (['weapon', 'relic', 'token', 'tool', 'lore'].includes(s(it['kind'])) ? s(it['kind']) : 'relic') as Item['kind'],
      desc: s(it['desc']).slice(0, 160),
      significance: s(it['significance']).slice(0, 160),
      power: s(it['power']).slice(0, 120),
    }))
    .filter((it) => it.name)
    .slice(0, 10)

  const glossary: GlossaryEntry[] = list(raw['glossary'])
    .map((g) => rec(g))
    .map((g) => ({ term: s(g['term']).slice(0, 20), category: s(g['category']).slice(0, 16) || '物事', definition: s(g['definition']).slice(0, 120) }))
    .filter((g) => g.term)
    .slice(0, 12)

  return { world, items, glossary }
}

const ROLES = new Set(['player', 'ally', 'antagonist', 'neutral'])

export function coerceCast(raw: Record<string, unknown>, fallbackNames: string[] = []): Character[] | null {
  const arr = Array.isArray(raw) ? raw : list(raw['characters'])
  const seen = new Set<string>()
  const seenNames = new Set<string>()
  const out: Character[] = []

  for (let i = 0; i < arr.length && out.length < 8; i++) {
    const c = rec(arr[i])
    const name = s(c['name']).slice(0, 24)
    if (!name) continue
    if (seenNames.has(name)) continue
    seenNames.add(name)
    let id = s(c['id']) || `char_${out.length + 1}`
    if (seen.has(id)) id = `char_${out.length + 1}_${Math.abs(name.length * 7 + i)}`
    seen.add(id)
    const role = ROLES.has(s(c['role'])) ? (s(c['role']) as Character['role']) : 'neutral'
    const personality = rec(c['personality'])
    const stats: Record<string, number> = {}
    const rawStats = rec(c['stats'])
    for (const key of ['武略', '机变', '心性', '识见']) {
      stats[key] = clamp(Math.round(n(rawStats[key], 5)), 1, 9)
    }
    out.push({
      id,
      name,
      aliases: strList(c['aliases'], 3),
      role,
      title: s(c['title']).slice(0, 20) || '来历不明的人',
      age: s(c['age']).slice(0, 16) || '看不出年纪',
      appearance: s(c['appearance']).slice(0, 240) || '衣着朴素，站在那里几乎不发出声音。',
      personality: {
        traits: strList(personality['traits'], 4).length ? strList(personality['traits'], 4) : ['寡言'],
        values: strList(personality['values'], 3).length ? strList(personality['values'], 3) : ['说话算数'],
        fears: strList(personality['fears'], 3).length ? strList(personality['fears'], 3) : ['再一次来不及'],
        voice: s(personality['voice']).slice(0, 120) || '短句，几乎不用形容词。',
      },
      motivation: s(c['motivation']).slice(0, 200) || '想弄清楚一件事。',
      secret: s(c['secret']).slice(0, 200) || '他知道的比说出来的多。',
      relationships: list(c['relationships'])
        .map((r) => rec(r))
        .map((r) => ({ target: s(r['target']) || s(r['to']), type: s(r['type']).slice(0, 20), note: s(r['note']).slice(0, 80) }))
        .filter((r) => r.target)
        .slice(0, 6),
      arc: {
        start: s(rec(c['arc'])['start']).slice(0, 120) || '出场时态度不明。',
        turn: s(rec(c['arc'])['turn']).slice(0, 120) || '被逼着选边。',
        end: s(rec(c['arc'])['end']).slice(0, 120) || '把该说的说完。',
      },
      stats,
      hue: ((Math.round(n(c['hue'], 20 + i * 47)) % 360) + 360) % 360,
    })
  }

  if (!out.length) {
    for (let i = 0; i < fallbackNames.length && i < 4; i++) {
      const name = fallbackNames[i]!
      out.push({
        id: `char_${i + 1}`,
        name,
        aliases: [],
        role: i === 0 ? 'player' : i === 1 ? 'ally' : 'neutral',
        title: '来历不明的人',
        age: '看不出年纪',
        appearance: '衣着朴素，站在那里几乎不发出声音。',
        personality: { traits: ['寡言'], values: ['说话算数'], fears: ['再一次来不及'], voice: '短句。' },
        motivation: '想弄清楚一件事。',
        secret: '他知道的比说出来的多。',
        relationships: [],
        arc: { start: '出场时态度不明。', turn: '被逼着选边。', end: '把该说的说完。' },
        stats: { 武略: 5, 机变: 5, 心性: 5, 识见: 5 },
        hue: 20 + i * 47,
      })
    }
  }
  const players = out.filter((c) => c.role === 'player')
  if (out.length && players.length === 0) out[0]!.role = 'player'
  else if (players.length > 1) for (const extra of players.slice(1)) extra.role = 'ally'
  return out.length ? out : null
}

export function coerceMap(raw: Record<string, unknown>): GameLocation[] | null {
  const arr = Array.isArray(raw) ? raw : list(raw['locations'])
  const seen = new Set<string>()
  const out: GameLocation[] = []
  for (let i = 0; i < arr.length && out.length < 8; i++) {
    const l = rec(arr[i])
    const name = s(l['name']).slice(0, 24)
    if (!name) continue
    let id = s(l['id']) || `loc_${out.length + 1}`
    if (seen.has(id)) id = `loc_${out.length + 1}`
    seen.add(id)
    out.push({
      id,
      name,
      region: s(l['region']).slice(0, 16) || (out.length === 0 ? '起始地' : '区域'),
      desc: s(l['desc']).slice(0, 300) || '这地方说不上特别，但让人不想久留。',
      atmosphere: s(l['atmosphere']).slice(0, 60) || '安静',
      connections: [],
      danger: clamp(Math.round(n(l['danger'], 5)), 1, 9),
      tags: strList(l['tags'], 4),
    })
  }
  if (!out.length) return null
  // 修复连接：清掉悬空 id，保证双向连通
  const ids = new Set(out.map((l) => l.id))
  const rawConns = new Map<string, string[]>()
  for (let i = 0; i < arr.length && i < out.length; i++) {
    const l = rec(arr[i])
    rawConns.set(out[i]!.id, strList(l['connections'], 6).filter((c) => ids.has(c)))
  }
  for (const loc of out) {
    const conns = new Set(rawConns.get(loc.id) ?? [])
    for (const other of out) if (conns.has(other.id)) other.connections = unique([...other.connections, loc.id])
    loc.connections = unique([...conns])
  }
  if (out.length > 1) {
    for (let i = 0; i < out.length; i++) {
      if (out[i]!.connections.length) continue
      const next = out[(i + 1) % out.length]!
      out[i]!.connections.push(next.id)
      next.connections = unique([...next.connections, out[i]!.id])
    }
  }
  return out
}

const DEFAULT_CHECK_STATS = new Set(['vigor', 'will', 'insight', 'guile'])

export function coerceLevel(raw: Record<string, unknown>): {
  acts: Act[]
  scenes: Scene[]
  endings: Ending[]
  systems: { stats: StatDef[]; clocks: ClockDef[] }
  opening: { sceneId: string; situation: string; hook: string }
  victory: string
  defeat: string
} | null {
  const rawScenes = list(raw['scenes'])
  if (!rawScenes.length) return null
  const seen = new Set<string>()
  const scenes: Scene[] = []

  for (let i = 0; i < rawScenes.length && scenes.length < 12; i++) {
    const sc = rec(rawScenes[i])
    const title = s(sc['title']).slice(0, 30) || `第${scenes.length + 1}幕`
    let id = s(sc['id']) || `scene_${scenes.length + 1}`
    if (seen.has(id)) id = `scene_${scenes.length + 1}`
    seen.add(id)
    const check = rec(sc['check'])
    const statKey = s(check['stat'])
    const hasCheck = Object.keys(check).length > 0 && Boolean(s(check['success']) || s(check['failure']))
    scenes.push({
      id,
      actId: s(sc['actId']) || 'act_1',
      title,
      locationId: s(sc['locationId']) || 'loc_1',
      summary: s(sc['summary']).slice(0, 400) || '你到了这里。',
      atmosphere: s(sc['atmosphere']).slice(0, 60) || '安静',
      beats: strList(sc['beats'], 6),
      participants: strList(sc['participants'], 4),
      objective: s(sc['objective']).slice(0, 120) || '弄清楚眼前发生了什么',
      exits: list(sc['exits'])
        .map((e) => rec(e))
        .map((e) => ({ to: s(e['to']), label: s(e['label']).slice(0, 24) || '继续', condition: s(e['condition']).slice(0, 60) || '无' }))
        .filter((e) => e.to)
        .slice(0, 5),
      ...(hasCheck
        ? {
            check: {
              stat: DEFAULT_CHECK_STATS.has(statKey) ? statKey : 'insight',
              dc: clamp(Math.round(n(check['dc'], 12)), 6, 20),
              success: s(check['success']).slice(0, 160) || '你得到了想要的。',
              failure: s(check['failure']).slice(0, 160) || '代价比预想的大。',
            },
          }
        : {}),
      mustEvents: strList(sc['mustEvents'], 4),
      ...(Object.keys(rec(sc['sourceRef'])).length
        ? {
            sourceRef: {
              chapter: Math.max(1, Math.round(n(rec(sc['sourceRef'])['chapter'], i + 1))),
              title: s(rec(sc['sourceRef'])['title']).slice(0, 30),
              excerpt: s(rec(sc['sourceRef'])['excerpt']).slice(0, 300),
            },
          }
        : {}),
      branches: coerceBranches(sc['branches']),
    })
  }

  const ids = new Set(scenes.map((sc) => sc.id))
  for (let i = 0; i < scenes.length; i++) {
    const sc = scenes[i]!
    sc.exits = sc.exits.filter((e) => ids.has(e.to) && e.to !== sc.id)
    if (!sc.exits.length) {
      const next = scenes[(i + 1) % scenes.length]
      if (next && next.id !== sc.id) sc.exits.push({ to: next.id, label: '继续往前', condition: '无' })
      else if (scenes.length > 1) sc.exits.push({ to: scenes[0]!.id, label: '回到起点', condition: '无' })
    }
    sc.mustEvents = sc.mustEvents.length ? sc.mustEvents : sc.beats.slice(0, 3)
    // 分支：清悬空目标，保证每一场至少有一条可走的路
    sc.branches = sc.branches.filter((b) => b.to === null || ids.has(b.to))
    if (!sc.branches.length) {
      sc.branches = sc.exits.slice(0, 3).map((e, k) => ({
        id: `br_${sc.id}_${k + 1}`,
        text: e.label,
        intent: '顺着原典往下走',
        kind: 'canon' as const,
        to: e.to,
        covers: k < sc.mustEvents.length ? [k] : [],
      }))
    }
  }

  const rawActs = list(raw['acts'])
  const actIds = new Set(scenes.map((sc) => sc.actId))
  for (const sc of scenes) if (!actIds.has(sc.actId)) sc.actId = 'act_1'
  const acts: Act[] = []
  const ordered = ['act_1', 'act_2', 'act_3', ...Array.from(new Set(scenes.map((sc) => sc.actId)))]
  for (const actId of unique(ordered)) {
    const own = scenes.filter((sc) => sc.actId === actId)
    if (!own.length) continue
    const found = rawActs.map((a) => rec(a)).find((a) => s(a['id']) === actId)
    const range = Array.isArray(rec(found)['chapterRange']) ? (rec(found)['chapterRange'] as unknown[]) : []
    acts.push({
      id: actId,
      title: s(rec(found)['title']).slice(0, 24) || `第${acts.length + 1}幕`,
      summary: s(rec(found)['summary']).slice(0, 200) || '这一幕的核心是选择。',
      sceneIds: own.map((sc) => sc.id),
      chapterRange: [Math.round(n(range[0], 1)), Math.round(n(range[1], 1))],
    })
  }

  const endings: Ending[] = list(raw['endings'])
    .map((e) => rec(e))
    .map((e, i) => ({
      id: s(e['id']) || `ending_${i + 1}`,
      title: s(e['title']).slice(0, 24) || `结局${i + 1}`,
      kind: (['good', 'bad', 'secret', 'neutral'].includes(s(e['kind'])) ? s(e['kind']) : 'neutral') as Ending['kind'],
      condition: s(e['condition']).slice(0, 160) || '走到终幕',
      epilogue: s(e['epilogue']).slice(0, 400) || '故事在这里停下。',
    }))
    .filter((e) => e.title)
    .slice(0, 5)
  if (endings.length < 2) {
    // 只给了一个结局时补一个对照结局，保证"成/败"两条路都在
    const usedIds = new Set(endings.map((e) => e.id))
    const fallbacks: Ending[] = [
      { id: 'ending_good', title: '走到最后', kind: 'good', condition: '走完终幕', epilogue: '你走到了最后，把该问的问完了。' },
      { id: 'ending_bad', title: '中途退场', kind: 'bad', condition: '元气归零', epilogue: '你没走完。' },
      { id: 'ending_secret', title: '第九夜', kind: 'secret', condition: '集齐暗线伏笔', epilogue: '有些答案只在第九个夜里出现。' },
    ]
    for (const f of fallbacks) {
      if (endings.length >= 2) break
      if (usedIds.has(f.id)) continue
      usedIds.add(f.id)
      endings.push(f)
    }
  }

  const systemsRaw = rec(raw['systems'])
  const stats: StatDef[] = list(systemsRaw['stats'])
    .map((x) => rec(x))
    .map((x, i) => ({
      key: s(x['key']) || DEFAULT_STATS[i]?.key || `stat_${i}`,
      label: s(x['label']).slice(0, 8) || DEFAULT_STATS[i]?.label || `属性${i + 1}`,
      min: Math.round(n(x['min'], 0)),
      max: Math.round(n(x['max'], DEFAULT_STATS[i]?.max ?? 10)),
      start: Math.round(n(x['start'], DEFAULT_STATS[i]?.start ?? 5)),
      desc: s(x['desc']).slice(0, 80),
    }))
    .filter((x) => x.max > x.min)
  const clocks: ClockDef[] = list(systemsRaw['clocks'])
    .map((x) => rec(x))
    .map((x, i) => ({
      key: s(x['key']) || DEFAULT_CLOCKS[i]?.key || `clock_${i}`,
      label: s(x['label']).slice(0, 8) || DEFAULT_CLOCKS[i]?.label || `计量${i + 1}`,
      max: Math.max(1, Math.round(n(x['max'], 10))),
      start: Math.round(n(x['start'], 0)),
      desc: s(x['desc']).slice(0, 80),
    }))

  const first = scenes[0]!
  const opening = rec(raw['opening'])
  return {
    acts,
    scenes,
    endings,
    systems: {
      stats: stats.length >= 2 ? stats : DEFAULT_STATS,
      clocks: clocks.length ? clocks : DEFAULT_CLOCKS,
    },
    opening: {
      sceneId: ids.has(s(opening['sceneId'])) ? s(opening['sceneId']) : first.id,
      situation: s(opening['situation']).slice(0, 300) || first.summary,
      hook: s(opening['hook']).slice(0, 200) || first.atmosphere,
    },
    victory: s(raw['victory']).slice(0, 160) || '走到终幕并作出选择。',
    defeat: s(raw['defeat']).slice(0, 160) || '元气归零或危机累积至上限。',
  }
}

/* ─────────────────────────── 分支与原典 ─────────────────────────── */

const BRANCH_KINDS = new Set(['canon', 'side', 'secret', 'leave'])
const CHECK_STATS = new Set(['vigor', 'will', 'insight', 'guile'])
/** 出现在「某某说」前面却不可能是名字的字（功能字、助词、副词）。 */
const NOT_NAME_CHAR = new Set('的了着过是没有不很就都也和与在把被让给对从向将或而但么呢吧啊之乎者也其此该又再还便却只才更最太仍已曾忽不没'.split(''))

export function coerceBranch(raw: unknown, index: number): Branch | null {
  const b = rec(raw)
  const text = s(b['text']).slice(0, 60)
  if (!text) return null
  const kind = BRANCH_KINDS.has(s(b['kind'])) ? (s(b['kind']) as Branch['kind']) : 'canon'
  const toRaw = b['to']
  const req = rec(b['requires'])
  const reqStat = s(req['stat'])
  const requirements = {
    ...(CHECK_STATS.has(reqStat) ? { stat: reqStat } : {}),
    ...(Number.isFinite(Number(req['min'])) ? { min: clamp(Math.round(n(req['min'], 0)), 0, 20) } : {}),
    ...(s(req['flag']) ? { flag: s(req['flag']).slice(0, 40) } : {}),
    ...(s(req['item']) ? { item: s(req['item']).slice(0, 40) } : {}),
    ...(s(req['visited']) ? { visited: s(req['visited']).slice(0, 40) } : {}),
  }
  const check = rec(b['check'])
  const checkStat = s(check['stat'])
  return {
    id: s(b['id']).slice(0, 40) || `br_${index + 1}`,
    text,
    intent: s(b['intent']).slice(0, 80) || '推进',
    kind,
    to: typeof toRaw === 'string' && toRaw.trim() ? toRaw.trim() : null,
    ...(Object.keys(requirements).length ? { requires: requirements } : {}),
    ...(checkStat
      ? { check: { stat: CHECK_STATS.has(checkStat) ? checkStat : 'insight', dc: clamp(Math.round(n(check['dc'], 12)), 6, 20) } }
      : {}),
    ...(Object.keys(rec(b['effects'])).length ? { effects: coerceDelta(rec(b['effects'])) } : {}),
    ...(Object.keys(rec(b['failEffects'])).length ? { failEffects: coerceDelta(rec(b['failEffects'])) } : {}),
    ...(Array.isArray(b['covers'])
      ? { covers: (b['covers'] as unknown[]).map((x) => Math.round(n(x, -1))).filter((x) => x >= 0).slice(0, 4) }
      : {}),
    ...(s(b['hint']) ? { hint: s(b['hint']).slice(0, 60) } : {}),
  }
}

export function coerceBranches(raw: unknown): Branch[] {
  const arr = Array.isArray(raw) ? raw : list(rec(raw)['branches'])
  const out: Branch[] = []
  const seenIds = new Set<string>()
  const seenText = new Set<string>()
  for (let i = 0; i < arr.length && out.length < 6; i++) {
    const b = coerceBranch(arr[i], out.length)
    if (!b) continue
    if (seenIds.has(b.id)) b.id = `${b.id}_${out.length}`
    const key = b.text.replace(/\s+/g, '')
    if (seenText.has(key)) continue
    seenIds.add(b.id)
    seenText.add(key)
    out.push(b)
  }
  return out
}

/** 场景铸形师的产出：一条待展开的分支被选中时现场写一场。 */
export function coerceScene(raw: Record<string, unknown>): Scene | null {
  const sc = rec(raw['scene'] ?? raw)
  const title = s(sc['title']).slice(0, 30)
  if (!title) return null
  const check = rec(sc['check'])
  const statKey = s(check['stat'])
  return {
    id: s(sc['id']) || `scene_new`,
    actId: s(sc['actId']) || 'act_1',
    title,
    locationId: s(sc['locationId']) || 'loc_1',
    summary: s(sc['summary']).slice(0, 400) || title,
    atmosphere: s(sc['atmosphere']).slice(0, 60) || '安静',
    beats: strList(sc['beats'], 4),
    participants: strList(sc['participants'], 4),
    objective: s(sc['objective']).slice(0, 120) || '走到这一步要看清楚什么',
    exits: [],
    mustEvents: strList(sc['mustEvents'], 3),
    branches: coerceBranches(sc['branches']),
    ...(s(check['success'])
      ? {
          check: {
            stat: CHECK_STATS.has(statKey) ? statKey : 'insight',
            dc: clamp(Math.round(n(check['dc'], 11)), 6, 20),
            success: s(check['success']).slice(0, 160) || '你过去了。',
            failure: s(check['failure']).slice(0, 160) || '代价比想的更重。',
          },
        }
      : {}),
  }
}

/**
 * 原典校书人：判断这段叙事有没有背离原著。
 * 模型给的是判定，但真正的硬证据（覆盖率、越界人名）由本地核对补上，
 * 所以模型挂了也不会失去判定能力。
 */
/** 叙事里是否演到了这件原典事件：认任意 6 字连续片段，容忍人称改写与标点差异。 */
function coversEvent(narration: string, event: string): boolean {
  const ev = event.replace(/[^\u4e00-\u9fa5]/g, '')
  if (!ev) return false
  if (ev.length <= 6) return narration.includes(ev)
  for (let i = 0; i + 6 <= ev.length; i++) if (narration.includes(ev.slice(i, i + 6))) return true
  return false
}

/** 这一回合真的演到了原典里的哪几件事（下标）。 */
export function coveredIndexes(narration: string, events: string[]): number[] {
  const out: number[] = []
  events.forEach((ev, i) => {
    if (coversEvent(narration, ev)) out.push(i)
  })
  return out
}

export function coerceCanon(
  raw: Record<string, unknown>,
  ctx: { quote: string; mustEvents: string[]; narration: string; names: string[]; places: string[]; fresh?: boolean },
): CanonVerdict {
  const issues: string[] = strList(raw['issues'], 4)
  const narration = ctx.narration
  // 覆盖率：叙事里只要出现原典事件的任意 6 字窗口，就算演到了这一件
  const covered = ctx.mustEvents.filter((ev) => coversEvent(narration, ev)).length
  const total = Math.max(1, ctx.mustEvents.length)
  // 越界人名：叙事里出现"某某说：「…」"，但这个人不在人物表里。
  // 只在"说话动词 + 冒号"这个强句式上判断，避免把"梁上一道影子"这类片段当名字。
  const known = new Set(ctx.names)
  const unknown: string[] = []
  for (const m of narration.matchAll(/([\u4e00-\u9fa5]{2,3})(?=(?:说|道|问|答|喊|叫)(?:了)?[：:])/g)) {
    const name = m[1]!
    // 「婆没有」「忽然又」这类片段不是名字：含功能字的一律放过
    if ([...name].some((ch) => NOT_NAME_CHAR.has(ch))) continue
    if (!known.has(name) && ![...known].some((k) => k.includes(name) || name.includes(k))) unknown.push(name)
    if (unknown.length >= 2) break
  }
  if (unknown.length) issues.push(`出现了人物表里没有的名字：${unknown.join('、')}`)
  const fresh = Boolean(ctx.fresh)
  // 忠实度以本地硬证据为准：模型打的分只在没有可核对事件时才采用。
  // 现场补写的岔路原书没写过，不拿覆盖率算账，只看人物有没有走样。
  const computed = fresh
    ? clamp(72 - unknown.length * 25, 5, 100)
    : clamp(Math.round((covered / total) * 70 + (unknown.length ? 10 : 25)), 5, 100)
  const modelFidelity = Number(raw['fidelity'])
  const fidelity =
    !fresh && ctx.mustEvents.length === 0 && Number.isFinite(modelFidelity)
      ? clamp(Math.round(modelFidelity), 0, 100)
      : computed
  const ok = fresh
    ? unknown.length === 0
    : raw['ok'] === undefined
      ? unknown.length === 0 && covered > 0
      : Boolean(raw['ok']) && unknown.length === 0
  // 原典这一侧的数字由本地证据生成，免得「忠实度 72」配一句「对上了 2/3」自相矛盾
  const note = fresh
    ? s(raw['note']).slice(0, 160) || '这条岔路原书没有写过，只核了人物有没有走样。'
    : ok
      ? `本场把原典 ${ctx.mustEvents.length} 处关键事件都演到了。`
      : `只演到 ${covered}/${total} 处原典事件，其余还需补上。`
  return { ok, fidelity, note, quote: ctx.quote, issues }
}

export function coerceIssues(raw: Record<string, unknown>): Issue[] {
  const arr = Array.isArray(raw) ? raw : list(raw['issues'])
  return arr
    .map((x) => rec(x))
    .map((x) => ({
      severity: (['high', 'medium', 'low'].includes(s(x['severity'])) ? s(x['severity']) : 'low') as Issue['severity'],
      target: s(x['target']).slice(0, 40),
      message: s(x['message']).slice(0, 240),
      fix: s(x['fix']).slice(0, 240),
    }))
    .filter((x) => x.message)
    .slice(0, 8)
}

/* ─────────────────────────── 运行时 ─────────────────────────── */

export interface DirectorOut {
  intent: string
  tone: string
  transition: { to: string | null; reason: string }
  activatedNpcIds: string[]
  check: { stat: string; dc: number; reason: string } | null
  stakes: string
  suggestions: string[]
}

export function coerceDirector(raw: Record<string, unknown>, validSceneIds: Set<string>, validCharIds: Set<string>): DirectorOut | null {
  const intent = s(raw['intent'])
  if (!intent && !s(raw['tone']) && !s(raw['stakes'])) return null
  const tr = rec(raw['transition'])
  const to = s(tr['to'])
  const checkRaw = raw['check']
  const checkObj = checkRaw && typeof checkRaw === 'object' ? rec(checkRaw) : null
  const stat = checkObj ? s(checkObj['stat']) : ''
  return {
    intent: intent.slice(0, 12) || '行动',
    tone: s(raw['tone']).slice(0, 8) || '克制',
    transition: { to: validSceneIds.has(to) ? to : null, reason: s(tr['reason']).slice(0, 160) },
    activatedNpcIds: strList(raw['activatedNpcIds'], 3).filter((id) => validCharIds.has(id)),
    check:
      checkObj && Object.keys(checkObj).length
        ? {
            stat: DEFAULT_CHECK_STATS.has(stat) ? stat : 'insight',
            dc: clamp(Math.round(n(checkObj['dc'], 12)), 6, 20),
            reason: s(checkObj['reason']).slice(0, 120),
          }
        : null,
    stakes: s(raw['stakes']).slice(0, 160),
    suggestions: strList(raw['suggestions'], 4).filter((v) => v.length >= 2),
  }
}

/** 台词本身不该再套一层引号——气泡与界面会加，模型常常自带，统一剥掉。 */
function unfence(line: string): string {
  let out = line.trim()
  const pairs: Array<[string, string]> = [
    ['「', '」'],
    ['“', '”'],
    ['"', '"'],
    ['『', '』'],
    ["'", "'"],
  ]
  let changed = true
  while (changed && out.length > 2) {
    changed = false
    for (const [open, close] of pairs) {
      if (out.startsWith(open) && out.endsWith(close)) {
        out = out.slice(open.length, out.length - close.length).trim()
        changed = true
      }
    }
  }
  return out
}

export function coerceNpc(raw: Record<string, unknown>): NpcLine | null {
  const line = unfence(s(raw['line']))
  if (!line) return null
  return {
    characterId: s(raw['characterId']),
    name: s(raw['name']).slice(0, 24) || '对方',
    line: line.slice(0, 300),
    action: s(raw['action']).slice(0, 60) || undefined,
    mood: s(raw['mood']).slice(0, 8) || undefined,
  }
}

/** 一次多角色合演：接受 {lines:[...]}、单个 NpcLine 或数组。 */
export function coerceNpcList(raw: Record<string, unknown>): NpcLine[] | null {
  const candidates: unknown[] = Array.isArray(raw) ? raw : Array.isArray(raw['lines']) ? (raw['lines'] as unknown[]) : [raw]
  const out = candidates
    .map((c) => coerceNpc(rec(c)))
    .filter((c): c is NpcLine => Boolean(c))
    .slice(0, 4)
  return out.length ? out : null
}

export function coerceDelta(raw: Record<string, unknown>): StateDelta {
  const delta: StateDelta = {}
  const stats = rec(raw['stats'])
  if (Object.keys(stats).length) {
    delta.stats = {}
    for (const [k, v] of Object.entries(stats)) {
      const num = n(v, 0)
      if (num !== 0) delta.stats[k] = clamp(Math.round(num), -10, 10)
    }
  }
  const clocks = rec(raw['clocks'])
  if (Object.keys(clocks).length) {
    delta.clocks = {}
    for (const [k, v] of Object.entries(clocks)) {
      const num = n(v, 0)
      if (num !== 0) delta.clocks[k] = clamp(Math.round(num), -10, 10)
    }
  }
  const invAdd = list(raw['inventoryAdd'])
    .map((x) => (typeof x === 'string' ? { itemId: x, qty: 1 } : rec(x)))
    .map((x) => ({ itemId: s(rec(x)['itemId'] ?? x['itemId']), qty: Math.max(1, Math.round(n(rec(x)['qty'], 1))) }))
    .filter((x) => x.itemId)
  if (invAdd.length) delta.inventoryAdd = invAdd
  const invRemove = strList(raw['inventoryRemove'], 6)
  if (invRemove.length) delta.inventoryRemove = invRemove.map((itemId) => ({ itemId, qty: 1 }))
  const flags = rec(raw['flags'])
  if (Object.keys(flags).length) {
    delta.flags = {}
    for (const [k, v] of Object.entries(flags)) {
      if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') delta.flags[k] = v
    }
  }
  const relations = rec(raw['relations'])
  if (Object.keys(relations).length) {
    delta.relations = {}
    for (const [k, v] of Object.entries(relations)) {
      const num = n(v, 0)
      if (num !== 0) delta.relations[k] = clamp(Math.round(num), -5, 5)
    }
  }
  const agendaAdd = strList(raw['agendaAdd'], 4)
  if (agendaAdd.length) delta.agendaAdd = agendaAdd.map((x) => x.slice(0, 120))
  const agendaDone = strList(raw['agendaDone'], 4)
  if (agendaDone.length) delta.agendaDone = agendaDone
  const foreshadowAdd = strList(raw['foreshadowAdd'], 4)
  if (foreshadowAdd.length) delta.foreshadowAdd = foreshadowAdd
  const sceneId = s(raw['sceneId'])
  if (sceneId) delta.sceneId = sceneId
  const endingId = s(raw['endingId'])
  if (endingId) delta.endingId = endingId
  const note = s(raw['note'])
  if (note) delta.note = note.slice(0, 160)
  return delta
}

export function coerceHooks(raw: Record<string, unknown>): string[] {
  const arr = Array.isArray(raw) ? raw : list(raw['hooks'])
  return strList(arr, 3).map((x) => x.slice(0, 80))
}

export function coerceChoices(raw: Record<string, unknown>): Choice[] {
  const arr = Array.isArray(raw) ? raw : list(raw['choices'])
  return arr
    .map((c, i) => rec(c))
    .map((c, i) => ({
      id: s(c['id']) || `choice_${i + 1}`,
      text: s(c['text']).slice(0, 60),
      intent: s(c['intent']).slice(0, 12),
    }))
    .filter((c) => c.text)
    .slice(0, 4)
}

export function coerceCheck(raw: Record<string, unknown>): CheckOutcome | null {
  const stat = s(raw['stat'])
  if (!stat) return null
  return {
    stat,
    label: s(raw['label']).slice(0, 8) || stat,
    roll: Math.round(n(raw['roll'], 0)),
    dc: Math.round(n(raw['dc'], 12)),
    total: Math.round(n(raw['total'], 0)),
    success: Boolean(raw['success']),
    note: s(raw['note']).slice(0, 160),
  }
}

/** 把 WorldBible 与 Blueprint 的一致性再兜一遍。 */
