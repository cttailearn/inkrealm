/**
 * 本地演绎引擎 · 生成器
 * 每个 task 对应流水线里一个智能体的产出契约。真实模型接入时走的是同一份契约，
 * 因此把 provider 从 inkrealm-local 换成 DeepSeek / Claude，管线不需要改一行。
 */

import type {
  Act,
  Blueprint,
  Branch,
  Character,
  Choice,
  CheckOutcome,
  ClockDef,
  Ending,
  GameLocation,
  GameState,
  GlossaryEntry,
  Item,
  NpcLine,
  Scene,
  StatDef,
  StateDelta,
  WorldBible,
  WorldCore,
  WorldRule,
} from '../../../../shared/types.ts'
import { asArray, asRecord, asString, asStringArray } from '../../util/json.ts'
import { clamp, pick, seeded, splitSentences, truncate } from '../../util/misc.ts'
import { analyzeNovel, pickExcerpt, type Analysis } from './analyze.ts'
import { ambientLine, checkParagraph, closingLine, echoIntent, lexiconFor, moodWord, phrase, sceneParagraph } from './compose.ts'

type Payload = Record<string, unknown>

const S = (v: unknown, d = '') => asString(v, d)
const A = (v: unknown) => asStringArray(v)
const N = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
const rec = (v: unknown): Record<string, unknown> => asRecord(v) ?? {}

const STAT_LABELS: Record<string, string> = { vigor: '元气', will: '心志', insight: '洞察', guile: '机变' }

/** 从已有人物里挑一个在场的，用来写选项文案。 */
function npcNameOf(p: Payload, participants: string[]): string {
  const chars = asArray<Record<string, unknown>>(p['characters'])
  const hit = chars.find((c) => participants.includes(S(c['id'])))
  return S(hit?.['name'], '在场的人')
}

const GENRE_ERA: Record<string, string> = {
  悬疑志怪: '旧历年间的临海城邦，官署与庙堂之外，另有一套不成文的规矩在运转',
  东方奇幻: '灵气未绝的年代，宗门凋敝，旧誓仍在',
  科幻: '拓殖时代末期，轨道与地表之间隔着一条不肯承认的裂缝',
  都市: '当下，一座正在被旧事慢慢渗进来的城市',
  武侠: '刀兵未息的年月，江湖与官府各守半步',
  历史: '一个王朝将倾未倾的冬天',
  叙事: '一个尚未被命名的年代',
}

const RULE_BANK: Record<string, WorldRule[]> = {
  悬疑志怪: [
    { name: '灯照不到的规矩', desc: '凡有灯火处，方可言语。', constraint: '在灯灭处回头者，会看见不该看的东西，洞察永久 -1。' },
    { name: '钟声', desc: '钟响时，一切都得停下来。', constraint: '钟声未歇而继续行动，危机 +2。' },
    { name: '名字', desc: '死者的名字不能连念三遍。', constraint: '念满三遍，将触发一次不可逆的遭遇。' },
  ],
  东方奇幻: [
    { name: '借灵必还', desc: '所借之力终需偿还。', constraint: '每次借力后，元气上限 -1，直到完成一次偿还。' },
    { name: '出鞘', desc: '剑一旦出鞘，必须见血。', constraint: '空手收鞘，心志 -1。' },
    { name: '旧誓', desc: '师门的誓言仍然有效。', constraint: '违背誓言者，所有检定 +1 难度。' },
  ],
  科幻: [
    { name: '双人授权', desc: '关键舱门需要两个人同时确认。', constraint: '单人操作会留下无法抹去的日志痕迹。' },
    { name: '数据不可改', desc: '日志一旦写入，无法真正删除。', constraint: '篡改日志会在后续调查中被回溯。' },
    { name: '静默协议', desc: '某些区域必须关闭全部主动信号。', constraint: '在此区域内通讯，会引来回应。' },
  ],
  都市: [
    { name: '当面', desc: '有些话只能当面说。', constraint: '隔着屏幕说出口的话，不会被认真对待（关系 -1）。' },
    { name: '时机', desc: '很多事的成败只在于谁先说。', constraint: '犹豫超过一回合，主动权转移。' },
    { name: '旧账', desc: '欠下的总会有人来要。', constraint: '危机每累积 5，将出现一次追讨。' },
  ],
}

function ruleBank(genre: string): WorldRule[] {
  return RULE_BANK[genre] ?? RULE_BANK['叙事'] ?? RULE_BANK['都市']!
}

const MOTIVATIONS = [
  '确认一件事到底是不是自己以为的那样',
  '把某个人的名字从名单上划掉',
  '守住一个已经守不住的承诺',
  '找回被拿走的东西——不只是物件',
  '让某段被抹掉的往事重新有证词',
]

const SECRETS = [
  '他比任何人都更早知道那件事的真相，只是没有说。',
  '那一夜他在场，却对所有人说自己不在。',
  '他手上有一样东西，是死者留给他的，而不是他买来的。',
  '他曾亲手写下那份被烧掉的名单。',
  '他答应过一个人，绝不再提那个名字。',
]

const FEARS = ['再一次来不及', '被自己人推出门外', '灯灭之后的那几息', '听见那个声音叫自己的名字', '承认自己也是帮凶']
const VALUES = ['说话算数', '活人比死人重要', '不问不该问的', '欠了就还', '不在背后动手']
const TRAITS = ['寡言', '警觉', '固执', '冷淡但有分寸', '喜欢先听再说', '对细节有病态的敏感']
const VOICES = [
  '短句，几乎不用形容词，重要的话压到最后三个字',
  '语速慢，喜欢用反问，把答案留给对面',
  '话多，用玩笑挡住真正要说的那句',
  '措辞客气，客气里全是距离',
  '常常只说半句，剩下的看对方接不接',
]

function wordsOf(payload: Payload): string {
  const chapters = A(payload['chapters'])
  if (chapters.length) {
    return chapters
      .map((c) => {
        const rec = c as unknown as Record<string, unknown>
        return `${S(rec['title'])}\n${S(rec['text'])}`
      })
      .join('\n\n')
  }
  return S(payload['text']) || S(payload['excerpt'])
}

function analysisOf(payload: Payload): Analysis {
  if (payload['analysis'] && typeof payload['analysis'] === 'object') {
    const a = payload['analysis'] as Analysis
    if (Array.isArray(a.names)) return a
  }
  return analyzeNovel(wordsOf(payload) || S(payload['excerpt']))
}

/* ────────────────────────── world ────────────────────────── */

