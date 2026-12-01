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
import { asArray, asString, asStringArray } from '../../util/json.ts'
import { clamp, pick, seeded, splitSentences, truncate } from '../../util/misc.ts'
import { analyzeNovel, pickExcerpt, type Analysis } from './analyze.ts'
import { ambientLine, checkParagraph, closingLine, echoIntent, lexiconFor, moodWord, phrase, sceneParagraph } from './compose.ts'

type Payload = Record<string, unknown>

const S = (v: unknown, d = '') => asString(v, d)
const A = (v: unknown) => asStringArray(v)
const N = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d)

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
} {
  const analysis = analysisOf(p)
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
    })
  }

  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i]!
    const next = scenes[i + 1]
    if (next) s.exits.push({ to: next.id, label: next.title ? `前往${next.title}` : '继续往前', condition: '无' })
    const sameAct = scenes.filter((x) => x.actId === s.actId && x.id !== s.id && x.id !== next?.id)
    let alt: Scene | undefined
    if (sameAct.length && rng() > 0.5) {
      alt = sameAct[Math.floor(rng() * sameAct.length)]!
      s.exits.push({ to: alt.id, label: '绕道去看看', condition: '无' })
    }

    /* AVG 选项：一条跟着原典走，一条岔开，一条带检定，一条暗线（待展开） */
    const stat = s.check?.stat ?? 'insight'
    const statLabel = STAT_LABELS[stat] ?? stat
    const branches: Branch[] = [
      {
        id: `br_${s.id}_canon`,
        text: next ? `往${next.title}去` : '把这一夜走完',
        intent: '跟随原著推进主线',
        kind: 'canon',
        to: next ? next.id : null,
        covers: [0],
      },
      {
        id: `br_${s.id}_side`,
        text: alt ? `绕去${alt.title}看看` : `在${locName(s.locationId)}再走一圈`,
        intent: '岔开主线，先摸清周围',
        kind: 'side',
        to: alt ? alt.id : null,
        covers: [1],
      },
      {
        id: `br_${s.id}_push`,
        text: pick(
          [`把话挑明，当面问清楚`, `直接问${npcNameOf(p, s.participants)}那句话`, `当场翻检那处痕迹`],
          rng,
        ),
        intent: '正面推进，成败看这一下',
        kind: 'canon',
        to: next ? next.id : null,
        check: { stat, dc: s.check?.dc ?? 11 },
        effects: { stats: { [stat]: 1 } },
        failEffects: { clocks: { danger: 1 }, stats: { will: -1 } },
        covers: [2],
      },
      {
        id: `br_${s.id}_secret`,
        text: pick(['说出那个不该说的名字', '取出怀里那半枚东西', '问一句没人敢问的话'], rng),
        intent: '触到原典之外的暗线',
        kind: 'secret',
        to: null,
        requires: { stat, min: 7 },
        hint: `${statLabel}不足 7，这句话你还问不出口`,
        covers: [1, 2],
      },
    ]
    s.branches = branches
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

/* ────────────────────────── scenesmith ────────────────────────── */

/**
 * 待展开的分支被选中时，现场写一场。
 * 它必须能接回主线（rejoin），否则玩家会掉进一条没有出口的岔路。
 */
