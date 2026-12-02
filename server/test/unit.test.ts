import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseJsonLoose, extractBalanced, asStringArray } from '../src/util/json.ts'
import { splitNovel } from '../src/pipeline/chapters.ts'
import { analyzeNovel } from '../src/llm/local/analyze.ts'
import { generateLocal } from '../src/llm/local/engine.ts'
import { coerceCast, coerceLevel, coerceDelta } from '../src/pipeline/coerce.ts'
import { attachPassages } from '../src/pipeline/passage.ts'
import { applyEdits, coerceEdits } from '../src/pipeline/adapt.ts'
import { playTurn, PlayError } from '../src/game/play.ts'
import { chainCanon } from '../src/pipeline/compile.ts'
import { askJsonShrink, isTruncation, RoleError, budgetTimeoutMs, isTransientMessage } from '../src/agents/role.ts'
import { resolveProfile, saveProfile, deleteProfile } from '../src/llm/profiles.ts'
import { classifyFailure } from '../src/pipeline/failure.ts'
import { checkpointSteps, fingerprintOf, newCheckpoint } from '../src/pipeline/checkpoint.ts'
import { initState, roll, applyDelta, checkEnding, MAX_TURNS, branchChoices, requirementGap, findBranch } from '../src/game/engine.ts'

/* ───────────── JSON 修复 ───────────── */

test('parseJsonLoose：裸 JSON', () => {
  assert.deepEqual(parseJsonLoose('{"a":1}'), { a: 1 })
})

test('parseJsonLoose：markdown 代码围栏 + 尾逗号 + 中文引号', () => {
  const raw = '好的，结果如下：\n```json\n{“name”: “沈砚”, “tags”: [“守门人”, “夜行”,],}\n```\n以上。'
  const out = parseJsonLoose<{ name: string; tags: string[] }>(raw)
  assert.equal(out?.name, '沈砚')
  assert.deepEqual(out?.tags, ['守门人', '夜行'])
})

test('parseJsonLoose：被截断的对象被补全后仍能读出前缀', () => {
  const out = parseJsonLoose<{ act: string; scenes: unknown[] }>('{"act":"幕一","scenes":["一","二"')
  assert.equal(out?.act, '幕一')
  assert.deepEqual(out?.scenes, ['一', '二'])
})

test('parseJsonLoose：截断在键名中间时丢掉半截键', () => {
  const out = parseJsonLoose<{ act: string }>('{"act":"幕一","tit')
  assert.equal(out?.act, '幕一')
})

test('extractBalanced：跳过字符串里的括号', () => {
  assert.equal(extractBalanced('x {"a":"}{"} y'), '{"a":"}{"}')
})

test('asStringArray：去空、去重、按分隔符拆分', () => {
  assert.deepEqual(asStringArray([' a ', '', 'a', 'b']), ['a', 'b'])
  assert.deepEqual(asStringArray('悬疑, 东方奇幻、悬疑'), ['悬疑', '东方奇幻'])
})

/* ───────────── 章节切分 ───────────── */

test('splitNovel：按“第 N 章”切分', () => {
  const body1 = '钟响的时候，他在数台阶，数到第十七级时停住了。'.repeat(24)
  const body2 = '船在雾里走，橹声一停，水面上的灯就晃得厉害。'.repeat(24)
  const raw = ['第一章 雾里钟声', body1, '第二章 夜渡', body2].join('\n\n')
  const chapters = splitNovel(raw)
  assert.equal(chapters.length, 2)
  assert.match(chapters[0]!.title, /雾里钟声/)
  assert.ok(chapters[1]!.text.includes('船在雾里走'))
})

test('splitNovel：无标题的长文按篇幅聚合', () => {
  const para = '他在雾里走，脚下的石板又湿又滑，远处的钟声一直没有停。'
  const raw = Array.from({ length: 40 }, () => para).join('\n\n')
  const chapters = splitNovel(raw)
  assert.ok(chapters.length >= 2, `应切成多章，实际 ${chapters.length}`)
  assert.ok(chapters.every((c) => c.text.length > 200))
})

/* ───────────── 文本分析 ───────────── */

const DEMO = [
  '沈砚说：「那道钟声是谁敲的？」',
  '徐婆婆没有答，只把头低下去，袖口上还沾着海水的盐。',
  '裴九郎看了他一眼，说：「你手上那道印子，哪来的？」',
  '他们在观星台上站了很久，又一路走到沉钟渡，最后回到临渊城。',
].join('\n\n')