function genWorld(p: Payload): { world: WorldCore; items: Item[]; glossary: GlossaryEntry[] } {
  const title = S(p['title'], '无名之书')
  const analysis = analysisOf(p)
  const genre = analysis.genres[0] ?? '叙事'
  const rng = seeded(`${title}:world`)
  const places = analysis.places.length ? analysis.places : [{ name: '无名之地', count: 1 }]
  const orgs = analysis.orgs.length ? analysis.orgs : []
  const placesSlice = places.slice(0, 5)

  const geography = placesSlice.map((pl, i) => ({
    name: pl.name,
    desc: pick(
      [
        `${pl.name}的存在比这座城的历史更早。人们说它"一直都在"，却没人说得清是什么时候开始被这样称呼。`,
        `${pl.name}不是个适合久留的地方。来往的人在这里歇脚、交换消息，然后尽快离开。`,
        `关于${pl.name}，能确认的只有方位和它曾经的名字——后者如今已经很少有人提起。`,
        `${pl.name}看上去平常，但熟悉的人会绕开某些时辰经过。`,
        `${pl.name}在这一带意味着某种边界：过了这里，规矩就不一样了。`,
      ],
      rng,
    ) + (i === 0 ? '故事从这里开始。' : ''),
  }))

  const factions = orgs.length
    ? orgs.slice(0, 4).map((o, i) => ({
        id: `fac_${i + 1}`,
        name: o.name,
        goal: pick(['守住眼下这点秩序', '把该收的东西收回来', '让某些事永远不被翻出来', '扩大自己的地盘与话语权'], rng),
        stance: pick(['表面合作，实则提防', '与你敌对但暂时不动手', '中立，只认利益', '愿意帮你，前提是你不问为什么'], rng),
        desc: `${o.name}在这件事里不可能置身事外。它有自己的账要算，也有自己的伤要遮。`,
      }))
    : [
        { id: 'fac_1', name: '官面上的那一方', goal: '把事压下去', stance: '提防', desc: '他们希望这件事没有发生过。' },
        { id: 'fac_2', name: '暗处的那一方', goal: '把事推向某个结果', stance: '敌对', desc: '他们比谁都更早开始准备。' },
      ]

  const conflicts = analysis.themes.slice(0, 3).map((theme, i) => ({
    name: ['旧账重提', '两条路只能走一条', '谁在说谎'][i] ?? `关于${theme}的分歧`,
    sides: factions[0]?.name && factions[1]?.name ? `${factions[0].name} 与 ${factions[1].name}` : '知情者与沉默者',
    stakes: pick(
      [
        '一旦挑明，所有还站在原地的关系都会重新排队。',
        '这一步走错，就再没有第二条路。',
        '谁先开口，谁就先失去退路。',
      ],
      rng,
    ),
  }))

  const artifactNames = analysis.artifacts.length
    ? analysis.artifacts.slice(0, 4).map((a) => a.name)
    : ['半枚星盘', '烛录', '鲛人灯']
  const kinds: Item['kind'][] = ['relic', 'lore', 'tool', 'token']
  const items: Item[] = artifactNames.map((name, i) => ({
    id: `item_${i + 1}`,
    name,
    kind: kinds[i % kinds.length]!,
    desc: `${name}。${pick(['边角磨得发亮', '用一块旧布包着', '比看上去轻得多', '上面有一道很新的划痕'], rng)}。`,
    significance: pick(
      [
        '它是这件事留下的唯一物证。',
        '它本来不该在活人手里。',
        '拿走它的人，等于替它承担了后面的账。',
        '它证明有人比所有人更早来过。',
      ],
      rng,
    ),
    power: pick(
      ['在灯下能照出纸上被刮掉的字', '能让人说一句真话，只有一句', '让持有者在一次检定上重掷一次', '指向某个方向的微弱偏移'],
      rng,
    ),
  }))
  const glossary: GlossaryEntry[] = analysis.keywords.slice(0, 5).map((term) => ({
    term,
    category: '地名风物',
    definition: pick(
      [
        `${term}在这部小说里有更具体的所指，玩家迟早会碰到。`,
        `关于${term}，能被确认的说法只有一半是真的。`,
        `${term}是这地方的人心照不宣的暗号。`,
      ],
      rng,
    ),
  }))

  return {
    world: {
      name: `${placesSlice[0]?.name ?? title}之境`,
      era: GENRE_ERA[genre] ?? GENRE_ERA['叙事']!,
      synopsis: `${analysis.tone}。在${placesSlice[0]?.name ?? '此地'}，${analysis.themes.join('、')}这几件事缠在一起，被一层一层压在日常下面。你想要的那个答案，代价大概比想象中重。`,
      geography,
      factions,
      rules: ruleBank(genre),
      conflicts: conflicts.length ? conflicts : [{ name: '沉默的对峙', sides: '知情者与不知情者', stakes: '真相只值一次机会。' }],
    },
    items,
    glossary,
  }
}

function genCompiler(p: Payload): { logline: string; genre: string[]; tone: string; themes: string[] } {
  const analysis = analysisOf(p)
  const title = S(p['title'], '无名之书')
  const rng = seeded(`${title}:compiler`)
  const lead = analysis.names[0]?.name ?? '有人'
  const place = analysis.places[0]?.name ?? '这里'
  return {
    logline: `${lead}想要弄清${analysis.themes[0] ?? '一件旧事'}的真相，却发现${place}上的每个人都在替同一个谎言守口。`,
    genre: analysis.genres.slice(0, 2),
    tone: analysis.tone,
    themes: analysis.themes.length ? analysis.themes : ['真相', '代价'],
  }
}

/* ────────────────────────── cast ────────────────────────── */

function genCharacters(p: Payload): { characters: Character[] } {
  const analysis = analysisOf(p)
  const world = (p['world'] ?? {}) as WorldCore
  const genre = analysis.genres[0] ?? '叙事'
  const picked: string[] = []
  const used = new Set<string>()
  for (const n of analysis.names) {
    const name = n.name.trim()
    if (name.length < 2 || used.has(name)) continue
    used.add(name)
    picked.push(name)
    if (picked.length >= 5) break
  }
  const fallbacks = ['沈砚', '顾云桡', '阿箬', '裴九郎', '徐婆婆', '无名少年']
  for (const f of fallbacks) {
    if (picked.length >= 4) break
    if (used.has(f)) continue
    used.add(f)
    picked.push(f)
  }
  const names = picked
  const rng = seeded(`${S(p['title'])}:cast`)
  const roles = ['player', 'ally', 'antagonist', 'neutral', 'neutral', 'neutral'] as const

  const characters = names.slice(0, 6).map((name, i) => {
    const r = roles[i] ?? 'neutral'
    const hue = Math.floor(rng() * 360)
    return {
      id: `char_${i + 1}`,
      name,
      aliases: rng() > 0.6 ? [`${name[0]}${rng() > 0.5 ? '兄' : '姑娘'}`] : [],
      role: r,
      title: pick(['观星人', '掌印', '摆渡人', '提举', '守门人', '行商', '游医', '旧吏'], rng),
      age: pick(['二十上下', '三十余岁', '四十出头', '看不出年纪'], rng),
      appearance: pick(
        [
          `穿一件洗得发旧的${pick(['青', '灰', '黑'], rng)}色长衣，右手虎口有一道旧痕。`,
          `眉眼很静，说话时几乎不动，只有手指会不自觉地在袖口摩挲。`,
          `身形偏瘦，站姿总是微微侧着，像随时准备让开半步。`,
          `衣饰干净得过分，像刻意把自己从这地方摘出去。`,
        ],
        rng,
      ),
      personality: {
        traits: [pick(TRAITS, rng), pick(TRAITS, rng)],
        values: [pick(VALUES, rng), pick(VALUES, rng)],
        fears: [pick(FEARS, rng)],
        voice: pick(VOICES, rng),
      },
      motivation: r === 'player' ? '弄清楚那一夜到底发生了什么——以及自己为什么还活着。' : pick(MOTIVATIONS, rng),
      secret: pick(SECRETS, rng),
      relationships: [],
      arc: {
        start: r === 'player' ? '带着一个不肯说出口的疑问出场。' : '以旁观者的身份出现，态度不明。',
        turn: pick(['在某件事上被逼着选边。', '为了守住一句话，说了第一个谎。', '发现自己的立场从一开始就被人利用了。'], rng),
        end: pick(['终于承认自己也是这台机器的一部分。', '把该说的说完，然后离开。', '选择了一个让所有人都不满意的答案。'], rng),
      },
      stats: {
        武略: 3 + Math.floor(rng() * 6),
        机变: 3 + Math.floor(rng() * 6),
        心性: 3 + Math.floor(rng() * 6),
        识见: 3 + Math.floor(rng() * 6),
      },
      hue,
    }
  })
  return { characters }
}

/* ────────────────────────── cartographer ────────────────────────── */

function genCartography(p: Payload): { locations: GameLocation[] } {
  const analysis = analysisOf(p)
  const world = (p['world'] ?? {}) as WorldCore
  const rng = seeded(`${S(p['title'])}:map`)

  const names = Array.from(
    new Set([...(world.geography ?? []).map((g) => g.name), ...analysis.places.map((x) => x.name)]),
  ).slice(0, 6)
  if (!names.length) names.push('无名之地')

  const locations: GameLocation[] = names.map((name, i) => ({
    id: `loc_${i + 1}`,
    name,
    region: i === 0 ? '起始地' : i % 2 === 0 ? '城中' : '城外',
    desc: `${name}。${pick(
      [
        '这地方白天也暗，光是从上面漏下来的。',
        '台阶修到一半就停了，剩下的部分被人用木板盖住。',
        '潮气从地底往上冒，墙根长着一层白色的霜。',
        '来往的人都不看对方，像事先约好了。',
      ],
      rng,
    )}`,
    atmosphere: pick(['安静得不像有人常住', '总有风，风里带着咸味', '灯点不亮，也没有人去修', '有一种被看过很久的感觉'], rng),
    connections: [],
    danger: 2 + Math.floor(rng() * 6),
    tags: [i === 0 ? '起始' : '场景', pick(['潮湿', '封闭', '开阔', '隐秘'], rng)],
  }))

  for (let i = 0; i < locations.length; i++) {
    const next = locations[(i + 1) % locations.length]!
    const prev = locations[(i + locations.length - 1) % locations.length]!
    locations[i]!.connections = Array.from(new Set([next.id, prev.id]))
  }

  return { locations }
}