function genScene(p: Payload): { scene: Record<string, unknown> } {
  const rng = seeded(`${S(p['title'], 's')}:scenesmith:${S((p['branch'] as Record<string, unknown>)?.['id'], 'x')}:${S(p['branchText'])}`)
  const branch = (p['branch'] ?? {}) as Record<string, unknown>
  const from = (p['fromScene'] ?? {}) as Record<string, unknown>
  const chars = asArray<Record<string, unknown>>(p['characters'])
  const locations = asArray<Record<string, unknown>>(p['locations'])
  const player = chars.find((c) => S(c['role']) === 'player')
  const others = chars.filter((c) => S(c['role']) !== 'player')
  const locId = S(from['locationId'], S(locations[0]?.['id'], 'loc_1'))
  const locName = S(locations.find((l) => S(l['id']) === locId)?.['name'], '这里')
  const rejoin = S(p['rejoin'])
  const cast = others.slice(0, 2).map((c) => S(c['id'])).filter(Boolean)
  const branchText = S(branch['text'], S(p['branchText'], '沿着这条路走下去'))
  const titles = ['门后', '另一条路', '没有灯的那一段', '多余的一间屋子', '回头之前', '水面以下']
  const id = S(p['newSceneId'], `scene_branch_${Math.abs(Math.round(rng() * 1e6))}`)

  const branches: Branch[] = [
    {
      id: `br_${id}_back`,
      text: rejoin ? '收手，回到刚才那条路上' : '收手，继续往前走',
      intent: '收束这条岔路，回到原典主线',
      kind: 'canon',
      to: rejoin || null,
      effects: { stats: { insight: 1 } },
      covers: [0],
    },
    {
      id: `br_${id}_deep`,
      text: '再往深处走一点',
      intent: '继续深入这条暗线',
      kind: 'side',
      to: null,
      covers: [1],
    },
    {
      id: `br_${id}_ask`,
      text: pick(['问身边那个人一句', '先不出声，听一会儿', '把那处痕迹记下来'], rng),
      intent: '从这条暗线里多拿一点东西',
      kind: 'canon',
      to: rejoin || null,
      check: { stat: pick(['insight', 'guile', 'will'], rng), dc: 11 },
      effects: { stats: { will: 1 } },
      failEffects: { clocks: { danger: 1 } },
      covers: [0, 1],
    },
  ]

  return {
    scene: {
      id,
      actId: S(from['actId'], 'act_1'),
      title: pick(titles, rng),
      locationId: locId,
      summary: `你${branchText.replace(/^[「“]|[」”]$/g, '')}。${locName}在这一侧的规矩和外面不太一样。`,
      atmosphere: S(from['atmosphere'], '安静'),
      beats: [truncate(branchText, 24), '这条路上有事被藏起来了', '没有别人知道你在这里'],
      participants: cast,
      objective: pick(['把这条岔路走到底', '确认这里究竟藏着什么', '找到回去的路'], rng),
      mustEvents: [
        `你${branchText}，这件事在原书里没有写过。`,
        '这条路上的一切，都得你自己判断。',
      ],
      branches,
      ...(cast.length
        ? {
            check: {
              stat: 'insight',
              dc: 11,
              success: '你看清了这条岔路通向哪里。',
              failure: '你看漏了一处，代价延后到账。',
            },
          }
        : {}),
    },
  }
}

/* ────────────────────────── guard ────────────────────────── */

/** 原典校书人：模型的判定会被 coerceCanon 用本地硬证据校正。 */
function genGuard(p: Payload): Record<string, unknown> {
  const events = A(p['mustEvents'])
  const narration = S(p['narration'])
  if (Boolean(p['fresh'])) {
    return { ok: true, fidelity: 72, note: '这条岔路原书没有写过，只核了人物有没有走样。', issues: [] }
  }
  const hit = events.filter((e) => {
    const key = e.replace(/[^\u4e00-\u9fa5]/g, '').slice(0, 4)
    return key.length >= 2 && narration.includes(key)
  }).length
  const fidelity = events.length ? Math.round((hit / events.length) * 80) + 15 : 60
  return {
    ok: events.length === 0 || hit > 0,
    fidelity: clamp(fidelity, 5, 99),
    note: hit ? `对上了 ${hit}/${events.length} 处原典事件。` : '这一段与原典的对应关系偏弱。',
    issues: [],
  }
}

/* ────────────────────────── validate ────────────────────────── */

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

/* ────────────────────────── direct ────────────────────────── */

interface DirectorDecision {
  intent: string
  tone: string
  transition: { to: string | null; reason: string }
  activatedNpcIds: string[]
  check: { stat: string; dc: number; reason: string } | null
  stakes: string
  suggestions: string[]
}

const INTENT_RULES: { re: RegExp; intent: string }[] = [
  { re: /(问|打听|询问|试探|追问)/, intent: '探问' },
  { re: /(看|观察|查看|检查|翻|搜|找)/, intent: '查探' },
  { re: /(走|去|离开|前往|回|进|出)/, intent: '移动' },
  { re: /(打|拔剑|攻击|动手|杀|冲|砍)/, intent: '动武' },
  { re: /(躲|藏|潜行|绕|退)/, intent: '回避' },
  { re: /(说|告诉|解释|劝|说服|谎)/, intent: '交涉' },
  { re: /(拿|取|捡|偷|夺)/, intent: '取物' },
  { re: /(等|守|坐下|不动)/, intent: '等待' },
]