test('analyzeNovel：抽得到人名，且不会把“掌心那”这类片段算进来', () => {
  const a = analyzeNovel(DEMO)
  const names = a.names.map((n) => n.name)
  assert.ok(names.includes('沈砚'), `names=${names.join(',')}`)
  assert.ok(names.includes('裴九郎'), `names=${names.join(',')}`)
  assert.ok(!names.includes('掌心那'))
})

test('analyzeNovel：地名与题材', () => {
  const a = analyzeNovel(DEMO)
  const places = a.places.map((p) => p.name)
  assert.ok(places.some((p) => ['观星台', '沉钟渡', '临渊城'].includes(p)), `places=${places.join(',')}`)
  assert.ok(a.genres.length >= 1)
  assert.ok(a.genres.includes('悬疑志怪'), `genres=${a.genres.join(',')}`)
})

/* ───────────── 本地引擎 ───────────── */

test('generateLocal：同一本小说编译结果稳定（确定性）', () => {
  const payload = JSON.stringify({ task: 'world', title: '烛龙引', chapters: [{ index: 0, title: '一', text: DEMO }] })
  assert.equal(generateLocal(payload), generateLocal(payload))
})

test('generateLocal：游玩期的旧任务已经不存在，不再有 narrate/direct 这类生成器', () => {
  assert.equal(generateLocal(JSON.stringify({ task: 'narrate', title: '烛龙引' })), '……')
  assert.equal(generateLocal(JSON.stringify({ task: 'direct', playerInput: '往里走' })), '……')
})

/* ───────────── 校验层 ───────────── */

test('coerceCast：恰好一个 player，且姓名不重复', () => {
  const list = coerceCast({
    characters: [
      { id: 'a', name: '沈砚', role: 'player' },
      { id: 'b', name: '沈砚', role: 'antagonist' },
      { id: 'c', name: '徐婆婆', role: 'player' },
    ],
  })
  assert.ok(list)
  assert.equal(list!.filter((c) => c.role === 'player').length, 1)
  const names = list!.map((c) => c.name)
  assert.equal(new Set(names).size, names.length)
})

test('coerceLevel：死路出口被补全，结局至少两个，属性表有回落', () => {
  const out = coerceLevel({
    acts: [{ id: 'act_1', title: '幕一', summary: '', sceneIds: [] }],
    scenes: [
      { id: 's1', actId: 'act_1', title: '甲', exits: [] },
      { id: 's2', actId: 'act_1', title: '乙', exits: [{ to: 'nope', label: '去某处' }] },
    ],
    endings: [{ id: 'e1', title: '终', kind: 'good', condition: '达成', epilogue: '结束' }],
    opening: { sceneId: 'missing', situation: '', hook: '' },
  })
  assert.ok(out)
  const blueprint = out!
  assert.ok(blueprint.endings.length >= 2)
  assert.ok(blueprint.systems.stats.length >= 1)
  assert.ok(blueprint.scenes.every((s) => s.exits.length >= 1), '每个场景至少一个出口')
  assert.ok(blueprint.scenes.every((s) => s.exits.every((e) => blueprint.scenes.some((o) => o.id === e.to))))
  assert.ok(blueprint.scenes.some((s) => s.id === blueprint.opening.sceneId))
})

test('coerceDelta：增量被夹到 ±10，非数值被丢弃', () => {
  const d = coerceDelta({ stats: { vigor: 999 }, clocks: { danger: -5 }, relations: { char_1: 42 }, note: 'x' })
  // delta 是"变化量"而不是绝对值，所以脱轨的增量被压到 ±10，真正的区间夹取发生在 applyDelta
  assert.equal(d.stats?.vigor, 10)
  assert.equal(d.clocks?.danger, -5)
  assert.equal(d.relations?.char_1, 5)
  assert.equal(d.note, 'x')
  const empty = coerceDelta({ stats: { vigor: 'n/a' }, clocks: {}, flags: {} })
  assert.deepEqual(empty.stats, {})
})

/* ───────────── 玩法引擎 ───────────── */