/* ────────────────────────── level ────────────────────────── */

/**
 * 从一章正文里挑出「必须发生的事」。
 * 优先取叙述句（不是对白），按位置均匀取样，保证覆盖整章而不是开头几句。
 */
function canonEvents(text: string, want: number, rng: () => number): string[] {
  const clean = (x: string) => x.trim().replace(/\s+/g, '').replace(/^[」”"』]+/, '').replace(/[「“"『]+$/, '')
  const sentences = splitSentences(text)
    .map(clean)
    .filter((x) => x.length >= 12 && x.length <= 64 && !/^[「“"『]/.test(x))
    // 纯对白里带着引号，作为"叙述"读起来别扭：只剩一句引号话的句子剔掉
    .filter((x) => !/[“”「」『』"]/.test(x))
  const pool = sentences.length ? sentences : splitSentences(text).map((x) => truncate(x.trim(), 60)).filter(Boolean)
  if (!pool.length) return ['这一场，书里只写了一句话。']
  const out: string[] = []
  const step = Math.max(1, Math.floor(pool.length / Math.max(1, want)))
  for (let k = 0; k < want && k * step < pool.length; k++) {
    const cand = pool[Math.min(pool.length - 1, k * step + Math.floor(rng() * Math.min(3, step)))]!
    if (!out.includes(cand)) out.push(cand)
  }
  for (const cand of pool) {
    if (out.length >= want) break
    if (!out.includes(cand)) out.push(cand)
  }
  return out.slice(0, want)
}

function genLevel(p: Payload): {
  acts: Act[]
  scenes: Scene[]
  endings: Ending[]
  systems: { stats: StatDef[]; clocks: ClockDef[] }
  opening: { sceneId: string; situation: string; hook: string }
  victory: string
  defeat: string
} {  const analysis = analysisOf(p)
  const chars = asArray<Record<string, unknown>>(p['characters'])
  const locations = asArray<Record<string, unknown>>(p['locations'])
  const chapters = asArray<Record<string, unknown>>(p['chapters'])
  const rng = seeded(`${S(p['title'])}:level`)

  const locIds = locations.map((l) => S(l['id'])).filter(Boolean)
  const locName = (id: string) => S(locations.find((l) => S(l['id']) === id)?.['name'], '这里')
  const party = chars.filter((c) => S(c['role']) !== 'player').map((c) => S(c['id'])).filter(Boolean)

  const chapterList = chapters.length
    ? chapters.map((c, i) => ({
        title: S(c['title'], `第${i + 1}章`),
        summary: truncate(splitSentences(S(c['text'])).slice(0, 2).join(''), 80),
        text: S(c['text']),
      }))
    : [{ title: '第一章', summary: '', text: '' }]

  const sceneCount = Math.min(8, Math.max(5, chapterList.length))
  const perAct = Math.max(2, Math.ceil(sceneCount / 3))
  const scenes: Scene[] = []

  for (let i = 0; i < sceneCount; i++) {
    const chIndex = Math.min(i, chapterList.length - 1)
    const ch = chapterList[chIndex]!
    const chText = ch.text
    const locId = locIds.length ? locIds[i % locIds.length]! : 'loc_1'
    const actIndex = Math.min(2, Math.floor(i / perAct))
    const participants = party.length ? [party[i % party.length]!] : []
    if (party.length > 1 && rng() > 0.35) participants.push(party[(i + 1) % party.length]!)
    const mustEvents = canonEvents(chText, 3, rng)
    scenes.push({
      id: `scene_${i + 1}`,
      actId: `act_${actIndex + 1}`,
      title: (ch.title.replace(/^第[一二三四五六七八九十百\d]+章[\s　:：]*/, '') || `第${i + 1}幕`).slice(0, 12),
      locationId: locId,
      summary: ch.summary || `你到了${locName(locId)}。有些事必须在这里问清楚。`,
      atmosphere: S(locations.find((l) => S(l['id']) === locId)?.['atmosphere'], '安静'),
      beats: mustEvents.map((e) => truncate(e, 24)),
      participants: Array.from(new Set(participants)),
      objective: pick(['问出那一夜发生了什么', '确认某个人的去向', '找到那样东西', '活着离开这里', '让对方先亮出底牌'], rng),
      exits: [],
      check: {
        stat: pick(['insight', 'will', 'guile', 'vigor'], rng),
        dc: 9 + Math.min(6, i),
        success: pick(['你把话递到了对方不得不接的位置。', '线索自己浮了上来。', '你没有被看见。'], rng),
        failure: pick(['话说重了，门关上了一半。', '有什么东西被你惊动了。', '你留下了痕迹。'], rng),
      },
      mustEvents,
      sourceRef: {
        chapter: Math.min(chapterList.length, chIndex + 1),
        title: ch.title,
        excerpt: truncate(mustEvents.join('') || chText, 220),
      },
      branches: [],
      passage: [],
      lines: [],
      script: [],
    })
  }

  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i]!
    const next = scenes[i + 1]
    const prev = i > 0 ? scenes[i - 1] : undefined
    if (next) s.exits.push({ to: next.id, label: next.title ? `前往${next.title}` : '继续往前', condition: '无' })
    const sameAct = scenes.filter((x) => x.actId === s.actId && x.id !== s.id && x.id !== next?.id)
    let alt: Scene | undefined
    if (sameAct.length && rng() > 0.5) {
      alt = sameAct[Math.floor(rng() * sameAct.length)]!
      s.exits.push({ to: alt.id, label: '绕道去看看', condition: '无' })
    }

    /* 大纲趟不写选项：选项由 task="sceneBranches" 逐场再问一遍。 */
    if (p['outline'] === true) continue

    s.branches = localBranches({
      self: s,
      next,
      prev,
      alt,
      first: scenes[0]!,
      participants: s.participants,
      characters: chars,
      locationName: locName(s.locationId),
      rng,
    })
  }
  if (scenes.length && !scenes[scenes.length - 1]!.exits.length) {
    scenes[scenes.length - 1]!.exits.push({ to: scenes[0]!.id, label: '回到起点', condition: '无' })
  }

  const acts: Act[] = []
  for (let a = 0; a < 3; a++) {
    const own = scenes.filter((s) => s.actId === `act_${a + 1}`)
    if (!own.length) continue
    acts.push({
      id: `act_${a + 1}`,
      title: ['一 · 雾起', '二 · 钟声', '三 · 龙眠'][a] ?? `第${a + 1}幕`,
      summary: pick(
        [
          '一切从一件很小的事开始，小到你几乎可以不管它。',
          '你以为自己在查一件事，其实是在被一件事查。',
          '到了这一步，退回去比往前走更贵。',
        ],
        rng,
      ),
      sceneIds: own.map((s) => s.id),
      chapterRange: [Math.min(chapterList.length, a * perAct + 1), Math.min(chapterList.length, (a + 1) * perAct)],
    })
  }

  const endings: Ending[] = [
    {
      id: 'ending_good',
      title: '把钟停下',
      kind: 'good',
      condition: '在场终场景作出"自己承担"的选择',
      epilogue: '你把手按在钟上。声音停了，整座城的雾在那一瞬退了半尺。有人在你身后轻轻松了口气，像等了很久。',
    },
    {
      id: 'ending_bad',
      title: '另一种晒干方式',
      kind: 'bad',
      condition: '元气归零，或危机累积至上限',
      epilogue: '你听见最后一记钟声。它并不响，只是很长。长到你以为它不会停。',
    },
    {
      id: 'ending_secret',
      title: '第九夜',
      kind: 'secret',
      condition: '在真相揭晓前主动说出那个名字',
      epilogue: '有人在你背后答应了一声。那声音，和你自己的很像。',
    },
  ]

  const first = scenes[0]!
  return {
    acts,
    scenes,
    endings,
    systems: {
      stats: [
        { key: 'vigor', label: '元气', min: 0, max: 20, start: 12, desc: '躯体与精神的总量，归零即败。' },
        { key: 'will', label: '心志', min: 0, max: 10, start: 5, desc: '抵抗恐惧、诱惑与崩溃的力量。' },
        { key: 'insight', label: '洞察', min: 0, max: 10, start: 5, desc: '看破谎言、线索与伏笔的能力。' },
        { key: 'guile', label: '机变', min: 0, max: 10, start: 4, desc: '周旋、欺骗与临场应变的巧力。' },
      ],
      clocks: [
        { key: 'danger', label: '危机', max: 10, start: 0, desc: '累积到顶，局势崩坏。' },
        { key: 'renown', label: '声名', max: 10, start: 0, desc: '你在这方世界里留下的分量。' },
      ],
    },
    opening: {
      sceneId: first.id,
      situation: first.summary,
      hook: pick(
        [
          `第一声钟响的时候，你正数着${locName(first.locationId)}的台阶。`,
          `雾比昨天更靠里了一点。你到${locName(first.locationId)}的时候，没人抬头。`,
          `有人比你更早知道你会来${locName(first.locationId)}。`,
        ],
        rng,
      ),
    },
    victory: '走到终幕，并在最后一刻作出选择。',
    defeat: '元气归零，或危机累积至上限。',
  }
}

/* ────────────────────────── validate ────────────────────────── */

/** 因果校验：找出没有出口的场景、悬空的目标、从不出场的人物。 */
function genValidation(p: Payload): { issues: { severity: string; target: string; message: string; fix: string }[] } {
  const sceneArr = asArray<Record<string, unknown>>(p['scenes'])
  const chars = asArray<Record<string, unknown>>(p['characters'])
  const issues: { severity: string; target: string; message: string; fix: string }[] = []

  const ids = new Set(sceneArr.map((s) => S(s['id'])))
  for (const s of sceneArr) {
    const exits = asArray<Record<string, unknown>>(s['exits'])
    if (!exits.length) {
      issues.push({ severity: 'high', target: S(s['id']), message: '该场景没有任何出口，玩家会卡死。', fix: 'auto:link' })
    }
    for (const e of exits) {
      if (!ids.has(S(e['to']))) {
        issues.push({ severity: 'high', target: S(s['id']), message: `出口指向不存在的场景 ${S(e['to'])}。`, fix: 'auto:prune-exit' })
      }
    }
  }

  const used = new Set(sceneArr.flatMap((s) => asArray<unknown>(s['participants']).map((x) => S(x))))
  for (const c of chars) {
    if (S(c['role']) === 'player') continue
    if (!used.has(S(c['id']))) {
      issues.push({ severity: 'medium', target: S(c['id']), message: `${S(c['name'], '某角色')}从未在任何场景出场。`, fix: 'auto:seed-appearance' })
    }
  }
  return { issues }
}

export function generateLocal(rawJson: string): string {
  let payload: Payload
  try {
    payload = JSON.parse(rawJson) as Payload
  } catch {
    return '这一处暂时看不分明，你先把注意力放回眼前。'
  }
  const task = S(payload['task'])
  switch (task) {
    case 'compiler':
      return JSON.stringify(genCompiler(payload))
    case 'world':
      return JSON.stringify(genWorld(payload))
    case 'cast':
      return JSON.stringify(genCharacters(payload))
    case 'cartographer':
      return JSON.stringify(genCartography(payload))
    case 'avatar':
      return JSON.stringify(genAvatars(payload))
    case 'level':
      return JSON.stringify(genLevel(payload))
    case 'sceneBranches':
      return JSON.stringify(genSceneBranches(payload))
    case 'checkpoints':
      return JSON.stringify(genCheckpoints(payload))
    case 'roster':
      return JSON.stringify(genRoster(payload))
    case 'voice':
      return JSON.stringify(genVoice(payload))
    case 'threads':
      return JSON.stringify(genThreads(payload))
    case 'validate':
      return JSON.stringify(genValidation(payload))
    case 'adapt':
      return JSON.stringify(genAdapt(payload))
    case 'branch':
      return JSON.stringify(genBranches(payload))
    case 'scriptor':
      return JSON.stringify({
        additions: [],
        omissions: [],
        note: '本地引擎只把原文按句子拆开，不补写、不提议删除。',
      })
    default:
      return '……'
  }
}

/* ────────────────────────── avatar（谁可以被扮演） ────────────────────────── */

/**
 * 身份 → 能力库。
 *
 * 本地引擎最容易犯的错，是给四个人配上同一套「看穿谎言」——那样换主角就只剩
 * 换名字。所以能力跟着身份走：守门人的本事是记住谁几点进来，游医的本事是
 * 从气色上看出事，掌印的本事是让一份旧档自己开口。
 *
 * 每项：id 后缀、名字、一句话、描述、作用。作用里的 stat 用占位符 `{stat}`，
 * 由调用方替换成这个人自己的强项，避免四个人的加成完全一样。
 */
const TALENT_BANK: Record<
  string,
  { key: string; name: string; blurb: string; desc: string; prefer: string; make: (s: string) => Record<string, unknown> }[]
> = {
  观星: [
    { key: 'star', name: '认星', blurb: '抬头就知道现在是什么时辰', desc: '别人看天只看见云，{name}看的是云后面的位置。', prefer: 'insight', make: (stat) => ({ bonus: { stat, value: 2 } }) },
    { key: 'night', name: '熬得住夜', blurb: '整夜不睡也不糊涂', desc: '这行当里活下来的人，都欠了自己很多觉。', prefer: 'will', make: (stat) => ({ bonus: { stat, value: 2 } }) },
  ],
  掌印: [
    { key: 'seal', name: '认印', blurb: '一眼分得出真假印', desc: '印泥的厚薄、纸的纹理，{name}摸过太多份。', prefer: 'insight', make: (stat) => ({ bonus: { stat, value: 2 } }) },
    { key: 'ledger', name: '翻旧档', blurb: '知道该去哪一间找哪一页', desc: '库房里的灰会告诉{name}哪一摞没人动过。', prefer: 'guile', make: (stat) => ({ bonus: { stat, value: 2 } }) },
  ],
  摆渡: [
    { key: 'water', name: '听水', blurb: '听得出水底下有没有东西', desc: '{name}在水上待的年份比在岸上长。', prefer: 'insight', make: (stat) => ({ bonus: { stat, value: 2 } }) },
    { key: 'row', name: '一橹到岸', blurb: '再急的水也能把人送过去', desc: '天黑、起雾、有人追——{name}都摇过。', prefer: 'vigor', make: (stat) => ({ bonus: { stat, value: 2 } }) },
  ],
  提举: [
    { key: 'cargo', name: '验货', blurb: '一开箱就知道哪层是假的', desc: '报关单、压舱石、封条的位置，{name}都记得。', prefer: 'insight', make: (stat) => ({ bonus: { stat, value: 2 } }) },
    { key: 'men', name: '叫得动人', blurb: '一句话就能把人调过来', desc: '这城里的差役，多少都欠{name}一顿饭。', prefer: 'guile', make: () => ({ grant: { clocks: { renown: 1 }, flags: { has_backup: true } } }) },
  ],
  守门: [
    { key: 'door', name: '记门', blurb: '记得每个人昨晚几时进来', desc: '门轴、脚印、灯油剩多少，{name}心里有一本账。', prefer: 'insight', make: (stat) => ({ bonus: { stat, value: 2 } }) },
    { key: 'stand', name: '不让过', blurb: '站定的时候没人推得动', desc: '这门{name}守了太久，早就知道怎么站。', prefer: 'vigor', make: (stat) => ({ bonus: { stat, value: 2 } }) },
  ],
  行商: [
    { key: 'price', name: '估价', blurb: '看一眼就知道值几两', desc: '被坑过太多次的人，最后都学会了先看货。', prefer: 'guile', make: (stat) => ({ bonus: { stat, value: 2 } }) },
    { key: 'network', name: '搭线', blurb: '总能找到愿意说一句的人', desc: '{name}的账本上，一半是钱，一半是人。', prefer: 'guile', make: () => ({ grant: { clocks: { renown: 1, danger: -1 } } }) },
  ],
  游医: [
    { key: 'pulse', name: '搭脉', blurb: '从气色上看出瞒着的事', desc: '说什么都行，脉不会说谎。', prefer: 'insight', make: (stat) => ({ bonus: { stat, value: 2 } }) },
    { key: 'kit', name: '药囊', blurb: '手边总有一味用得上', desc: '药囊里的东西不多，但每一样{name}都掂过。', prefer: 'will', make: (stat) => ({ bonus: { stat, value: 2 } }) },
  ],
  旧吏: [
    { key: 'case', name: '翻案', blurb: '旧案里的那一页他一眼认出', desc: '当年经手过的人里，还剩{name}一个。', prefer: 'insight', make: (stat) => ({ bonus: { stat, value: 2 } }) },
    { key: 'procedure', name: '按旧例', blurb: '照规矩办事就没人拦得住', desc: '规矩是死的，会用它的人是活的。', prefer: 'will', make: () => ({ grant: { flags: { knows_rules: true }, stats: { will: 1 } } }) },
  ],
}

/** 这个人属于哪一类身份（用来挑能力库）。 */
function archetypeOf(title: string): string {
  for (const key of Object.keys(TALENT_BANK)) if (title.includes(key)) return key
  return ''
}

/** 不落在任何身份上的人：给一套「通用但差得开」的能力。 */
const GENERIC_TALENTS = [
  { key: 'hard', name: '扛得住', blurb: '挨过一次又一次，还站着', desc: '{name}不是没受过伤，是没停下来。', prefer: 'vigor', make: (stat: string) => ({ bonus: { stat, value: 2 } }) },
  { key: 'patient', name: '等得起', blurb: '别人急的时候他不急', desc: '急着动手的人，先输一半。', prefer: 'will', make: (stat: string) => ({ bonus: { stat, value: 2 } }) },
  { key: 'sharp', name: '记得住', blurb: '只听过一次的名字也不忘', desc: '{name}脑子里存着一堆别人随口说过的话。', prefer: 'insight', make: (stat: string) => ({ bonus: { stat, value: 2 } }) },
]

/**
 * 主角铸形师的离线版。
 *
 * 挑人不看戏份看「有没有得选」：一个手上带旧疤、心里有秘密、开口就要价的人，
 * 比一个从头到尾都在被动挨打的主角更值得扮演。所以这里优先挑
 * title / secret / voice 都写得具体的角色，再按 role 补一个对立面。
 *
 * 能力全部从这本书真实存在的属性键与物件里长出来，不加任何本书没有的数值。
 */
function genAvatars(p: Payload): { avatars: unknown[] } {
  const characters = asArray<Record<string, unknown>>(p['characters'])
  const items = asArray<Record<string, unknown>>(p['items'])
  const stats = asArray<Record<string, unknown>>(p['stats'])
  const clocks = asArray<Record<string, unknown>>(p['clocks'])
  const statKeys = stats.map((s) => S(s['key'])).filter(Boolean)
  const clockKeys = clocks.map((s) => S(s['key'])).filter(Boolean)
  const fallbackStats = statKeys.length ? statKeys : ['vigor', 'will', 'insight', 'guile']
  const rng = seeded(`${S(p['title'])}:avatar`)

  /* 排序：先按「这个人有没有具体的东西可拿」，再按角色分布取人 */
  const scored = characters
    .map((c) => {
      let score = 0
      if (S(c['secret'])) score += 2
      if (S(c['title'])) score += 1
      if (S(rec(c['personality'])['voice'])) score += 1
      if (S(c['role']) === 'player') score += 3
      return { c, score }
    })
    .sort((a, b) => b.score - a.score)

  const picked: Record<string, unknown>[] = []
  const usedChar = new Set<string>()
  for (const { c } of scored) {
    if (picked.length >= 4) break
    const id = S(c['id'])
    if (!id || usedChar.has(id)) continue
    usedChar.add(id)
    picked.push(c)
  }
  if (picked.length < 2) return { avatars: [] }

  const names = picked.map((c) => S(c['name']))
  const statLabel = (key: string) => STAT_LABELS[key] ?? key

  const avatars = picked.map((c, i) => {
    const name = S(c['name'], `第${i + 1}个人`)
    const title = S(c['title'], '来历不明的人')
    const appearance = S(c['appearance'])
    const motivation = S(c['motivation'], '想弄清楚一件事')
    const other = names.filter((n) => n !== name)

    /* 这个人的强项：按人物卡的数值取最高的一项，能力加成落在它上面才有说服力 */
    const sheet = rec(c['stats'])
    const CARD_TO_SYS: Record<string, string> = { 武略: 'vigor', 心性: 'will', 识见: 'insight', 机变: 'guile' }
    let best = ''
    let bestVal = -1
    for (const [card, sys] of Object.entries(CARD_TO_SYS)) {
      const v = N(sheet[card], 0)
      if (v > bestVal && fallbackStats.includes(sys)) {
        bestVal = v
        best = sys
      }
    }
    const main = best || fallbackStats[i % fallbackStats.length]!
    const second = fallbackStats.find((k) => k !== main) ?? main
    const clock = clockKeys.length ? clockKeys[i % clockKeys.length]! : 'danger'
    const gift = items.length ? items[i % items.length]! : null

    /* 能力跟着身份走：同样一套模板，换个人名与强项就是另一种活法。
       加值落在「这项能力本该用到的那一维」上——记门靠的是眼力，不是体力。 */
    const bank = TALENT_BANK[archetypeOf(title)] ?? GENERIC_TALENTS
    const talents: Record<string, unknown>[] = bank.slice(0, 2).map((tpl) => {
      const stat = fallbackStats.includes(tpl.prefer) ? tpl.prefer : main
      return {
        id: `tal_${i + 1}_${tpl.key}`,
        name: tpl.name,
        blurb: tpl.blurb,
        desc: tpl.desc.replace(/\{name\}/g, name),
        ...tpl.make(stat),
      }
    })
    /* 第三项永远留给「物件」：道具是这本书真实有的东西，带着它比再加一条属性更像一回事。
       但一件器物得真的是器物——人名绝不能跑到这里来（否则会出现「随身带着沈砚」）。 */
    const giftName = gift ? S(gift['name']) : ''
    const giftOk = Boolean(gift) && giftName.length >= 2 && !names.some((n) => n.includes(giftName) || giftName.includes(n))
    if (giftOk && gift) {
      talents.push({
        id: `tal_${i + 1}_keepsake`,
        name: `随身带着${giftName}`,
        blurb: '开局就有一件用得上的东西',
        desc: `${S(gift['desc'], '一直带在身上')}——它不是护身符，是${name}还没放下的那件事。`,
        grant: { inventoryAdd: [{ itemId: S(gift['id']), qty: 1 }] },
      })
    } else if (talents.length < 3) {
      /* 没有可带的东西时补一条「这个人暗地里练过的一手」。
         它刻意不做成检定加值——三格里两格都在加同一类数值，选择就变成假的。
         一次性把某一维垫高，是另一种重量：它救不了这一掷，但它让后面每一掷都松一点。 */
      talents.push({
        id: `tal_${i + 1}_grit`,
        name: '暗地里练过',
        blurb: `${statLabel(second)}比看上去结实`,
        desc: `${name}没跟人提过这件事，但一到要用的地方就看出来了。`,
        grant: { stats: { [second]: 2 } },
      })
    }

    /* 处境要写「他此刻站在哪里」，不是重复他的说话方式 */
    const situation = appearance
      ? `${title}。${appearance}`
      : `${title}。${name}站在这里，${clockKeys.length ? '像在等一个不会来的人' : '不急着开口'}。`

    return {
      id: `av_${i + 1}`,
      characterId: S(c['id']),
      situation,
      drive: motivation,
      stats: { [main]: 1 },
      ...(gift ? { items: [S(gift['id'])] } : {}),
      ...(other.length ? { focus: other.slice(0, 2) } : {}),
      talents,
    }
  })

  return { avatars }
}

/* ────────────────────────── threads（按主角织专属分支） ────────────────────────── */

/**
 * 人物支线编织师的离线版。
 *
 * 每个主角在若干场里各得 1 条只有他能走的路。这条路的「专属感」不靠文案，
 * 靠三件事：它指向一个真实存在的场景、它带 requires.avatar、它做的事
 * 与这个人的身份有关（管账的翻账册、守门的看脚印、摆渡的听水声）。
 */
function genThreads(p: Payload): { threads: unknown[]; note: string } {
  const avatars = asArray<Record<string, unknown>>(p['avatars'])
  const scenes = asArray<Record<string, unknown>>(p['scenes'])
  const characters = asArray<Record<string, unknown>>(p['characters'])
  const stats = asArray<Record<string, unknown>>(p['stats'])
  const clocks = asArray<Record<string, unknown>>(p['clocks'])
  const statKeys = stats.map((s) => S(s['key'])).filter(Boolean)
  const clockKeys = clocks.map((s) => S(s['key'])).filter(Boolean)
  const statLabel = (key: string) => STAT_LABELS[key] ?? key
  const byCharId = new Map(characters.map((c) => [S(c['id']), c]))

  if (!avatars.length || scenes.length < 2) {
    return { threads: [], note: '这本书的主角或场景还不够，没织专属支线。' }
  }

  const sceneIds = scenes.map((s) => S(s['id'])).filter(Boolean)
  const byScene = new Map(scenes.map((s) => [S(s['id']), s]))
  const threads: unknown[] = []
  const usedText = new Set<string>(
    scenes.flatMap((s) => asArray<Record<string, unknown>>(s['branches']).map((b) => S(b['text']))).filter(Boolean),
  )

  /** 每一类身份有自己「第一个想到要做的事」，这是专属感的来源。 */
  const VERB: Record<string, string[]> = {
    观星: ['抬头对一次星位', '把星图摊开核一遍', '摸黑走到能看见天的地方'],
    掌印: ['调出那一年的旧档', '按规矩盖一个印', '翻出压在箱底的契书'],
    摆渡: ['听一听水声不对在哪', '把船缆重新系一遍', '沿水边往上走一段'],
    提举: ['查一查这批货的来路', '把市舶司的人叫来问话', '翻那本被改过的账'],
    守门: ['问清他昨夜几时进来', '去看门轴上有没有新痕', '把人留在门房里'],
    行商: ['先算这笔账划不划算', '把货单拿出来对一遍', '托人打听这号人'],
    游医: ['看他手背上的颜色', '问一句他最近睡得怎样', '把药囊摊开'],
    旧吏: ['翻旧案里的那一页', '按旧例问一句话', '找人打听他当年的差事'],
  }
  const verbFor = (title: string): string[] => {
    for (const [key, verbs] of Object.entries(VERB)) if (title.includes(key)) return verbs
    return ['先一步插进去', '绕到后面看一眼', '不问，直接做']
  }

  for (const a of avatars) {
    const avatarId = S(a['id'])
    const charId = S(a['characterId'])
    const person = byCharId.get(charId)
    const name = S(person?.['name'], '这个人')
    const title = S(person?.['title'], '')
    const verbs = verbFor(title)

    /* 每个主角织 2 条，分布在不同的场，尽量落在前中段（后面玩家可能已经走岔了） */
    const slots = scenes.length <= 3 ? [0, 1] : [0, Math.floor(scenes.length / 2)]
    slots.forEach((slot, k) => {
      const scene = scenes[slot]
      if (!scene) return
      const selfId = S(scene['id'])
      const nextIdx = Math.min(sceneIds.length - 1, slot + 1)
      const to = sceneIds[nextIdx] ?? sceneIds[0]
      if (!to) return
      const stat = statKeys.length ? statKeys[(k + avatarIndex(avatars, a)) % statKeys.length]! : 'insight'
      const clock = clockKeys.length ? clockKeys[k % clockKeys.length]! : 'danger'
      const verb = verbs[k % verbs.length]!
      const target = sceneIds[Math.min(sceneIds.length - 1, slot + 2)] ?? to
      const text = `${verb}`
      if (usedText.has(text)) return
      usedText.add(text)

      threads.push({
        sceneId: selfId,
        branches: [
          {
            id: `br_th_${avatarId}_${k}`,
            text,
            intent: k === 0 ? '用本行的法子' : '不必声张',
            kind: k === 0 ? 'side' : 'secret',
            to: k === 0 ? to : target,
            requires: { avatar: avatarId },
            hint: `只有${name}会先想到这一步`,
            check: { stat, dc: 8 + Math.floor(seeded(`${selfId}:${avatarId}:${k}`)() * 5) },
            effects: { stats: { [stat]: 1 }, flags: { [`thread_${avatarId}_${k}`]: true } },
            failEffects: { clocks: { [clock]: 1 } },
          },
        ],
      })
    })
  }

  return {
    threads,
    note: threads.length
      ? `本地引擎给 ${avatars.length} 个主角织了 ${threads.length} 场专属支线。接真实模型可以让它读着原文再想几条。`
      : '没找到合适的地方织专属支线。',
  }
}

/** 主角在名单里的序号，用来错开属性与身份的搭配。 */
function avatarIndex(avatars: unknown[], a: unknown): number {
  const i = avatars.indexOf(a)
  return i < 0 ? 0 : i
}

/* ────────────────────────── 本地:选项文案 ────────────────────────── */

/**
 * 一场的选项：一条跟着原典走、一条绕道回看、一条带检定、一条暗线。
 *
 * 游玩期不生成场景，所以每个 to 都必须落在真实场景上——实在没有下一场就回到起点。
 * 大纲趟（task="level"）与逐场选项趟（task="sceneBranches"）共用这一份逻辑，
 * 免得离线模式在两个地方长出两种风格。
 */
function localBranches(input: {
  self: Scene
  next?: Scene | undefined
  prev?: Scene | undefined
  alt?: Scene | undefined
  first: Scene
  participants: string[]
  characters: Record<string, unknown>[]
  locationName: string
  rng: () => number
}): Branch[] {
  const { self, next, prev, alt, first, participants, characters, locationName, rng } = input
  const stat = self.check?.stat ?? 'insight'
  const statLabel = STAT_LABELS[stat] ?? stat
  const fallbackTo = next?.id ?? first.id
  const sideTo = alt?.id ?? prev?.id ?? fallbackTo
  const npc = (() => {
    const hit = characters.find((c) => participants.includes(S(c['id'])))
    return S(hit?.['name'], '在场的人')
  })()
  return [
    {
      id: `br_${self.id}_canon`,
      text: next ? `往${next.title}去` : '把这一夜走完',
      intent: '跟随原著推进主线',
      kind: 'canon',
      to: fallbackTo,
      by: 'levelwright',
      evidence: next ? `原文顺着往下走就是「${next.title}」` : '已经是最后一场，只能收束',
      covers: [0],
    },
    {
      id: `br_${self.id}_side`,
      text: alt ? `绕去${alt.title}看看` : prev ? `退回${prev.title}再看一眼` : `在${locationName}再走一圈`,
      intent: '岔开主线，先摸清周围',
      kind: 'side',
      to: sideTo,
      by: 'levelwright',
      evidence: '原著这一场没有直接写死下一步，绕道不违背原文',
      covers: [1],
    },
    {
      id: `br_${self.id}_push`,
      text: pick([`把话挑明，当面问清楚`, `直接问${npc}那句话`, `当场翻检那处痕迹`], rng),
      intent: '正面推进，成败看这一下',
      kind: 'side',
      to: fallbackTo,
      by: 'levelwright',
      evidence: '这一场里有人在场，把话挑明是原文里迟早要发生的一步',
      check: { stat, dc: self.check?.dc ?? 11 },
      effects: { stats: { [stat]: 1 } },
      failEffects: { clocks: { danger: 1 }, stats: { will: -1 } },
      covers: [2],
    },
    {
      id: `br_${self.id}_secret`,
      text: pick(['说出那个不该说的名字', '取出怀里那半枚东西', '问一句没人敢问的话'], rng),
      intent: '触到原典之外的暗线',
      kind: 'secret',
      to: alt?.id ?? first.id,
      by: 'levelwright',
      evidence: '原文反复提到过这句没人敢问的话，但始终没让它出口',
      requires: { stat, min: 7 },
      hint: `${statLabel}不足 7，这句话你还问不出口`,
      covers: [1, 2],
    },
  ]
}

/* ────────────────────────── sceneBranches（逐场选项趟） ────────────────────────── */

/**
 * 逐场写选项：离线版按这一场已有的人物、出口与下一场生成。
 *
 * 任务包里给的是 targets（合法目标集合），所以每个 to 都落在真实场景上；
 * 若 targets 里只有自己，就退回「接着往下读」——那也是真实的下一步。
 */
function genSceneBranches(p: Payload): { branches: Branch[] } {
  const scene = asRecord(p['scene'])
  const characters = asArray<Record<string, unknown>>(p['characters'])
  const targets = A(p['targets'])
  const selfId = S(scene['id'])
  const nextId = S(p['nextId']) || (targets.find((t) => t && t !== selfId) ?? '')
  const altId = targets.find((t) => t && t !== selfId && t !== nextId) ?? ''
  const participants = asArray<unknown>(scene['participants']).map((x) => S(x))
  const rng = seeded(`${selfId}:sceneBranches:${targets.join(',')}`)

  const fake = (id: string, title: string): Scene => ({ id, title }) as Scene
  const next = nextId ? fake(nextId, S(p['nextTitle'], '下一处')) : undefined
  const alt = altId ? fake(altId, S(p['alternateTitle'], '另一处')) : undefined
  return {
    branches: localBranches({
      self: { ...(scene as unknown as Scene), id: selfId },
      ...(next ? { next } : {}),
      ...(alt ? { alt } : {}),
      first: fake(targets[0] ?? selfId, '起点'),
      participants,
      characters,
      locationName: S(scene['locationName'], S(scene['title'], '这里')),
      rng,
    }),
  }
}

/* ────────────────────────── checkpoints（段内选择点） ────────────────────────── */

/**
 * 段内选择点：离线版从正文里挑几句「问了话、动了手」的句子作为锚点。
 *
 * 锚点必须逐字来自 passage——引号句、带「问/说/道/忽然/却」的句子优先，
 * 它们本来就是让人想插话的地方。
 */
function genCheckpoints(p: Payload): { checkpoints: unknown[] } {
  const scene = asRecord(p['scene'])
  const passage = A(scene['passage'])
  const targets = A(p['targets'])
  const selfId = S(scene['id'])
  const nextId = S(p['nextId'])
  const participants = asArray<unknown>(scene['participants']).map((x) => S(x))
  const characters = asArray<Record<string, unknown>>(p['characters'])
  const rng = seeded(`${selfId}:checkpoints`)

  /** 从一段里切出一句可用的锚点：12-40 字，尽量以句号结尾 */
  const anchorOf = (para: string): string | null => {
    const sentences = splitSentences(para)
    for (const raw of sentences) {
      const line = raw.replace(/^[\s　]+|[\s　]+$/g, '')
      if (line.length < 12) continue
      return line.slice(0, 40)
    }
    return para.length >= 12 ? para.slice(0, 40) : null
  }

  const hot = (para: string): number => {
    let score = 0
    if (/[“「『"]/.test(para)) score += 3
    if (/[？?]/.test(para)) score += 2
    if (/(忽然|突然|却|但是|竟|原来|终于)/.test(para)) score += 2
    score += Math.min(2, (para.match(/[，,。！？；;]/g) ?? []).length)
    return score
  }

  const ranked = passage
    .map((para, index) => ({ para, index, score: hot(para) }))
    .filter((x) => x.para.length >= 12)
  /* 选择点要铺在整场的阅读线上——只挑最热的几句会把三个选择点全挤进前三段，
     读者刚坐下就被连着问三次。改成按段落区间分段，每段里挑最热的一句。 */
  const want = Math.min(3, Math.max(1, Math.floor(ranked.length / 6)))
  const bucket = Math.max(1, Math.floor(ranked.length / (want + 1)))
  const chosen: typeof ranked = []
  for (let b = 0; b < want; b++) {
    const from = b * bucket + Math.floor(bucket / 3)
    const to = (b + 1) * bucket + Math.floor(bucket / 3)
    const inBucket = ranked.filter((x) => x.index >= from && x.index < to && !chosen.includes(x))
    const best = inBucket.sort((a, b2) => b2.score - a.score || a.index - b2.index)[0]
    if (best) chosen.push(best)
  }
  if (!chosen.length && ranked.length) chosen.push(ranked.sort((a, b2) => b2.score - a.score)[0]!)
  const picked = chosen.sort((a, b2) => a.index - b2.index)

  const out: Record<string, unknown>[] = []
  const statLabelOf = (key: string): string => STAT_LABELS[key] ?? key
  for (const item of picked) {
    const anchor = anchorOf(item.para)
    if (!anchor) continue
    const sceneLike = { ...(scene as unknown as Scene), id: selfId }
    const stat = sceneLike.check?.stat ?? 'insight'
    const dc = sceneLike.check?.dc ?? 11
    const npc = (() => {
      const hit = characters.find((c) => participants.includes(S(c['id'])))
      return S(hit?.['name'], '在场的人')
    })()
    /* 段内的选项全部留在本场：读者读到这一句就停，选完继续读剩下的原文。
       如果把选项指向别的场景，本场后面几十段原文就再也读不到了——
       那正是「不许私自删掉原文」要防的事。 */
    const branches: Branch[] = [
      {
        id: `cpb_${selfId}_read`,
        text: '先读下去',
        intent: '接着读这一场的原文',
        kind: 'canon',
        to: selfId,
        by: 'levelwright',
        evidence: '原文还没读完，往下读是最自然的一步',
      },
      {
        id: `cpb_${selfId}_act`,
        text: pick([`停下来，当面问${npc}那句话`, '把手里那件东西翻过来看清楚', '按住心里的那点犹豫，先不动声色'], rng),
        intent: '在原文这一句上做点什么，成败看这一下',
        kind: 'side',
        to: selfId,
        by: 'levelwright',
        evidence: '原文写到这里正好顿了一下，插一步不违背原文',
        check: { stat, dc },
        effects: { stats: { [stat]: 1 } },
        failEffects: { clocks: { danger: 1 } },
      },
      {
        id: `cpb_${selfId}_secret`,
        text: pick(['说出那个不该说的名字', '问一句没人敢问的话'], rng),
        intent: '触到原典之外的暗线',
        kind: 'secret',
        to: selfId,
        by: 'levelwright',
        evidence: '原文反复提过这句没人敢问的话，却始终没让它出口',
        requires: { stat, min: 7 },
        hint: `${statLabelOf(stat)}不足 7，这句话你还问不出口`,
      },
    ]
    out.push({
      anchor,
      prompt: pick(['你要开口吗？', '到这里，你想做什么？', '停了一下——你要接话吗？'], rng),
      branches,
    })
  }
  return { checkpoints: out }
}

/* ────────────────────────── roster（卷宗官） ────────────────────────── */

/** 卷宗官的离线版：从正文里抽这一卷新出现的名字与地名，写一句账本。 */
function genRoster(p: Payload): {
  characters: unknown[]
  locations: unknown[]
  ledger: Record<string, unknown>
} {
  const from = Math.max(1, Math.round(N(p['fromChapter'], 1)))
  const to = Math.max(from, Math.round(N(p['toChapter'], from)))
  const known = new Set(A(p['knownNames']).map((x) => x.replace(/\s+/g, '')))
  const knownPlaces = new Set(A(p['knownPlaces']).map((x) => x.replace(/\s+/g, '')))
  const analysis = analysisOf(p)
  const rng = seeded(`roster:${from}:${to}`)

  const fresh = analysis.names
    .filter((n) => !known.has(n.name.replace(/\s+/g, '')))
    .slice(0, 3)
  const freshPlaces = analysis.places
    .filter((n) => !knownPlaces.has(n.name.replace(/\s+/g, '')))
    .slice(0, 2)

  const characters = fresh.map((n, i) => ({
    id: `char_r${from}_${i + 1}`,
    name: n.name,
    title: pick(['这一卷才露面的人', '原书里出现过几次的名字', '与主角擦肩而过的人'], rng),
    role: 'neutral',
    appearance: '原文没有细写他的样子，只留下一两处动作。',
    personality: {
      traits: [pick(['寡言', '警觉', '急躁', '客气而疏远'], rng)],
      values: [pick(VALUES, rng)],
      fears: [pick(FEARS, rng)],
      voice: pick(VOICES, rng),
    },
    motivation: pick(MOTIVATIONS, rng),
    firstChapter: from + Math.floor(rng() * Math.max(1, to - from + 1)),
  }))
  const locations = freshPlaces.map((n, i) => ({
    id: `loc_r${from}_${i + 1}`,
    name: n.name,
    region: S(p['region'], '原文提到的地方'),
    desc: `${n.name}在这一卷里被提到 ${n.count} 次。`,
    atmosphere: pick(['安静', '潮', '风大', '有人守着'], rng),
    danger: Math.floor(rng() * 3),
    firstChapter: from,
  }))
  const summary = analysis.keywords.length
    ? `第 ${from}–${to} 章：${analysis.keywords.slice(0, 4).join('、')}这些事一件接一件地压过来。`
    : `第 ${from}–${to} 章：故事继续往前推。`
  return {
    characters,
    locations,
    ledger: {
      summary,
      present: analysis.names.slice(0, 5).map((n) => n.name),
      departed: [],
      open: analysis.keywords.slice(0, 3),
      closed: [],
    },
  }
}

/* ────────────────────────── voice（台词归因） ────────────────────────── */

/**
 * 台词归因的离线版：只在前一句里出现过的人名里挑。
 *
 * 拿不准就不填——猜错比不填更糟，这一点与提示词里的要求一致。
 */
function genVoice(p: Payload): { assignments: unknown[] } {
  const roster = A(p['names'])
  const lines = asArray<Record<string, unknown>>(p['lines'])
  const assignments: Record<string, unknown>[] = []
  for (const line of lines) {
    const id = S(line['id'])
    if (!id) continue
    const ctx = `${S(line['before'])} ${S(line['after'])}`
    const hit = roster.find((name) => name && ctx.includes(name))
    if (hit) assignments.push({ id, name: hit, why: `上下文里最近提到的名字是「${hit}」` })
  }
  return { assignments }
}

/** 本地引擎不做「改写原文」这件事：改编要求由真实模型在同一套 from→to 协议下执行。 */
function genAdapt(p: Payload): { edits: unknown[]; note: string } {
  const req = S(p['adaptation'])
  return {
    edits: [],
    note: req ? '本地引擎不改写正文；要落地改编要求，请在模型设置里接入一个真实模型。' : '没有改编要求，正文保持原文原样。',
  }
}

/* ────────────────────────── branch（编辑器里补分支） ────────────────────────── */

/**
 * 分支设计师的离线版：按「这一场缺什么」补路。
 *
 * 判定顺序：没有 canon → 补一条主线；canon 少于两条 → 再加一条绕路；
 * 还没有 secret → 补一条要条件才问得出口的路。全部用这一场真实的人物、
 * 地点与属性生成，所以补出来的选项点下去就能走。
 */
function genBranches(p: Payload): { branches: unknown[]; note: string } {
  const scene = asRecord(p['scene'])
  const scenes = asArray<Record<string, unknown>>(p['scenes'])
  const characters = asArray<Record<string, unknown>>(p['characters'])
  const statKeys = asArray<Record<string, unknown>>(p['stats']).map((s) => S(s['key'])).filter(Boolean)
  const clockKeys = asArray<Record<string, unknown>>(p['clocks']).map((s) => S(s['key'])).filter(Boolean)
  const rng = seeded(`${S(scene['id'])}:branch:${S(p['note'])}:${scenes.length}`)

  const selfId = S(scene['id'])
  const existing = asArray<Record<string, unknown>>(scene['branches'])
  const hasCanon = existing.some((b) => S(b['kind']) === 'canon')
  const hasSecret = existing.some((b) => S(b['kind']) === 'secret')
  /* 补出来的选项不能和已有的撞字——同一句话出现两次，玩家只会以为界面坏了 */
  const taken = new Set(existing.map((b) => S(b['text'])).filter(Boolean))
  const takeText = (options: string[]): string | null => options.find((t) => t && !taken.has(t)) ?? null
  const nextId = S(scene['nextId'])
  const altId = S(scene['alternateId'])
  const prevId = S(scene['previousId'])
  const fallbackTo = nextId || altId || prevId || scenes.map((s) => S(s['id'])).find((id) => id && id !== selfId) || selfId

  const stat = statKeys.length ? pick(statKeys, rng) : 'insight'
  const clock = clockKeys.length ? pick(clockKeys, rng) : 'danger'
  const who = npcNameOf(p, asArray<unknown>(scene['participants']).map((x) => S(x)))
  const title = S(scene['title'], '这一场')
  const objective = S(scene['objective'])
  const nextTitle = S(scenes.find((s) => S(s['id']) === nextId)?.['title'], '下一处')
  const altTitle = S(scenes.find((s) => S(s['id']) === altId)?.['title'], '另一处')

  const branches: Record<string, unknown>[] = []
  if (!hasCanon) {
    const text = takeText([`接着往下走，去${nextTitle}`, `顺着这一段的线索，往${nextTitle}去`, '按原著的顺序读下去'])
    if (text) {
      taken.add(text)
      branches.push({ text, intent: '跟随原著推进主线', kind: 'canon', to: fallbackTo })
    }
  }
  {
    const text = takeText([
      altId ? `绕去${altTitle}看看` : `在${title}再走一圈`,
      altId ? `先去${altTitle}转一圈，再回来` : `在${title}里多看两眼`,
      '停下来，把周围细看一遍',
    ])
    if (text) {
      taken.add(text)
      branches.push({
        text,
        intent: '岔开主线，先摸清周围',
        kind: 'side',
        to: altId || prevId || fallbackTo,
        check: { stat, dc: 8 + Math.floor(rng() * 5) },
        effects: { stats: { [stat]: 1 } },
        failEffects: { clocks: { [clock]: 1 } },
      })
    }
  }
  if (!hasSecret) {
    const min = 6 + Math.floor(rng() * 2)
    const ask = objective ? objective.slice(0, 12) : '这里到底藏着什么'
    const text = takeText([
      who ? `问${who}：${ask}` : `追着${title}里那条线索再问一句`,
      who ? `拉住${who}，问一句不该问的` : '问一句没人敢问的话',
    ])
    if (text) {
      taken.add(text)
      branches.push({
        text,
        intent: '探问',
        kind: 'secret',
        to: nextId || fallbackTo,
        requires: { stat, min },
        hint: `${STAT_LABELS[stat] ?? stat}不足 ${min}，这句话你还问不出口`,
        check: { stat, dc: 10 + Math.floor(rng() * 4) },
        effects: { stats: { [stat]: 1 }, flags: [`hint_${selfId}`] },
        failEffects: { clocks: { [clock]: 1 }, stats: { will: -1 } },
      })
    }
  }
  return {
    branches: branches.slice(0, 4),
    note: branches.length
      ? `本地分支设计师补了 ${branches.length} 条路（这一场现在 ${existing.length + branches.length} 条选项）。想要更贴原著的选项，在「模型设置」里接入真实模型再点一次。`
      : '这一场的选项已经够密了，本地引擎没有再补——接入真实模型可以让它读着原文再想几条。',
  }
}

