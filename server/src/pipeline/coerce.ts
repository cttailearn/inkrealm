/**
 * 产出校验与修复
 *
 * 模型不会一次就给出合规结构，也可能在字段上偷懒。这里的策略是：
 * 能修的修（补 id、补默认值、裁掉越界项），修不了的返回 null 触发一次修复重试。
 * 所有对模型输出的信任都止步于此。
 */

import type {
  Act,
  Avatar,
  Blueprint,
  Branch,
  BranchOrigin,
  Character,
  Checkpoint,
  ClockDef,
  Ending,
  GameLocation,
  GlossaryEntry,
  Item,
  Scene,
  StateDelta,
  StatDef,
  Talent,
  VolumeLedger,
  WorldCore,
  WorldRule,
} from '../../../shared/types.ts'
import { DEFAULT_CLOCKS, DEFAULT_STATS } from '../../../shared/types.ts'
import type { CoerceFailure } from '../util/coerce-result.ts'
import { coerceFail, isCoerceFailure } from '../util/coerce-result.ts'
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

export function coerceMeta(raw: Record<string, unknown>): MetaOut | CoerceFailure {
  const logline = s(raw['logline'])
  const genre = strList(raw['genre'] ?? raw['genres'], 3)
  if (!logline && !genre.length) {
    return coerceFail('既没有 logline（一句故事概括）也没有 genre（题材数组）——至少要给出其中一项')
  }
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

export function coerceWorld(raw: Record<string, unknown>): WorldOut | CoerceFailure {
  const src = raw['world'] && typeof raw['world'] === 'object' ? rec(raw['world']) : raw
  const name = s(src['name'])
  if (!name) {
    return coerceFail(
      'world.name 缺失：世界叫什么名字必须给出（可以放在 world 对象里，也可以放在顶层）',
      raw['world'] ? 'world 对象里没有 name 字段' : '输出里既没有 world 对象，顶层也没有 name',
    )
  }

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

export function coerceCast(raw: Record<string, unknown>, fallbackNames: string[] = []): Character[] | CoerceFailure {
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
      ...(Number.isFinite(Number(c['firstChapter'])) && n(c['firstChapter'], 0) > 0
        ? { firstChapter: Math.round(n(c['firstChapter'], 1)) }
        : {}),
    })
  }

  if (!out.length) {
    if (!fallbackNames.length) {
      return coerceFail(
        'characters 是空数组：至少要给出 3 个人物（姓名必填，role 用 player/ally/antagonist/neutral）',
        Array.isArray(raw) ? '输出是一个数组，但里面没有可用的人物（每项要有 name）' : '输出里没有 characters 数组',
      )
    }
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
  return out
}

export function coerceMap(raw: Record<string, unknown>): GameLocation[] | CoerceFailure {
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
      ...(Number.isFinite(Number(l['firstChapter'])) && n(l['firstChapter'], 0) > 0
        ? { firstChapter: Math.round(n(l['firstChapter'], 1)) }
        : {}),
    })
  }
  if (!out.length) {
    return coerceFail(
      'locations 是空数组：至少要给出 3 个可以走的地方（每项要有 name 与 id）',
      Array.isArray(raw) ? '输出是一个数组，但里面没有可用的地点（每项要有 name）' : '输出里没有 locations 数组',
    )
  }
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

export interface LevelOptions {
  /** 分卷编译时的 id 前缀，避免多批场景 id 撞车 */
  idPrefix?: string
  /** 强制归入某一幕（分卷编译时一批一幕） */
  actId?: string
  actTitle?: string
  /** 单批最多接受几场 */
  maxScenes?: number
  /**
   * 大纲趟：只要结构（幕 / 场景 / 出处 / 目标），不要选项。
   *
   * 过去一次调用既写结构又写选项，输出预算被思维链吃穿时只能靠「少写几场」来救，
   * 结果是书被摊成更少的场景、每场两万字。拆成两趟之后，大纲趟的输出小得多，
   * 选项交给「逐场选项趟」（coerceSceneBranches）分批写。
   */
  outline?: boolean
}