function tinyWorld() {
  const bible = {
    title: '烛龙引',
    logline: '',
    genre: ['悬疑志怪'],
    tone: '冷峻',
    themes: [],
    source: { chars: 4000, chapters: 3, excerpt: '' },
    world: { name: '临渊', era: '', synopsis: '', geography: [], factions: [], rules: [], conflicts: [] },
    characters: [
      {
        id: 'char_1',
        name: '沈砚',
        aliases: [],
        role: 'player' as const,
        title: '守门人',
        age: '',
        appearance: '',
        personality: { traits: [], values: [], fears: [], voice: '' },
        motivation: '',
        secret: '',
        relationships: [],
        arc: { start: '', turn: '', end: '' },
        stats: { 武略: 6, 心性: 5, 识见: 7, 机变: 4 },
        hue: 200,
      },
      {
        id: 'char_2',
        name: '徐婆婆',
        aliases: [],
        role: 'ally' as const,
        title: '守钟人',
        age: '',
        appearance: '',
        personality: { traits: [], values: [], fears: [], voice: '' },
        motivation: '',
        secret: '',
        relationships: [],
        arc: { start: '', turn: '', end: '' },
        stats: { 武略: 2, 心性: 7, 识见: 5, 机变: 3 },
        hue: 40,
      },
    ],
    locations: [{ id: 'loc_1', name: '观星台', region: '', desc: '', atmosphere: '', connections: [], danger: 1, tags: [] }],
    items: [],
    glossary: [],
  }
  const blueprint = {
    acts: [{ id: 'act_1', title: '幕一', summary: '', sceneIds: ['s1', 's2'], chapterRange: [1, 2] }],
    scenes: [
      {
        id: 's1',
        actId: 'act_1',
        title: '雾里钟声',
        locationId: 'loc_1',
        summary: '',
        atmosphere: '',
        mustEvents: ['钟响了十七下', '徐婆婆没有说话'],
        beats: [],
        passage: ['钟响了十七下。雾从台阶底下漫上来，把灯罩啃掉一圈。', '徐婆婆没有说话，只把手往袖子里收了收。'],
        lines: [{ characterId: 'char_1', name: '徐婆婆', line: '别往上看。' }],
        participants: ['char_1'],
        objective: '找到那样东西',
        exits: [{ to: 's2', label: '往深处走' }],
        branches: [
          { id: 'br_1', text: '跟着钟声走', intent: '追声', kind: 'canon' as const, to: 's2', covers: [0] },
          { id: 'br_2', text: '盯住婆婆的袖口', intent: '试探', kind: 'secret' as const, to: 's2', covers: [1], requires: { stat: 'insight', min: 12 } },
        ],
      },
      {
        id: 's2',
        actId: 'act_1',
        title: '沉钟渡',
        locationId: 'loc_1',
        summary: '',
        atmosphere: '',
        mustEvents: ['船已经离岸'],
        beats: [],
        passage: ['船已经离岸。缆绳还在水里晃，晃出一个很轻的圈。'],
        lines: [],
        participants: [],
        objective: '',
        exits: [{ to: 's1', label: '回去' }],
        branches: [
          { id: 'br_3', text: '回到岸上', intent: '折返', kind: 'canon' as const, to: 's1', covers: [0] },
        ],
      },
    ],
    endings: [
      { id: 'end_good', title: '把钟停下', kind: 'good' as const, condition: '', epilogue: '' },
      { id: 'end_bad', title: '另一种晒干方式', kind: 'bad' as const, condition: '', epilogue: '' },
    ],
    systems: {
      stats: [
        { key: 'vigor', label: '元气', min: 0, max: 20 },
        { key: 'will', label: '心志', min: 0, max: 10 },
        { key: 'insight', label: '洞察', min: 0, max: 10 },
        { key: 'guile', label: '机变', min: 0, max: 10 },
      ],
      clocks: [{ key: 'danger', label: '危机', max: 10 }],
    },
    opening: { sceneId: 's1', situation: '雾里', hook: '钟声' },
    victory: '',
    defeat: '',
  }
  return { bible, blueprint }
}

test('initState：开局落在 opening 场景，属性按人物卡映射', () => {
  const { bible, blueprint } = tinyWorld()
  const s = initState(bible as never, blueprint as never)
  assert.equal(s.sceneId, 's1')
  assert.equal(s.turn, 0)
  assert.ok(s.stats.vigor! > 0)
  assert.equal(s.agenda[0], '找到那样东西')
})

test('roll：d20 加成生效，20 必成、1 必败', () => {
  const { blueprint } = tinyWorld()
  const base = initState(tinyWorld().bible as never, blueprint as never)
  const seen = new Set<number>()
  for (let i = 0; i < 200; i++) {
    const out = roll({ seed: `t${i}`, stat: 'insight', dc: 8, state: base })
    seen.add(out.roll)
    const mod = Math.round((base.stats.insight ?? 0) / 2)
    assert.equal(out.total, out.roll + mod)
    assert.equal(out.label, '洞察')
    if (out.roll === 20) assert.equal(out.success, true)
    if (out.roll === 1) assert.equal(out.success, false)
  }
  assert.ok(seen.size > 10, '骰子应有多样性')
})