const RISKY = /(拔|冲|骗|谎|偷|翻|潜|逼|威胁|试探|闯|闯进|抢|追)/

function genDirect(p: Payload): DirectorDecision {
  const input = S(p['playerInput'])
  const scene = (p['scene'] ?? {}) as Record<string, unknown>
  const state = (p['state'] ?? {}) as GameState
  const charsAll = asArray<Record<string, unknown>>(p['characters'])
  const rng = seeded(`${S(p['seed'], 's')}:direct:${N(p['turn'], 0)}`)

  let intent = '打量'
  for (const r of INTENT_RULES) {
    if (r.re.test(input)) {
      intent = r.intent
      break
    }
  }

  const exits = asArray<Record<string, unknown>>(scene['exits'])
  let transition: DirectorDecision['transition'] = { to: null, reason: '' }
  if (intent === '移动') {
    const match = exits.find((e) => input.includes(S(e['label'], '§')) || (S(e['label']).length > 2 && input.includes(S(e['label']).slice(-2))))
    const target = match ? S(match['to']) : exits.length ? S(exits[0]!['to']) : ''
    if (target) transition = { to: target, reason: input.includes('离开') ? '玩家选择离开当前场景' : '玩家主动前往别处' }
  }

  const present = asArray<unknown>(scene['participants']).map((x) => S(x))
  const nameOf = (id: string) => S(charsAll.find((c) => S(c['id']) === id)?.['name'], '对方')
  const activatedNpcIds = present.slice(0, 2)

  const checkEnabled = RISKY.test(input) || /(问|打听|试探|说服|交涉)/.test(input)
  const sceneCheck = (scene['check'] ?? {}) as Record<string, unknown>
  const stat = S(sceneCheck['stat'], 'insight')
  const dc = clamp(N(sceneCheck['dc'], 12) + (RISKY.test(input) ? 1 : -1), 6, 20)

  const suggestions: string[] = []
  if (activatedNpcIds.length) suggestions.push(`向${nameOf(activatedNpcIds[0]!)}追问细节`)
  if (exits.length) suggestions.push(S(exits[0]!['label'], '继续前进'))
  suggestions.push(pick(['先看一遍四周，再决定', '把手里的东西摊开看', '不说话，等对方先开口', '退半步，换个角度'], rng))

  return {
    intent,
    tone: pick(['压抑', '克制', '紧绷', '冷静', '疲惫'], rng),
    transition,
    activatedNpcIds,
    check: checkEnabled ? { stat, dc, reason: `玩家试图在${intent}中取得主动` } : null,
    stakes: pick(
      [
        '这一步能换来什么还不确定，但先失去的东西已经定了。',
        '对方在等你先动。',
        '再拖下去，主动权就不在你手里了。',
      ],
      rng,
    ),
    suggestions: Array.from(new Set(suggestions)).slice(0, 3),
  }
}

/* ────────────────────────── act ────────────────────────── */