export function coerceLevel(raw: Record<string, unknown>, options: LevelOptions = {}): {
  acts: Act[]
  scenes: Scene[]
  endings: Ending[]
  systems: { stats: StatDef[]; clocks: ClockDef[] }
  opening: { sceneId: string; situation: string; hook: string }
  victory: string
  defeat: string
} | null {
  const prefix = options.idPrefix ?? ''
  const maxScenes = Math.min(60, Math.max(4, options.maxScenes ?? 12))
  const rawScenes = list(raw['scenes'])
  if (!rawScenes.length) return null
  const seen = new Set<string>()
  const scenes: Scene[] = []

  for (let i = 0; i < rawScenes.length && scenes.length < maxScenes; i++) {
    const sc = rec(rawScenes[i])
    const title = s(sc['title']).slice(0, 30) || `第${scenes.length + 1}幕`
    let id = `${prefix}${s(sc['id']) || `scene_${scenes.length + 1}`}`
    if (seen.has(id)) id = `${prefix}scene_${scenes.length + 1}`
    seen.add(id)
    const check = rec(sc['check'])
    const statKey = s(check['stat'])
    const hasCheck = Object.keys(check).length > 0 && Boolean(s(check['success']) || s(check['failure']))
    scenes.push({
      id,
      actId: options.actId ?? `${prefix}${s(sc['actId']) || 'act_1'}`,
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
      passage: strList(sc['passage'], 8),
      lines: [],
      script: [],
    })
  }

  const ids = new Set(scenes.map((sc) => sc.id))
  for (let i = 0; i < scenes.length; i++) {
    const sc = scenes[i]!
    sc.exits = sc.exits
      .map((e) => ({ ...e, to: `${prefix}${e.to}` }))
      .filter((e) => ids.has(e.to) && e.to !== sc.id)
    if (!sc.exits.length) {
      const next = scenes[(i + 1) % scenes.length]
      if (next && next.id !== sc.id) sc.exits.push({ to: next.id, label: '继续往前', condition: '无' })
      else if (scenes.length > 1) sc.exits.push({ to: scenes[0]!.id, label: '回到起点', condition: '无' })
    }
    sc.mustEvents = sc.mustEvents.length ? sc.mustEvents : sc.beats.slice(0, 3)
    if (options.outline) {
      /* 大纲趟不写选项：留给逐场选项趟 */
      sc.branches = []
      continue
    }
    // 分支：编译期就把目标定死，悬空的直接丢掉，保证每一场至少有一条可走的路
    sc.branches = sc.branches
      .map((b) => ({ ...b, to: `${prefix}${b.to}` }))
      .filter((b) => ids.has(b.to))
    if (!sc.branches.length) {
      sc.branches = sc.exits.slice(0, 3).map((e, k) => ({
        id: `br_${sc.id}_${k + 1}`,
        text: e.label,
        intent: '顺着原典往下走',
        kind: 'canon' as const,
        to: e.to,
        by: 'levelwright' as const,
        evidence: '由这一场的出口合成：模型没给选项时，至少保证有一条路能往下走',
        covers: k < sc.mustEvents.length ? [k] : [],
      }))
    }
    enforceCanon(sc, scenes[i + 1]?.id)
  }

  const rawActs = list(raw['acts'])
  const actIds = new Set(scenes.map((sc) => sc.actId))
  for (const sc of scenes) if (!actIds.has(sc.actId)) sc.actId = options.actId ?? `${prefix}act_1`
  const acts: Act[] = []
  if (options.actId && options.actTitle) {
    // 分卷编译：这一批就是这一幕，不再让模型自己分幕
    acts.push({
      id: options.actId,
      title: options.actTitle.slice(0, 24),
      summary: s(rec(raw['act'])['summary']).slice(0, 200) || `这一幕涵盖第 ${s(rec(raw['act'])['chapterRange']) || ''} 章。`,
      sceneIds: scenes.map((sc) => sc.id),
      chapterRange: [1, 1],
    })
  } else {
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
      sceneId: ids.has(`${prefix}${s(opening['sceneId'])}`) ? `${prefix}${s(opening['sceneId'])}` : first.id,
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
const BRANCH_ORIGINS = new Set(['levelwright', 'threadweaver', 'branchsmith', 'author'])
/** 出现在「某某说」前面却不可能是名字的字（功能字、助词、副词）。 */
const NOT_NAME_CHAR = new Set('的了着过是没有不很就都也和与在把被让给对从向将或而但么呢吧啊之乎者也其此该又再还便却只才更最太仍已曾忽不没'.split(''))

/**
 * 保证一场里恰好一条 canon。
 *
 * 「顺着原典往下走」必须只有一条：两条 canon 意味着玩家可以绕过原典自己换主线，
 * 而 chainCanon 只认第一条，体检也说不清哪条才是主线。
 * 规则：优先保留「指向下一场」的那条；没有就保留第一条 canon；一条都没有就把第一条提为 canon。
 * 其余的降级成 side（secret / leave 不动——它们本来就不是主线）。
 */
export function enforceCanon(scene: Scene, nextId?: string): void {
  const list = scene.branches
  if (!list.length) return
  const canons = list.filter((b) => b.kind === 'canon')
  const keep =
    canons.find((b) => nextId && b.to === nextId) ??
    (nextId ? list.find((b) => b.to === nextId && b.kind !== 'leave') : undefined) ??
    canons[0] ??
    list.find((b) => b.kind !== 'leave') ??
    list[0]!
  for (const b of list) {
    if (b === keep) b.kind = 'canon'
    else if (b.kind === 'canon') b.kind = 'side'
  }
}

export function coerceBranch(raw: unknown, index: number): Branch | null {
  const b = rec(raw)
  const text = s(b['text']).slice(0, 60)
  if (!text) return null
  /* 模型漏写 kind 时不能默认 canon：默认成主线正是「一场两条 canon」的来源。
     真正的 canon 由 enforceCanon 决定。 */
  const kind = BRANCH_KINDS.has(s(b['kind'])) ? (s(b['kind']) as Branch['kind']) : 'side'
  const toRaw = b['to']
  const req = rec(b['requires'])
  const reqStat = s(req['stat'])
  const requirements = {
    ...(CHECK_STATS.has(reqStat) ? { stat: reqStat } : {}),
    ...(Number.isFinite(Number(req['min'])) ? { min: clamp(Math.round(n(req['min'], 0)), 0, 20) } : {}),
    ...(s(req['flag']) ? { flag: s(req['flag']).slice(0, 40) } : {}),
    ...(s(req['item']) ? { item: s(req['item']).slice(0, 40) } : {}),
    ...(s(req['visited']) ? { visited: s(req['visited']).slice(0, 40) } : {}),
    ...(s(req['avatar']) ? { avatar: s(req['avatar']).slice(0, 40) } : {}),
    ...(s(req['talent']) ? { talent: s(req['talent']).slice(0, 40) } : {}),
  }
  const check = rec(b['check'])
  const checkStat = s(check['stat'])
  // 游玩期不生成场景：没有目标的选项等于死路，直接丢掉
  const to = typeof toRaw === 'string' ? toRaw.trim().slice(0, 40) : ''
  if (!to) return null
  const by = BRANCH_ORIGINS.has(s(b['by'])) ? (s(b['by']) as BranchOrigin) : 'levelwright'
  /*
   * 「隐秘」必须真的是隐秘的。
   *
   * 模型很爱把稍微聪明一点的动作标成 secret，却不给任何条件——结果它和普通岔路
   * 长得一模一样，甚至因为排除顺序被排到后面。这里直接降级成 side：
   * 一条谁都能走的路就不该挂着「隐秘」的牌子。（作者手动加的分支不走这条清洗。）
   */
  const gated = Object.keys(requirements).length > 0
  const finalKind: Branch['kind'] = kind === 'secret' && !gated && by !== 'author' ? 'side' : kind
  return {
    id: s(b['id']).slice(0, 40) || `br_${index + 1}`,
    text,
    intent: s(b['intent']).slice(0, 80) || '推进',
    kind: finalKind,
    to,
    by,
    ...(s(b['evidence']) ? { evidence: s(b['evidence']).slice(0, 160) } : {}),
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

/* ─────────────────────────── 逐场选项趟 ─────────────────────────── */

export interface SceneBranchContext {
  /** 这一场的 id（选项 id 用它做前缀） */
  sceneId: string
  /** 合法目标：别的场景 id + 本场 id（「读完这一场再选」用） */
  targets: string[]
  /** 顺着原典该去哪一场（用来定 canon） */
  nextId?: string
  /** 这一场已经有的选项文字（避免重复生成） */
  existingText?: string[]
}

/**
 * 逐场选项趟：给一场写 2-5 条选项。
 *
 * 与 coerceLevel 的区别：这里只管一场，目标集合是显式给的，
 * 所以模型写不出悬空目标；canon 由 enforceCanon 收口，保证恰好一条。
 */
export function coerceSceneBranches(raw: Record<string, unknown>, ctx: SceneBranchContext): Branch[] | CoerceFailure {
  const arr = Array.isArray(raw) ? raw : list(raw['branches'])
  const targets = new Set(ctx.targets)
  const taken = new Set((ctx.existingText ?? []).map((x) => x.replace(/\s+/g, '')))
  const out: Branch[] = []
  const dropped: string[] = []
  for (let i = 0; i < arr.length && out.length < 5; i++) {
    const b = coerceBranch(arr[i], out.length)
    if (!b) continue
    if (!targets.has(b.to)) {
      dropped.push(`「${b.text}」指向 ${b.to}，不在可选目标里`)
      continue
    }
    /*
     * 章末选项里 to 指向本场 = 死选项。
     *
     * 它出现时本场已经读到最后一个字：选了它，读出来的是空段落、选项原样再出现、
     * 场景也不换。模型真正想写的是「先做这件事，然后接着往下读」，
     * 这里替它接到 nextId 上。最后一场没有 nextId，保持原样——那里本来就只剩结局。
     * （段内选择点里 to 指向本场是合法的，那是「读完这一场再选」，不在这里处理。）
     */
    if (b.to === ctx.sceneId && ctx.nextId && ctx.nextId !== ctx.sceneId) b.to = ctx.nextId
    const key = b.text.replace(/\s+/g, '')
    if (taken.has(key)) continue
    taken.add(key)
    b.id = `br_${ctx.sceneId}_${out.length + 1}`
    out.push(b)
  }
  if (!out.length) {
    return coerceFail(
      `branches 里没有一条能用：每条都要有 text 和 to，to 必须是这些场景 id 之一：${ctx.targets.join(' / ')}`,
      ...dropped.slice(0, 3),
    )
  }
  const holder: Scene = { id: ctx.sceneId, branches: out } as Scene
  enforceCanon(holder, ctx.nextId)
  return out
}

/* ─────────────────────────── 卷宗官：滚动名册与账本 ─────────────────────────── */
export interface RosterContext {
  /** 已经在册的人名与地名（用来去重） */
  knownNames: string[]
  knownPlaces: string[]
  /** 这一卷的章节范围 */
  from: number
  to: number
  /** 已有地点 id（避免新地点 id 撞车） */
  usedLocationIds: string[]
}

export interface RosterOut {
  characters: Character[]
  locations: GameLocation[]
  ledger: VolumeLedger
}

/**
 * 卷宗官：读完一卷，把「这一卷才出场的人 / 地方」补进名册，并写一句账本。
 *
 * 世界与人物最初是抽 6% 的章节定的，却要覆盖全书——后半本新出场的人
 * 在选项里就没有身份。这里按卷滚动补齐，且**绝不产生第二个 player**：
 * 新人只能是 ally / antagonist / neutral。
 */
export function coerceRoster(raw: Record<string, unknown>, ctx: RosterContext): RosterOut | CoerceFailure {
  const known = new Set(ctx.knownNames.map((x) => x.replace(/\s+/g, '')))
  const knownPlaces = new Set(ctx.knownPlaces.map((x) => x.replace(/\s+/g, '')))
  const usedIds = new Set(ctx.usedLocationIds)

  const rawCast = list(raw['characters'])
  /* 这一卷可能一个人都没新出场——那不是错误，账本照样要写。
     coerceCast 面对空表会失败，所以这里先挡一道。 */
  const castOut = rawCast.length ? coerceCast({ characters: rawCast }, []) : []
  const cast: Character[] = isCoerceFailure(castOut) ? [] : castOut
  /* 首次出场章：模型给了就用，没给就按「这一卷的开头」算 */
  const firstOf = new Map<string, number>()
  for (const item of rawCast) {
    const r = rec(item)
    const name = s(r['name']).replace(/\s+/g, '')
    const ch = Math.round(n(r['firstChapter'], ctx.from))
    if (name && ch > 0) firstOf.set(name, ch)
  }
  const characters: Character[] = []
  const seenNames = new Set<string>()
  for (const c of cast) {
    const key = c.name.replace(/\s+/g, '')
    if (known.has(key) || seenNames.has(key)) continue
    seenNames.add(key)
    c.role = c.role === 'player' ? 'ally' : c.role
    c.firstChapter = clamp(firstOf.get(key) ?? ctx.from, 1, 99999)
    characters.push(c)
    if (characters.length >= 6) break
  }

  const places = coerceMap({ locations: list(raw['locations']) })
  const locations: GameLocation[] = []
  if (!isCoerceFailure(places)) {
    for (const l of places) {
      const key = l.name.replace(/\s+/g, '')
      if (knownPlaces.has(key)) continue
      knownPlaces.add(key)
      let id = l.id
      let suffix = 2
      while (usedIds.has(id)) {
        id = `${l.id}_${suffix}`
        suffix += 1
      }
      usedIds.add(id)
      locations.push({ ...l, id, firstChapter: clamp(Math.round(n(l.firstChapter, ctx.from)), 1, 99999) })
      if (locations.length >= 5) break
    }
  }

  const ledgerRaw = rec(raw['ledger'])
  const ledger: VolumeLedger = {
    from: ctx.from,
    to: ctx.to,
    summary: s(ledgerRaw['summary']).slice(0, 240) || `第 ${ctx.from}–${ctx.to} 章`,
    present: strList(ledgerRaw['present'], 8),
    departed: strList(ledgerRaw['departed'], 8),
    open: strList(ledgerRaw['open'], 6),
    closed: strList(ledgerRaw['closed'], 6),
  }
  if (!characters.length && !locations.length && !s(ledgerRaw['summary'])) {
    return coerceFail(
      '这一卷既没有新出场的人物/地点，也没有账本摘要——至少要给出 ledger.summary（这一卷发生了什么）',
    )
  }
  return { characters, locations, ledger }
}

/* ─────────────────────────── 段内选择点 ─────────────────────────── */

export interface CheckpointContext {
  scene: Scene
  /** 合法目标：别的场景 id + 本场 id */
  targets: string[]
  /** 顺着原典该去哪一场 */
  nextId?: string
}

/**
 * 段内选择点：读到某一句就能选，不必等整章读完。
 *
 * 锚点必须逐字取自本场正文（12-40 字），系统据此算出它落在第几段——
 * 锚点对不上就丢掉这个选择点，绝不凭空插一个位置。
 * 选择点里的 `to` 指向本场 = 「读完这一场再选」；指向别的场景 = 现在就跳过去。
 */
export function coerceCheckpoints(raw: Record<string, unknown>, ctx: CheckpointContext): Checkpoint[] | CoerceFailure {
  const arr = Array.isArray(raw) ? raw : list(raw['checkpoints'])
  const targets = new Set(ctx.targets)
  const text = ctx.scene.passage
  const out: Checkpoint[] = []
  const dropped: string[] = []
  const seenAnchors = new Set<string>()

  for (let i = 0; i < arr.length && out.length < 3; i++) {
    const cp = rec(arr[i])
    const anchor = s(cp['anchor']).slice(0, 40)
    if (anchor.length < 12) {
      dropped.push(`第 ${i + 1} 个选择点的 anchor 只有 ${anchor.length} 字，至少要 12 字`)
      continue
    }
    const para = text.findIndex((p) => p.includes(anchor))
    if (para < 0) {
      dropped.push(`anchor「${anchor.slice(0, 16)}…」在这一场的正文里逐字找不到`)
      continue
    }
    if (seenAnchors.has(anchor)) continue
    seenAnchors.add(anchor)

    const branches: Branch[] = []
    const taken = new Set<string>()
    for (let k = 0; k < list(cp['branches']).length && branches.length < 4; k++) {
      const b = coerceBranch(list(cp['branches'])[k], branches.length)
      if (!b) continue
      if (!targets.has(b.to)) {
        dropped.push(`「${b.text}」指向 ${b.to}，不在可选目标里`)
        continue
      }
      const key = b.text.replace(/\s+/g, '')
      if (taken.has(key)) continue
      taken.add(key)
      b.id = `cp_${ctx.scene.id}_${out.length + 1}_${branches.length + 1}`
      branches.push(b)
    }
    if (!branches.length) continue
    const holder: Scene = { id: ctx.scene.id, branches } as Scene
    enforceCanon(holder, ctx.nextId)
    out.push({
      id: `cp_${ctx.scene.id}_${out.length + 1}`,
      anchor,
      para,
      ...(s(cp['prompt']) ? { prompt: s(cp['prompt']).slice(0, 80) } : {}),
      branches,
    })
  }

  if (!out.length) {
    return coerceFail(
      'checkpoints 里没有一条能用：每条都要有 anchor（逐字取自本场正文的 12-40 字）与 branches（至少一条带 to 的选项）',
      ...dropped.slice(0, 3),
    )
  }
  return out.sort((a, b) => a.para - b.para)
}

/* ─────────────────────────── 运行时 ─────────────────────────── */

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

/* ─────────────────────────── 主角与能力 ─────────────────────────── */

/** 校验主角时要用到的「这本书里真实存在的东西」。 */
export interface AvatarContext {
  characters: Character[]
  items: Item[]
  /** 合法属性键（systems.stats） */
  statKeys: string[]
  /** 合法时钟键（systems.clocks） */
  clockKeys: string[]
  /** 全部场景 id，用于校验 unlocks 指向的分支所属场景 */
  sceneIds?: string[]
  /** 已有分支 id，用于校验 unlocks 是否真的解锁得到东西 */
  branchIds?: string[]
  /** 某个属性键的合理下限，避免把能力写成「洞察 +9」 */
  maxBonus?: number
}

/** 能力的数值必须是「小」的：一项能力给一点改变，不是给一次翻盘。 */
function smallDelta(raw: unknown, ctx: AvatarContext): StateDelta | undefined {
  const src = rec(raw)
  if (!Object.keys(src).length) return undefined
  const delta = coerceDelta(src)
  const statKeys = new Set(ctx.statKeys)
  const clockKeys = new Set(ctx.clockKeys)
  if (delta.stats) {
    const kept: Record<string, number> = {}
    for (const [k, v] of Object.entries(delta.stats)) {
      /* 只认这本书里真的有的属性键：模型编一个「luck」出来，界面上就没地方显示它 */
      if (statKeys.has(k) && v !== 0) kept[k] = clamp(v, -3, 3)
    }
    if (Object.keys(kept).length) delta.stats = kept
    else delete delta.stats
  }
  if (delta.clocks) {
    const kept: Record<string, number> = {}
    for (const [k, v] of Object.entries(delta.clocks)) {
      if (clockKeys.has(k) && v !== 0) kept[k] = clamp(v, -2, 2)
    }
    if (Object.keys(kept).length) delta.clocks = kept
    else delete delta.clocks
  }
  /* 能力和道具只在「这本书真的有这件东西」时才成立 */
  if (delta.inventoryAdd) {
    const itemIds = new Set(ctx.items.map((it) => it.id))
    const kept = delta.inventoryAdd.filter((x) => itemIds.has(x.itemId))
    if (kept.length) delta.inventoryAdd = kept
    else delete delta.inventoryAdd
  }
  return Object.keys(delta).length ? delta : undefined
}

function coerceTalent(raw: unknown, index: number, ctx: AvatarContext, usedIds: Set<string>): Talent | null {
  const t = rec(raw)
  const blurb = s(t['blurb']).slice(0, 60)
  const name = s(t['name']).slice(0, 20)
  /* 既没有名字也没有一句话解释的能力，玩家在选择界面上看不到任何信息 */
  if (!name && !blurb) return null
  let id = s(t['id']).slice(0, 40) || `tal_${index + 1}`
  if (usedIds.has(id)) id = `${id}_${index + 1}`
  usedIds.add(id)

  const statKeys = new Set(ctx.statKeys)
  const bonusRaw = rec(t['bonus'])
  const bonusStat = s(bonusRaw['stat'])
  const bonusValue = Math.round(n(bonusRaw['value'], 0))
  const bonus =
    statKeys.has(bonusStat) && bonusValue !== 0
      ? { stat: bonusStat, value: clamp(bonusValue, 1, Math.max(1, ctx.maxBonus ?? 3)) }
      : undefined

  const grant = smallDelta(t['grant'], ctx)

  /* unlocks 只保留真实存在的分支 id：写了却解锁不到东西，是最伤人的空头能力 */
  const knownBranches = ctx.branchIds ? new Set(ctx.branchIds) : null
  const unlocks = strList(t['unlocks'], 6).filter((x) => (knownBranches ? knownBranches.has(x) : true))

  if (!bonus && !grant && !unlocks.length) return null

  return {
    id,
    name: name || blurb.slice(0, 8),
    blurb: blurb || name,
    desc: s(t['desc']).slice(0, 300) || blurb || name,
    ...(grant ? { grant } : {}),
    ...(bonus ? { bonus } : {}),
    ...(unlocks.length ? { unlocks } : {}),
  }
}

/**
 * 校验「可以扮演的人」。
 *
 * 三件必须由代码兜底的事：
 * 1. characterId 必须真的在人物表里——主角的名字要出现在原文里，否则「忠于原文」就是假的。
 * 2. 一项能力都不成立的人不能进候选（玩家点了会发现什么都没发生）。
 * 3. 至少两个人，否则「选择主角」这个功能等于不存在。
 */
export function coerceAvatars(raw: Record<string, unknown>, ctx: AvatarContext): Avatar[] | null {
  const arr = Array.isArray(raw) ? raw : list(rec(raw)['avatars'])
  const byId = new Map(ctx.characters.map((c) => [c.id, c]))
  const usedCharIds = new Set<string>()
  const usedTalentIds = new Set<string>()
  const usedAvatarIds = new Set<string>()
  const out: Avatar[] = []

  for (const entry of arr) {
    if (out.length >= 5) break
    const a = rec(entry)
    const characterId = s(a['characterId'])
    if (!characterId || !byId.has(characterId) || usedCharIds.has(characterId)) continue
    let avatarId = s(a['id']).slice(0, 40) || `av_${out.length + 1}`
    if (usedAvatarIds.has(avatarId)) avatarId = `${avatarId}_${out.length + 1}`

    const talentArr = list(a['talents'])
    const talents: Talent[] = []
    for (let i = 0; i < talentArr.length && talents.length < 3; i++) {
      const t = coerceTalent(talentArr[i], usedTalentIds.size, ctx, usedTalentIds)
      if (t) talents.push(t)
    }
    /* 没有一项能力立得住的人不做候选：选了他会发现「能力」这一栏是空的 */
    if (!talents.length) continue

    const stats: Record<string, number> = {}
    const statKeys = new Set(ctx.statKeys)
    for (const [k, v] of Object.entries(rec(a['stats']))) {
      const num = Math.round(n(v, 0))
      if (statKeys.has(k) && num !== 0) stats[k] = clamp(num, -3, 3)
    }
    const itemIds = new Set(ctx.items.map((it) => it.id))
    const items = strList(a['items'], 4).filter((x) => itemIds.has(x))
    const focusIds = new Set(byId.keys())
    const focus = strList(a['focus'], 4).filter((x) => focusIds.has(x) && x !== characterId)

    usedCharIds.add(characterId)
    usedAvatarIds.add(avatarId)
    out.push({
      id: avatarId,
      characterId,
      situation: s(a['situation']).slice(0, 200) || byId.get(characterId)?.appearance.slice(0, 60) || '',
      drive: s(a['drive']).slice(0, 160) || byId.get(characterId)?.motivation.slice(0, 60) || '',
      ...(Object.keys(stats).length ? { stats } : {}),
      ...(items.length ? { items } : {}),
      ...(focus.length ? { focus } : {}),
      talents,
    })
  }

  /* 一个人还不够「选」：这种情况下退回老行为（系统按 role 推一个默认主角） */
  return out.length >= 2 ? out : null
}

/** 人物支线编织师的一批产出：每个场景追加几条专属分支。 */
export interface ThreadOut {
  sceneId: string
  branches: Branch[]
}

export interface ThreadResult {
  threads: ThreadOut[]
  note: string
}

/**
 * 校验「人物专属分支」。
 *
 * 与普通分支不同，这里有一条额外的硬约束：**必须有 requires.avatar 或 requires.talent**。
 * 没有限定的分支等于人人都能走，那是关卡设计师的活；混进来只会让「不同主角玩出
 * 不同的故事」这个承诺悄悄失效。
 */
export function coerceThreads(
  raw: Record<string, unknown>,
  ctx: AvatarContext & { sceneIds: string[]; existingText?: Set<string>; avatarIds?: string[] },
): ThreadResult | null {
  const sceneIds = new Set(ctx.sceneIds)
  const avatarIds = ctx.avatarIds?.length ? new Set(ctx.avatarIds) : null
  const arr = Array.isArray(raw) ? raw : list(raw['threads'])
  const threads: ThreadOut[] = []
  const seenText = new Set(ctx.existingText ?? [])
  const seenBranchIds = new Set<string>()

  for (const entry of arr) {
    const t = rec(entry)
    const sceneId = s(t['sceneId'])
    if (!sceneId || !sceneIds.has(sceneId)) continue
    const branches: Branch[] = []
    for (const b of list(t['branches'])) {
      const parsed = coerceBranch(b, seenBranchIds.size)
      if (!parsed) continue
      if (!sceneIds.has(parsed.to)) continue
      const req = rec(rec(b)['requires'])
      const reqAvatar = s(req['avatar'])
      const reqTalent = s(req['talent'])
      /* 没有限定主角/能力的「专属分支」不是专属分支，交给关卡设计师那边去 */
      if (!reqAvatar && !reqTalent) continue
      /* 指向不存在的主角，等于一条谁也走不了的路 */
      if (reqAvatar && avatarIds && !avatarIds.has(reqAvatar)) continue
      const key = parsed.text.replace(/\s+/g, '')
      if (seenText.has(key)) continue
      if (seenBranchIds.has(parsed.id)) parsed.id = `${parsed.id}_${seenBranchIds.size}`
      seenText.add(key)
      seenBranchIds.add(parsed.id)
      branches.push(parsed)
      if (branches.length >= 3) break
    }
    if (branches.length) threads.push({ sceneId, branches })
    if (threads.length >= 24) break
  }

  if (!threads.length) return null
  return { threads, note: s(raw['note']).slice(0, 200) }
}