test('applyDelta：夹区间、合并背包、限制伏笔条数', () => {
  const { bible, blueprint } = tinyWorld()
  let s = initState(bible as never, blueprint as never)
  s = applyDelta(s, { stats: { vigor: -999 }, clocks: { danger: 99 } }, blueprint as never)
  assert.equal(s.stats.vigor, 0)
  assert.equal(s.clocks.danger, 10)
  s = applyDelta(s, { inventoryAdd: [{ itemId: 'it_1', qty: 2 }] }, blueprint as never)
  s = applyDelta(s, { inventoryAdd: [{ itemId: 'it_1', qty: 3 }] }, blueprint as never)
  assert.equal(s.inventory[0]!.qty, 5)
  s = applyDelta(
    s,
    { foreshadowAdd: Array.from({ length: 9 }, (_, i) => `钩子${i}`) },
    blueprint as never,
  )
  assert.ok(s.foreshadow.length <= 6)
})

test('checkEnding：坏结局在时钟满时触发，60 回合后强制收束', () => {
  const { bible, blueprint } = tinyWorld()
  let s = initState(bible as never, blueprint as never)
  s = applyDelta(s, { clocks: { danger: 10 } }, blueprint as never)
  const hit = checkEnding(blueprint as never, s)
  assert.ok(hit, '危机满应触发坏结局')
  const late = { ...initState(bible as never, blueprint as never), turn: MAX_TURNS }
  assert.ok(checkEnding(blueprint as never, late))
})

/* ───────────── AVG：分支与原典 ───────────── */

test('branchChoices：分支变成选项，条件不足时锁定并说明理由', () => {
  const { bible, blueprint } = tinyWorld()
  const state = initState(bible as never, blueprint as never)
  const choices = branchChoices(blueprint as never, state)
  assert.deepEqual(
    choices.map((c) => c.id),
    ['br_1', 'br_2'],
  )
  const secret = choices.find((c) => c.id === 'br_2')!
  assert.equal(secret.locked, true)
  assert.match(String(secret.hint), /不足/)
  assert.equal(choices.find((c) => c.id === 'br_1')!.locked, false)
  assert.ok(findBranch(blueprint as never, state, 'br_1'))
  assert.equal(findBranch(blueprint as never, state, 'nope'), undefined)
})

test('requirementGap：属性不足给出可读理由，够则放行', () => {
  const { bible, blueprint } = tinyWorld()
  const state = initState(bible as never, blueprint as never)
  assert.match(String(requirementGap(state, { stat: 'insight', min: 99 })), /不足/)
  assert.equal(requirementGap(state, { stat: 'insight', min: 0 }), null)
  assert.equal(requirementGap(state, undefined), null)
})


/* ───────────── 原文装订与纯逻辑游玩 ───────────── */

test('attachPassages：按章把原文段落装进每一场，并抽出原文对白', () => {
  const { bible, blueprint } = tinyWorld()
  const chapters = [
    { index: 1, title: '第一章 雾里钟声', text: '雾从台阶底下漫上来。\n\n徐婆婆说：「别往上看。」\n\n钟响了十七下。' },
    { index: 2, title: '第二章 夜渡', text: '船已经离岸。\n\n有人在船头叫了一声，但你没有听清。' },
  ]
  const stats = attachPassages(blueprint as never, chapters as never, bible.characters as never)
  assert.equal(stats.scenes, 2)
  assert.ok(stats.paragraphs >= 3, `paragraphs=${stats.paragraphs}`)
  assert.ok(stats.lines >= 1, `lines=${stats.lines}`)
  assert.ok(blueprint.scenes[0]!.passage.length > 0)
  assert.ok(blueprint.scenes[0]!.passage.every((p) => !p.startsWith('第')), '章节标题不应进入正文')
  assert.equal(blueprint.scenes[0]!.lines[0]!.line, '别往上看。')
})

test('playTurn：点一个选项只翻页与结算，正文就是这一场的原文', () => {
  const { bible, blueprint } = tinyWorld()
  const state = initState(bible as never, blueprint as never)
  const session = {
    id: 'sess_1',
    projectId: 'p_1',
    state,
    turns: [],
    createdAt: '',
    updatedAt: '',
  }
  const res = playTurn({ session: session as never, bible: bible as never, blueprint: blueprint as never, choiceId: 'br_1' })
  assert.equal(res.state.sceneId, 's2')
  assert.equal(res.state.turn, 1)
  assert.equal(res.record.passage[0], '船已经离岸。缆绳还在水里晃，晃出一个很轻的圈。')
  assert.equal(res.record.narration, res.record.passage.join('\n\n'))
  assert.equal(res.record.choiceText, '跟着钟声走')
  assert.equal(session.turns.length, 1)
  assert.equal(session.turns[0]!.id, res.record.id)
  assert.equal(res.record.choices[0]!.id, 'br_3')
})