function genAct(p: Payload): NpcLine {
  const character = (p['character'] ?? {}) as Record<string, unknown>
  const scene = (p['scene'] ?? {}) as Record<string, unknown>
  const input = S(p['playerInput'])
  const rng = seeded(`${S(character['id'], 'c')}:act:${N(p['turn'], 0)}`)
  const name = S(character['name'], '对方')
  const personality = (character['personality'] ?? {}) as Record<string, unknown>
  const voice = S(personality['voice'])
  const knows = rng() > 0.45

  const lines = knows
    ? [
        `“${pick(['你问错人了。', '这件事，知道的人越少越好。', '你既然问到这儿，我就不瞒你。', '你确定现在要听？'], rng)}”`,
        `“${truncate(input, 12)}——”${name}把这个词在嘴里转了一圈，“这话我听过一次，说的人后来没再出现。”`,
        `“${pick(['别在这儿说。', '跟我来。', '你手上那道印子，哪来的？'], rng)}”`,
      ]
    : [
        `“${pick(['不知道。', '我什么都没看见。', '你走吧，我什么都不知道。', '这跟你没关系。'], rng)}”`,
        `${name}没有立刻回答，只看了一眼${S(scene['title'], '这里')}的方向。`,
        `“${pick(['问别人去。', '你今天不该来。', '有些事，不知道反而好。'], rng)}”`,
      ]

  return {
    characterId: S(character['id'], 'char_0'),
    name,
    line: phrase(lines, rng),
    action: pick(
      [
        '把手拢回袖子里',
        '往后退了半步，正好退到灯照不到的地方',
        '低头理了理袖口，没看你',
        '抬眼看你，眼神很平',
        '做了一个"噤声"的手势',
      ],
      rng,
    ),
    mood: moodWord(rng),
    ...(voice ? {} : {}),
  } as NpcLine
}

/* ────────────────────────── narrate ────────────────────────── */

function genNarrate(p: Payload): string {
  const scene = (p['scene'] ?? {}) as Record<string, unknown>
  const world = (p['world'] ?? {}) as WorldBible
  const npcs = asArray<Record<string, unknown>>(p['npcs'])
  const check = p['check'] as Record<string, unknown> | undefined
  const state = (p['state'] ?? {}) as GameState
  const turn = N(p['turn'], 1)
  const seed = S(p['title'], 'inkrealm')
  const genres = Array.isArray(world.genre) ? world.genre : []
  const locationName = S(p['locationName']) || S(scene['locationName']) || S(scene['title'], '此地')
  const rng = seeded(`${seed}:narrate:${turn}`)

  const paras: string[] = []
  const moved = Boolean(p['moved'])
  if (turn <= 1 || moved) {
    paras.push(
      sceneParagraph({
        locationName,
        atmosphere: S(scene['atmosphere']),
        genres,
        turn,
        seed,
      }),
    )
  } else {
    paras.push(
      ambientLine({
        locationName,
        atmosphere: S(scene['atmosphere']),
        genres,
        turn,
        seed,
      }),
    )
  }

  const choiceObj = (p['choice'] ?? {}) as Record<string, unknown>
  const choiceKind = S(choiceObj['kind'])
  const choiceIntent = S(choiceObj['intent'])
  const playerName = S(p['playerName'])
  const toYou = (line: string) => (playerName ? line.split(playerName).join('你') : line)
  const fresh = Boolean(p['fresh'])

  // 原典句 / 原典事件：把书里这一场的句子放进正文，让文字真的落在原著上
  const canon = (p['canon'] ?? {}) as Record<string, unknown>
  const mustEvents = asArray<unknown>(scene['mustEvents'])
    .map((x) => S(x))
    .filter((x) => x.length >= 4)
  if (!fresh && mustEvents.length) {
    paras.push(mustEvents.slice(0, 3).map(toYou).join(''))
  } else if (!fresh && S(canon['excerpt'])) {
    const first = splitSentences(S(canon['excerpt']))
      .map((x) => x.trim())
      .find((x) => x.length >= 10 && x.length <= 90)
    if (first) paras.push(toYou(first))
  }

  // 选「原典」那条路时不要复述选项文案，只写书里发生的事
  const echoSource = choiceKind === 'canon' ? '' : S(choiceObj['text']) || choiceIntent || S(p['playerInput'])
  const echo = echoSource ? echoIntent(echoSource, seed, turn) : ''
  if (echo) paras.push(echo)

  // 台词与动作由气泡单独展示，正文不复述，只写场景、你的动作、检定的余波
  void npcs

  if (check) {
    paras.push(
      checkParagraph({
        success: Boolean(check['success']),
        statLabel: S(check['label'], S(check['stat'], '判断')),
        roll: N(check['roll']),
        dc: N(check['dc']),
        seed,
        turn,
      }),
    )
  }

  // 目标/心事只在开局和每三回合提醒一次，免得每回合都重复同一句
  if (scene['objective'] && (turn <= 1 || turn % 3 === 0)) {
    paras.push(
      pick(
        [
          `你还没问到那件事。${S(scene['objective'])}——这个念头像根刺，越往里越清楚。`,
          `该做的还没做完：${S(scene['objective'])}。`,
        ],
        rng,
      ),
    )
  } else if (state.agenda && state.agenda.length && (turn <= 1 || turn % 3 === 0)) {
    paras.push(`你记着的事还压在那儿：${state.agenda.slice(0, 2).join('；')}。`)
  }

  paras.push(closingLine(seed, turn, genres))

  const verbosity = S(p['verbosity'], 'normal')
  const limit = verbosity === 'brief' ? 3 : verbosity === 'rich' ? 6 : 5
  return paras.slice(0, Math.max(2, limit)).join('\n\n')
}