test('playTurn：走不通的选项给出可读错误，而不是把存档写坏', () => {
  const { bible, blueprint } = tinyWorld()
  const session = {
    id: 'sess_2',
    projectId: 'p_1',
    state: initState(bible as never, blueprint as never),
    turns: [],
    createdAt: '',
    updatedAt: '',
  }
  assert.throws(
    () => playTurn({ session: session as never, bible: bible as never, blueprint: blueprint as never, choiceId: 'br_2' }),
    (err: unknown) => err instanceof PlayError && /走不通/.test((err as Error).message),
  )
  assert.throws(
    () => playTurn({ session: session as never, bible: bible as never, blueprint: blueprint as never, choiceId: 'nope' }),
    (err: unknown) => err instanceof PlayError && /不在当前场景/.test((err as Error).message),
  )
  assert.equal(session.turns.length, 0)
})

test('coerceEdits：只认能落到具体场景的改写对', () => {
  const edits = coerceEdits({
    edits: [
      { sceneId: 's1', from: '钟响了十七下', to: '钟声响过十七下' },
      { sceneId: '', from: '雾', to: '霞' },
      { sceneId: 's1', from: '同', to: '同' },
      { sceneId: 's1', from: '短', to: '长' },
      { sceneId: 's2', from: '船已经离岸', to: '船已经解缆' },
    ],
  })
  assert.equal(edits?.length, 2)
  assert.equal(edits?.[0]!.to, '钟声响过十七下')
  assert.equal(edits?.[1]!.sceneId, 's2')
  assert.equal(coerceEdits({ edits: 'nope' })?.length, 0)
})

test('applyEdits：只在原文里做逐字替换，没被提到的段落一个标点都不动', () => {
  const { blueprint } = tinyWorld()
  const before = blueprint.scenes[0]!.passage.slice()
  const res = applyEdits(blueprint as never, [
    { sceneId: 's1', from: '徐婆婆', to: '周姨' },
    { sceneId: 's1', from: '原文里没有这句话', to: '随便' },
    { sceneId: 's9', from: '钟', to: '鼓' },
  ])
  assert.equal(res.applied, 1)
  assert.equal(res.rejected, 2)
  assert.equal(res.scenes, 1)
  assert.equal(blueprint.scenes[0]!.passage[0], before[0])
  assert.match(blueprint.scenes[0]!.passage[1]!, /周姨/)
  assert.doesNotMatch(blueprint.scenes[0]!.passage[1]!, /徐婆婆/)
  /* 第二个场景完全没被提到：逐字不变 */
  assert.deepEqual(blueprint.scenes[1]!.passage, ['船已经离岸。缆绳还在水里晃，晃出一个很轻的圈。'])
})

/* ───────────── 先编一段、以后再续编 ───────────── */

test('chainCanon：第 i 场一定有一条 canon 指向第 i+1 场，跨幕也接得上', () => {
  const { blueprint } = tinyWorld()
  /* 原蓝图的 s2 只有一条指回 s1 的 canon，这本书就没有下一场可读了 */
  blueprint.scenes[1]!.branches = [{ id: 'br_x', text: '往回走', intent: '折返', kind: 'canon' as const, to: 's1', covers: [] }]
  blueprint.scenes.push({
    ...blueprint.scenes[1]!,
    id: 's3',
    title: '龙眠窟',
    passage: ['窟里没有风。'],
    lines: [],
    branches: [],
    sourceRef: { chapter: 3, title: '第三章', excerpt: '' },
  } as never)
  blueprint.acts.push({ id: 'act_2', title: '幕二', summary: '', sceneIds: ['s3'], chapterRange: [3, 3] })

  const res = chainCanon(blueprint as never)
  /* s1 本来就有一条指向 s2 的 canon，只需把 s2 那条指回 s1 的改成指向 s3 */
  assert.equal(res.rewired, 1, JSON.stringify(res))
  const canonOf = (id: string) => blueprint.scenes.find((s) => s.id === id)!.branches.find((b) => b.kind === 'canon')!
  assert.equal(canonOf('s1').to, 's2')
  assert.equal(canonOf('s2').to, 's3')
  /* 最后一场没有分支：补一条「停一会儿」自指兜底，不能让玩家卡在空场景里 */
  assert.equal(canonOf('s3').to, 's3')
})

test('chainCanon：续编只串接缝，老场景已有的分支一个字都不改', () => {
  const { blueprint } = tinyWorld()
  const s1 = blueprint.scenes[0]!
  const before = s1.branches.map((b) => ({ ...b }))
  blueprint.scenes.push({
    ...blueprint.scenes[1]!,
    id: 's3',
    title: '龙眠窟',
    branches: [],
    sourceRef: { chapter: 3, title: '第三章', excerpt: '' },
  } as never)
  /* fromIndex 指向「接缝前一场」：只有 s2 需要改，s1 不许动 */
  chainCanon(blueprint as never, 1)
  assert.deepEqual(s1.branches, before)
})

test('attachPassages：续编只给新场景装原文，章号仍按全书算', () => {
  const { bible, blueprint } = tinyWorld()
  const before = blueprint.scenes[0]!.passage.slice()
  blueprint.scenes.push({
    ...blueprint.scenes[1]!,
    id: 's3',
    title: '龙眠窟',
    passage: [],
    lines: [],
    sourceRef: { chapter: 3, title: '', excerpt: '' },
    branches: [],
  } as never)

  const chapters = [
    { index: 1, title: '第三章 骨上字', text: '骨头上刻着一个字。\n\n风从窟口漏进来，吹得那点火抖了一下。' },
    { index: 2, title: '第四章 龙眠窟', text: '窟里没有风。' },
  ]
  const stats = attachPassages(blueprint as never, chapters as never, bible.characters as never, {
    sceneIds: ['s3'],
    chapterOffset: 2,
  })

  assert.equal(stats.scenes, 1, '只处理这一场')
  assert.deepEqual(stats.emptyScenes, [])
  assert.ok(blueprint.scenes[2]!.passage.length > 0)
  /* 老场景原封不动 */
  assert.deepEqual(blueprint.scenes[0]!.passage, before)
  /* sourceRef 用的是全书绝对章号 */
  assert.equal(blueprint.scenes[2]!.sourceRef!.chapter, 3)
})

test('checkEnding：半本书走到最后一场只「暂停」，不判通关', () => {
  const { bible, blueprint } = tinyWorld()
  blueprint.scenes[1]!.branches = [{ id: 'br_end', text: '走到头了', intent: '结束', kind: 'canon' as const, to: 's2', covers: [] }]
  /* 只编了 2 章，全书 5 章 */
  ;(blueprint as never as { coverage: unknown }).coverage = { from: 1, to: 2, total: 5 }
  const state = initState(bible as never, blueprint as never)
  state.sceneId = 's2'
  state.turn = 10
  assert.equal(checkEnding(blueprint as never, state), null, '还有 3 章没编，不该收尾')

  /* 全书都编完了：同样位置就该给结局 */
  ;(blueprint as never as { coverage: unknown }).coverage = { from: 1, to: 5, total: 5 }
  assert.notEqual(checkEnding(blueprint as never, state), null)
})

/* ───────────────────────── 编译失败分类 ───────────────────────── */

test('classifyFailure：思维链吃穿输出预算时，建议调大上限并给出具体数字', () => {
  const advice = classifyFailure(
    '世界观构架师 没有返回任何内容（stop=length，tokens=13435）',
    { maxTokens: 4096, reasoning: 'medium' } as never,
  )
  assert.equal(advice.kind, 'truncated')
  assert.ok(advice.raiseMaxTokensTo! >= 16384, '建议值要明显高于原来')
  assert.ok(advice.hints.some((h) => h.includes('思维链')), '要说明思维链也吃输出预算')
  assert.ok(advice.hints.some((h) => h.includes('4096')), '要点出当前的具体值')
})

test('classifyFailure：密钥失效与网络抖动分得开', () => {
  assert.equal(classifyFailure('401: {"message":"Authentication Fails"}').kind, 'auth')
  assert.equal(classifyFailure('502: bad gateway').kind, 'network')
  assert.equal(classifyFailure('429 rate limit exceeded').kind, 'rate')
  /* 网络类值得自动重试，密钥类重试多少次都没用 */
  assert.equal(classifyFailure('502: bad gateway').hints.length > 0, true)
})