/* ────────────────────────── archive ────────────────────────── */

function genArchive(p: Payload): StateDelta {
  const check = p['check'] as Record<string, unknown> | undefined
  const npcs = asArray<Record<string, unknown>>(p['npcs'])
  const scene = (p['scene'] ?? {}) as Record<string, unknown>
  const state = (p['state'] ?? {}) as GameState
  const turn = N(p['turn'], 1)
  const rng = seeded(`${S(p['title'], 's')}:archive:${turn}`)
  const delta: StateDelta = {}

  if (check) {
    const ok = Boolean(check['success'])
    delta.stats = ok ? { insight: 1 } : { vigor: -1, will: -1 }
    delta.clocks = ok ? { renown: 1 } : { danger: 1 }
  } else {
    delta.clocks = { danger: 1 }
  }

  const flags: Record<string, boolean | number | string> = {}
  for (const n of npcs) flags[`met_${S(n['characterId'])}`] = true
  if (Object.keys(flags).length) delta.flags = flags

  const relations: Record<string, number> = {}
  for (const n of npcs) relations[S(n['characterId'])] = 1
  if (Object.keys(relations).length) delta.relations = relations

  if (turn === 1) {
    delta.agendaAdd = [S(scene['objective'], '弄清这里发生了什么')].filter(Boolean)
  } else if (turn === 3) {
    delta.agendaAdd = ['确认那个名字是不是真的']
  }

  if (rng() > 0.65) {
    delta.foreshadowAdd = [pick(['那盏灯的火苗，是朝里烧的。', '有人在你来之前问过同样的问题。', '地上有第二道影子。'], rng)]
  }

  const danger = (state.clocks?.['danger'] ?? 0) + (delta.clocks?.['danger'] ?? 0)
  if (danger >= 10) delta.endingId = 'ending_bad'
  const vigor = (state.stats?.['vigor'] ?? 12) + (delta.stats?.['vigor'] ?? 0)
  if (vigor <= 0) delta.endingId = 'ending_bad'

  delta.note = '史官已归档'
  return delta
}

/* ────────────────────────── foresee ────────────────────────── */

function genForesee(p: Payload): { hooks: string[] } {
  const rng = seeded(`${S(p['title'], 's')}:foresee:${N(p['turn'], 1)}`)
  const pool = [
    '那个"不该出现的声音"还没有解释。',
    '有人比你更熟悉这里的路。',
    '灯油的味道，和某些人身上的味道一样。',
    '第九夜这个说法，还会再出现一次。',
    '阿箬从没说过自己父母的姓。',
  ]
  return { hooks: [pick(pool, rng), pick(pool, rng)].filter((v, i, a) => a.indexOf(v) === i) }
}

/* ────────────────────────── 调度 ────────────────────────── */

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
    case 'level':
      return JSON.stringify(genLevel(payload))
    case 'scenesmith':
      return JSON.stringify(genScene(payload))
    case 'guard':
      return JSON.stringify(genGuard(payload))
    case 'validate':
      return JSON.stringify(genValidation(payload))
    case 'direct':
      return JSON.stringify(genDirect(payload))
    case 'act':
      return JSON.stringify(genAct(payload))
    case 'narrate':
      return genNarrate(payload)
    case 'archive':
      return JSON.stringify(genArchive(payload))
    case 'foresee':
      return JSON.stringify(genForesee(payload))
    default:
      return '……'
  }
}

export type { DirectorDecision }