test('classifyFailure：不认识的报错也要给出可执行建议，不能只说“失败”', () => {
  const advice = classifyFailure('something odd happened')
  assert.equal(advice.kind, 'unknown')
  assert.ok(advice.title.length > 0)
  assert.ok(advice.hints.length > 0)
  assert.ok(advice.hints[0]!.includes('重试'))
})

test('classifyFailure：JSON 不合规会一并建议调大输出上限', () => {
  const advice = classifyFailure('世界观构架师 输出不合规（无法解析为 JSON）：{"world":{"name":"临', {
    maxTokens: 4096,
  } as never)
  assert.equal(advice.kind, 'json')
  assert.ok(advice.raiseMaxTokensTo! > 4096, '截断导致的 JSON 残缺，调大上限才有用')
})

/* ───────────────────────── 断点续跑 ───────────────────────── */

test('fingerprintOf：原文或章节范围一变，旧断点就作废', () => {
  const a = fingerprintOf('第一章 风起\n\n正文内容', 10)
  assert.equal(a, fingerprintOf('第一章 风起\n\n正文内容', 10), '同样的输入必须得到同样的指纹')
  assert.notEqual(a, fingerprintOf('第一章 风起\n\n正文内容', 20), '换了范围就换指纹')
  assert.notEqual(a, fingerprintOf('第一章 风起\n\n别的正文', 10), '换了原文就换指纹')
})

test('checkpointSteps：只报已经存下来的步骤', () => {
  const cp = newCheckpoint('fp', 12)
  assert.deepEqual(checkpointSteps(cp), [])
  cp.tone = { logline: '一句话', genre: ['悬疑'], tone: '冷', themes: [] }
  assert.deepEqual(checkpointSteps(cp), ['tone'])
  cp.cast = [{ id: 'c1', name: '沈砚' } as never]
  assert.deepEqual(checkpointSteps(cp), ['tone', 'cast'])
})

/* ───────────────────────── 截断：改小问题再问 ───────────────────────── */

test('isTruncation：输出被长度上限砍断能被认出来', () => {
  assert.equal(isTruncation(new RoleError('没有返回任何内容（stop=length，tokens=13435）', 'worldsmith', true)), true)
  /* 即使没有 truncated 标记，错误文本里写着 stop=length 也算 */
  assert.equal(isTruncation(new Error('xxx（stop=length，tokens=99）')), true)
  assert.equal(isTruncation(new RoleError('401 密钥无效', 'worldsmith')), false)
  assert.equal(isTruncation(new Error('fetch failed')), false)
})

test('askJsonShrink：撞到长度上限就把问题改小，不会原样重问', async () => {
  const asked: number[] = []
  const fakeBackend = { local: false, providerId: 'fake', modelId: 'fake', model: {}, label: 'fake' } as never

  /* 假 ask：只有收缩到 0.6 以下才肯给出完整答案，之前一律报截断 */
  const res = await askJsonShrink<{ cast: number }>({
    backend: fakeBackend,
    agent: 'castforge',
    system: 'sys',
    build: (scale) => {
      asked.push(scale)
      return scale < 1 ? '只写 3 个人' : '写全部人物'
    },
    coerce: (v) => (typeof v.cast === 'number' ? { cast: v.cast } : null),
    ask: (async (opts: { user: string }) => {
      if (opts.user.startsWith('写全部人物')) {
        throw new RoleError('铸形师 没有返回任何内容（stop=length，tokens=9000）', 'castforge', true)
      }
      return { value: { cast: 3 }, trace: {} as never, attempts: 1 }
    }) as never,
  })

  assert.equal(res.scale, 0.6, '第二次应该收缩到六成')
  assert.equal(res.value.cast, 3)
  assert.deepEqual(asked, [1, 0.6], '只该问两次：原样一次、收缩一次')
})

test('askJsonShrink：收缩指令会真的附加到提问里', async () => {
  const users: string[] = []
  const fakeBackend = { local: false, providerId: 'fake', modelId: 'fake', model: {}, label: 'fake' } as never
  let n = 0

  await askJsonShrink<{ ok: boolean }>({
    backend: fakeBackend,
    agent: 'worldsmith',
    system: 'sys',
    build: (scale) => `规模=${scale}`,
    coerce: (v) => (v.ok === true ? { ok: true } : null),
    ask: (async (opts: { user: string }) => {
      users.push(opts.user)
      n++
      if (n === 1) throw new RoleError('（stop=length）', 'worldsmith', true)
      return { value: { ok: true }, trace: {} as never, attempts: 1 }
    }) as never,
  })

  assert.equal(users.length, 2)
  assert.ok(!users[0]!.includes('空间不够了'), '第一次是正常提问，不该带收缩指令')
  assert.ok(users[1]!.includes('空间不够了'), '第二次必须告诉模型「交一份最小的」')
  assert.ok(users[1]!.includes('规模=0.6'), 'scale 要传进 build')
})

test('askJsonShrink：不是截断的错就直接抛，不做无谓的收缩重试', async () => {
  const fakeBackend = { local: false, providerId: 'fake', modelId: 'fake', model: {}, label: 'fake' } as never
  let calls = 0
  await assert.rejects(
    () =>
      askJsonShrink<{ ok: boolean }>({
        backend: fakeBackend,
        agent: 'worldsmith',
        system: 'sys',
        build: () => 'q',
        coerce: () => ({ ok: true }),
        ask: (async () => {
          calls++
          throw new RoleError('worldsmith 返回错误：401 密钥无效', 'worldsmith')
        }) as never,
      }),
    /401/,
  )
  assert.equal(calls, 1, '密钥错了重试多少次都没用，只该问一次')
})

test('resolveProfile：模型画像里手填的上限，不会被 settings 的全局默认盖掉', () => {
  const settings = {
    provider: 'p',
    model: 'm',
    apiKey: 'k',
    baseUrl: '',
    temperature: 0.8,
    lang: 'zh-CN',
    speed: 'full',
    verbosity: 'normal',
    chaptersPerBatch: 6,
    scenesPerBatch: 6,
    levelConcurrency: 2,
    timeoutSec: 240,
    maxTokens: 32_768,
    maxTurns: 240,
    reasoning: 'medium',
    contextWindow: 131_072,
    vision: false,
  } as never

  /* 画像说了这个模型只有 700 —— 就该是 700 */
  saveProfile({ provider: 'p', model: 'm', maxTokens: 700, reasoning: false })
  const p = resolveProfile(settings, 'p', 'm')
  assert.equal(p.maxTokens, 700, '画像的手填值优先于 settings 的全局默认')
  assert.equal(p.reasoning, false, '画像明确写了不推理，就不能被 settings 打开')

  deleteProfile('p', 'm')
  /* 没有画像时，settings 说了算，并按推理下限兜底 */
  const q = resolveProfile(settings, 'p', 'm')
  assert.equal(q.maxTokens, 32_768)
  assert.equal(q.reasoning, true)
})

test('budgetTimeoutMs：输出预算大时，超时时间跟着放大', () => {
  /* 16k 输出的推理模型，光吐字就可能要几分钟；240 秒不够 */
  const big = budgetTimeoutMs({ maxTokens: 16_384 } as never, 240_000)
  assert.ok(big > 240_000, `16k 预算的等待时间应大于 4 分钟，实际 ${big}`)
  assert.ok(big < 900_000, `也不该无限放大，实际 ${big}`)

  /* 小输出照设置的来，不要无端拉长等待 */
  assert.equal(budgetTimeoutMs({ maxTokens: 512 } as never, 240_000), 240_000)

  /* 模型没声明预算时，按设置 */
  assert.equal(budgetTimeoutMs(undefined, 180_000), 180_000)
  assert.equal(budgetTimeoutMs({ maxTokens: 0 } as never, 120_000), 120_000)
})

test('TRANSIENT 也认中文错误：超时不该被当成内容错误', async () => {
  /* 「超时」「没有响应」这类中文提示必须进重试分支，
     否则一次网关抖动就会把整次编译判死。 */
  const chinese = ['世界观构架师 超时：240 秒没有响应', '连接被重置', '服务暂时不可用，请稍后重试']
  for (const msg of chinese) {
    assert.ok(isTransientMessage(msg), `应当视作可重试：${msg}`)
  }
  assert.ok(!isTransientMessage('世界观构架师 输出不合规（无法解析为 JSON）'))
})

test('askJsonShrink：三次都截断才认输，并把最后的错误抛出去', async () => {
  const fakeBackend = { local: false, providerId: 'fake', modelId: 'fake', model: {}, label: 'fake' } as never
  const scales: number[] = []
  await assert.rejects(
    () =>
      askJsonShrink<{ ok: boolean }>({
        backend: fakeBackend,
        agent: 'levelwright',
        system: 'sys',
        build: (scale) => {
          scales.push(scale)
          return 'q'
        },
        coerce: () => ({ ok: true }),
        ask: (async () => {
          throw new RoleError('（stop=length）', 'levelwright', true)
        }) as never,
      }),
    /stop=length/,
  )
  assert.deepEqual(scales, [1, 0.6, 0.35])
})
