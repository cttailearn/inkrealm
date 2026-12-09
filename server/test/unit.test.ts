import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseJsonLoose, extractBalanced, asStringArray } from '../src/util/json.ts'
import { splitNovel } from '../src/pipeline/chapters.ts'
import { analyzeNovel } from '../src/llm/local/analyze.ts'
import { generateLocal } from '../src/llm/local/engine.ts'
import { coerceCast, coerceLevel, coerceDelta, coerceSceneBranches, coerceRoster, coerceCheckpoints, enforceCanon } from '../src/pipeline/coerce.ts'
import { isCoerceFailure } from '../src/util/coerce-result.ts'
import { auditBlueprint } from '../src/pipeline/audit.ts'
import { buildRecipe, recipeDiff, recipeKey } from '../src/pipeline/recipe.ts'
import { readOn } from '../src/game/play.ts'
import type { Branch, Character, Checkpoint, GameLocation, Scene, Settings } from '../../shared/types.ts'
import { attachPassages } from '../src/pipeline/passage.ts'
import { applyEdits, coerceEdits } from '../src/pipeline/adapt.ts'
import { playTurn, PlayError } from '../src/game/play.ts'
import { chainCanon, fillThreads } from '../src/pipeline/compile.ts'
import { askJsonShrink, isTruncation, RoleError, budgetTimeoutMs, isTransientMessage } from '../src/agents/role.ts'
import { resolveProfile, saveProfile, deleteProfile } from '../src/llm/profiles.ts'
import { classifyFailure } from '../src/pipeline/failure.ts'
import { checkpointSteps, fingerprintOf, newCheckpoint } from '../src/pipeline/checkpoint.ts'
import { initState, roll, applyDelta, checkEnding, MAX_TURNS, branchChoices, requirementGap, findBranch, turnBudget } from '../src/game/engine.ts'
import { evaluateCondition } from '../src/game/conditions.ts'
import { viewScene, applyVariant, conditionOk, conditionLabel } from '../src/pipeline/variants.ts'
import { coerceVariants, conditionKnown } from '../src/pipeline/variant-design.ts'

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
    avatars: [
      {
        id: 'av_1',
        characterId: 'char_1',
        situation: '守门人。眉眼很静。',
        drive: '弄清楚那一夜发生了什么',
        stats: { insight: 1 },
        focus: ['徐婆婆'],
        talents: [
          {
            id: 'tal_seen',
            name: '记门',
            blurb: '记得每个人几时进来',
            desc: '门轴、脚印、灯油剩多少。',
            bonus: { stat: 'insight', value: 2 },
          },
          {
            id: 'tal_gift',
            name: '随身带着三尺',
            blurb: '开局就有一件用得上的东西',
            desc: '一直带在身上。',
            grant: { inventoryAdd: [{ itemId: 'it_1', qty: 1 }] },
          },
        ],
      },
      {
        id: 'av_2',
        characterId: 'char_2',
        situation: '守钟人。站得很直。',
        drive: '确认一件旧事',
        talents: [
          {
            id: 'tal_pull',
            name: '叫得动人',
            blurb: '一句话就能把人调过来',
            desc: '这城里的人多少都欠她一顿饭。',
            grant: { clocks: { danger: -1 } },
          },
        ],
      },
    ],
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

test('checkEnding：回合耗尽只算「到此为止」，不能冒充别的基调的结局', () => {
  /* 回归：曾经写成 endings.find(e => e.kind === 'neutral') ?? endings[0]，
     于是没有 neutral 结局的书，回合一到就报「走完终幕、通关」——把没收尾说成收了尾。 */
  const { bible, blueprint } = tinyWorld()
  const book = {
    ...(blueprint as never as Record<string, unknown>),
    endings: [{ id: 'ending_face', title: '脸面赎回来了', kind: 'good', condition: '满足条件', epilogue: '你赢了。' }],
  }
  const late = { ...initState(bible as never, blueprint as never), turn: MAX_TURNS }
  const hit = checkEnding(book as never, late)
  assert.ok(hit, '回合耗尽仍应给出一个收尾')
  assert.equal(hit!.ending.kind, 'neutral', '回合耗尽是中性收尾，不是通关')
  assert.notEqual(hit!.ending.id, 'ending_face', '不能拿好结局顶替')
})

test('checkEnding：真有 neutral 结局时，通关与耗尽各归各的', () => {
  const { bible, blueprint } = tinyWorld()
  const book = {
    ...(blueprint as never as Record<string, unknown>),
    endings: [
      { id: 'ending_good', title: '走到最后', kind: 'good', condition: '走完终幕', epilogue: '你走到了最后。' },
      { id: 'ending_neutral', title: '到此为止', kind: 'neutral', condition: '没走完', epilogue: '故事停在这里。' },
    ],
  }
  const late = { ...initState(bible as never, blueprint as never), turn: MAX_TURNS }
  assert.equal(checkEnding(book as never, late)!.ending.id, 'ending_neutral')
})

test('turnBudget：书越长，给的回合越多，绝不少于设置值', () => {
  const { blueprint } = tinyWorld()
  const base = blueprint as never as Record<string, unknown>
  const withScenes = (n: number) => ({ ...base, scenes: Array.from({ length: n }, (_, i) => ({ id: `s${i}` })) })
  assert.equal(turnBudget(withScenes(10) as never, 240), 240, '小书按设置值给')
  assert.equal(turnBudget(withScenes(100) as never, 240), 300, '100 场至少 300 回合：一场三回合才走得完')
  assert.equal(turnBudget(withScenes(10) as never, 900), 900, '设置得更大就照设置来')
  assert.ok(turnBudget(withScenes(100) as never, 240) > 240, '不能被固定值掐断在结局之前')
})

test('checkEnding：回合耗尽按篇幅算，而不是按写死的 240', () => {
  const { bible, blueprint } = tinyWorld()
  const base = blueprint as never as Record<string, unknown>
  /* 一本 100 场的书，第 250 回合还不该收尾——离终点可能只差一两场 */
  const book = { ...base, scenes: Array.from({ length: 100 }, (_, i) => ({ id: `s${i}` })) }
  const state = { ...initState(bible as never, blueprint as never), turn: 250, sceneId: 'nope' }
  assert.equal(checkEnding(book as never, state), null, '250 回合对 100 场的书还早')
  assert.ok(checkEnding(book as never, { ...state, turn: 300 }), '真到预算了才收尾')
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

/* ───────────── 主角与能力 ───────────── */

test('initState：选了主角就用他的处境开局，并把能力的一次性加成算进去', () => {
  const { bible, blueprint } = tinyWorld()
  /* 徐婆婆的能力把危机减 1：这是「选一项能力」在开局那一瞬间的重量 */
  const plain = initState(bible as never, blueprint as never)
  const asGranny = initState(bible as never, blueprint as never, { avatarId: 'av_2', talentId: 'tal_pull' })
  assert.equal(asGranny.avatarId, 'av_2')
  assert.equal(asGranny.talentId, 'tal_pull')
  assert.ok(asGranny.clocks.danger! < plain.clocks.danger! + 1)
  /* 沈砚自带一件东西：不带能力与带能力的差别要看得出来 */
  const asShen = initState(bible as never, blueprint as never, { avatarId: 'av_1', talentId: 'tal_gift' })
  assert.ok(
    asShen.inventory.some((it) => it.itemId === 'it_1'),
    '能力说好给一件东西，背包里却没有',
  )
  /* 主角的属性加成也落到了数值上（沈砚洞察 +1） */
  assert.ok(asShen.stats.insight! >= plain.stats.insight!)
})

test('branchChoices：只有这个人看得见的路，别人连影子都看不到', () => {
  const { bible, blueprint } = tinyWorld()
  blueprint.scenes[0]!.branches.push({
    id: 'br_mine',
    text: '只有守门人才知道的那条侧门',
    intent: '走侧门',
    kind: 'secret' as const,
    to: 's2',
    requires: { avatar: 'av_1' },
  })
  const asShen = initState(bible as never, blueprint as never, { avatarId: 'av_1', talentId: 'tal_seen' })
  const asGranny = initState(bible as never, blueprint as never, { avatarId: 'av_2', talentId: 'tal_pull' })

  const mineIds = branchChoices(blueprint as never, asShen).map((c) => c.id)
  const otherIds = branchChoices(blueprint as never, asGranny).map((c) => c.id)
  assert.ok(mineIds.includes('br_mine'), `沈砚应当看得见自己那条路，实际 ${mineIds.join(',')}`)
  /* 关键：不匹配时是「不显示」，不是「显示成灰的」——一排灰选项会让人以为自己玩错了人 */
  assert.ok(!otherIds.includes('br_mine'), `徐婆婆不该看见守门人的路，实际 ${otherIds.join(',')}`)
  /* 服务端也要拒绝伪造的请求，规则不能只写在前端 */
  assert.equal(findBranch(blueprint as never, asGranny, 'br_mine'), undefined)
  assert.ok(findBranch(blueprint as never, asShen, 'br_mine'))
})

test('branchChoices：能力不够时选项还在，只是灰着并说明差在哪', () => {
  const { bible, blueprint } = tinyWorld()
  blueprint.scenes[0]!.branches.push({
    id: 'br_tal',
    text: '用记门的本事数一遍脚印',
    intent: '数脚印',
    kind: 'side' as const,
    to: 's2',
    requires: { talent: 'tal_seen' },
  })
  const withTalent = initState(bible as never, blueprint as never, { avatarId: 'av_1', talentId: 'tal_seen' })
  const withOther = initState(bible as never, blueprint as never, { avatarId: 'av_1', talentId: 'tal_gift' })

  const okChoice = branchChoices(blueprint as never, withTalent).find((c) => c.id === 'br_tal')
  assert.equal(okChoice?.locked, false)

  const noChoice = branchChoices(blueprint as never, withOther).find((c) => c.id === 'br_tal')
  assert.ok(noChoice, '能力不够时应显示成灰选项，而不是藏起来')
  assert.equal(noChoice.locked, true)
  assert.match(String(noChoice.hint), /这一手|没学过|能力/)
})

test('roll：主角能力的加值进骰子，也会如实记在结果里', () => {
  const { bible, blueprint } = tinyWorld()
  const state = initState(bible as never, blueprint as never, { avatarId: 'av_1', talentId: 'tal_seen' })
  const plain = roll({ seed: 'x', stat: 'insight', dc: 8, state })
  const buffed = roll({ seed: 'x', stat: 'insight', dc: 8, state, bonus: 2 })
  assert.equal(buffed.total, plain.total + 2)
  assert.equal(buffed.bonus, 2)
  assert.equal(plain.bonus, undefined, '没有加值时不该凭空多出一个字段')
})

test('playTurn：检定吃主角能力的常驻加值', () => {
  const { bible, blueprint } = tinyWorld()
  blueprint.scenes[0]!.branches[0]!.check = { stat: 'insight', dc: 8 }
  const state = initState(bible as never, blueprint as never, { avatarId: 'av_1', talentId: 'tal_seen' })
  const session = { id: 'sess_t', projectId: 'p_1', state, turns: [], createdAt: '', updatedAt: '' }
  const out = playTurn({ session: session as never, bible: bible as never, blueprint: blueprint as never, choiceId: 'br_1' })
  assert.equal(out.record.check?.bonus, 2, '带了「记门」，洞察检定就该吃到 +2')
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
  /* 光「走进最后一场」不算完，还要把这一场读完 */
  state.cursor = blueprint.scenes[1]!.passage.length
  assert.equal(checkEnding(blueprint as never, state), null, '还有 3 章没编，不该收尾')

  /* 全书都编完了：同样位置就该给结局 */
  ;(blueprint as never as { coverage: unknown }).coverage = { from: 1, to: 5, total: 5 }
  assert.notEqual(checkEnding(blueprint as never, state), null)
})

test('checkEnding：踏进终幕但还没读完，不算通关', () => {
  const { bible, blueprint } = tinyWorld()
  ;(blueprint as never as { coverage: unknown }).coverage = { from: 1, to: 5, total: 5 }
  const state = initState(bible as never, blueprint as never)
  const last = blueprint.scenes[blueprint.scenes.length - 1]!
  state.sceneId = last.id
  state.turn = 10
  state.cursor = 0
  assert.equal(checkEnding(blueprint as never, state), null, '刚进场就说通关，等于把剩下的原文扣下了')

  state.cursor = last.passage.length
  assert.notEqual(checkEnding(blueprint as never, state), null, '读完了才算走到最后')
})

/* ───────────────────── 结局条件求值 ───────────────────── */

test('evaluateCondition：认得模型写的那种人话', () => {
  const { bible, blueprint } = tinyWorld()
  const state = initState(bible as never, blueprint as never)
  state.stats = { ...state.stats, guile: 15, insight: 9, vigor: 12 }
  state.clocks = { ...state.clocks, danger: 2, expose: 0 }
  state.flags = { exposed: false, secret_leaked: true }
  const bp = bible.characters as never

  assert.equal(evaluateCondition('guile >= 13 且 danger <= 2 且 expose <= 1', state, bp), true)
  assert.equal(evaluateCondition('expose >= 4', state, bp), false)
  assert.equal(evaluateCondition('clocks.danger >= 8 或 flags.exposed == true', state, bp), false)
  assert.equal(evaluateCondition('danger >= 2 && expose <= 0', state, bp), true)
  assert.equal(evaluateCondition('guile > 15', state, bp), false)
  assert.equal(evaluateCondition('guile >= 15', state, bp), true, '边界值算满足')
})

test('evaluateCondition：认不出来的名字算「不知道」，不当成满足', () => {
  const { bible, blueprint } = tinyWorld()
  const state = initState(bible as never, blueprint as never)
  state.stats = { ...state.stats, guile: 15 }
  const bp = bible.characters as never

  assert.equal(evaluateCondition('unknown_name >= 3', state, bp), 'unknown')
  assert.equal(evaluateCondition('guile >= 13 且 unknown_name <= 1', state, bp), 'unknown', '有一半不知道，整句就不知道')
  assert.equal(evaluateCondition('unknown_name >= 3 或 guile >= 13', state, bp), true, '另一半已经足够判真')
  assert.equal(evaluateCondition('无', state, bp), true, '「无」就是没有条件')
  assert.equal(evaluateCondition('', state, bp), 'unknown')
})

test('evaluateCondition：布尔比较与取反', () => {
  const { bible, blueprint } = tinyWorld()
  const state = initState(bible as never, blueprint as never)
  state.flags = { exposed: false, answered: true }
  const bp = bible.characters as never
  assert.equal(evaluateCondition('flags.exposed == false', state, bp), true)
  assert.equal(evaluateCondition('flags.exposed == true', state, bp), false)
  assert.equal(evaluateCondition('flags.answered == true', state, bp), true)
  assert.equal(evaluateCondition('flags.answered != true', state, bp), false)
  assert.equal(evaluateCondition('!flags.exposed', state, bp), true, '取反也认')
})

test('evaluateCondition：模型把它当 JS 写，三个等号也认', () => {
  const { bible, blueprint } = tinyWorld()
  const state = initState(bible as never, blueprint as never)
  state.flags = { replied: true, leaked: true, hid: false }
  const bp = bible.characters as never
  /* 模型很爱写 `===`：不认的话，这类结局条件会永远判成「不知道」，
     然后被兜底当成「作者就是这么想的」发下去——最坏的情况是发错结局。 */
  assert.equal(evaluateCondition('flags.replied === true 且 flags.leaked === true', state, bp), true)
  assert.equal(evaluateCondition('flags.hid === true', state, bp), false)
  assert.equal(evaluateCondition('flags.hid !== true', state, bp), true)
  assert.equal(evaluateCondition('flags.replied===true&&flags.hid===false', state, bp), true)
})

test('checkEnding：条件不成立的结局不会被发下来', () => {
  const { bible, blueprint } = tinyWorld()
  ;(blueprint as never as { coverage: unknown }).coverage = { from: 1, to: 5, total: 5 }
  /* 书里只有一个 bad 结局，条件是「露馅 >= 4」 */
  ;(blueprint as never as { endings: unknown }).endings = [
    { id: 'ending_exposed', title: '露馅的那一夜', kind: 'bad', condition: 'expose >= 4', epilogue: '所有人都知道了。' },
  ]
  const state = initState(bible as never, blueprint as never)
  const last = blueprint.scenes[blueprint.scenes.length - 1]!
  state.sceneId = last.id
  state.cursor = last.passage.length
  state.turn = 10
  state.clocks = { ...state.clocks, expose: 0 }

  const hit = checkEnding(blueprint as never, state)!
  assert.ok(hit, '该收尾还是要收尾')
  assert.notEqual(hit.ending.id, 'ending_exposed', 'expose=0 不能拿到「露馅的那一夜」')
  assert.ok(hit.ending.id.startsWith('ending_'), '给出的是老实合成的结局')
})

test('checkEnding：条件是人话、判断不了时，仍按书里写的那个结局收尾', () => {
  /* 「没走完」这种条件求值器认不出来，但那是作者写的判据，不该因此换成合成结局 */
  const { bible, blueprint } = tinyWorld()
  ;(blueprint as never as { coverage: unknown }).coverage = { from: 1, to: 5, total: 5 }
  ;(blueprint as never as { endings: unknown }).endings = [
    { id: 'ending_face', title: '脸面赎回来了', kind: 'good', condition: 'guile >= 13', epilogue: '你把脸面挣回来了。' },
    { id: 'ending_neutral', title: '到此为止', kind: 'neutral', condition: '没走完', epilogue: '故事停在这里。' },
  ]
  const state = initState(bible as never, blueprint as never)
  state.turn = MAX_TURNS
  state.sceneId = 'nope'
  const hit = checkEnding(blueprint as never, state)!
  assert.equal(hit.ending.id, 'ending_neutral', '认不出来的条件不该让结局消失')
})

test('checkEnding：条件真的成立时才发那个结局', () => {
  const { bible, blueprint } = tinyWorld()
  ;(blueprint as never as { coverage: unknown }).coverage = { from: 1, to: 5, total: 5 }
  ;(blueprint as never as { endings: unknown }).endings = [
    { id: 'ending_face', title: '脸面赎回来了', kind: 'good', condition: 'guile >= 13 且 expose <= 1', epilogue: '你把脸面挣回来了。' },
  ]
  const state = initState(bible as never, blueprint as never)
  const last = blueprint.scenes[blueprint.scenes.length - 1]!
  state.sceneId = last.id
  state.cursor = last.passage.length
  state.turn = 10
  state.stats = { ...state.stats, guile: 15 }
  state.clocks = { ...state.clocks, expose: 0 }

  assert.equal(checkEnding(blueprint as never, state)!.ending.id, 'ending_face')

  state.clocks = { ...state.clocks, expose: 3 }
  assert.notEqual(checkEnding(blueprint as never, state)!.ending.id, 'ending_face', 'expose 超了就不该是这个结局')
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

test('checkpoint：逐场选项也进断点，重来时不必重写几百场', () => {
  const cp = newCheckpoint('fp', 100)
  /* 新断点里没有下面的场次：逐场结果没写就是没有，不能说成「已经写好了」 */
  assert.deepEqual(checkpointSteps(cp), [])
  cp.branches = {
    sc_1: [{ id: 'b1', text: '往雾里去', intent: '追', kind: 'canon', to: 'sc_2', by: 'levelwright' } as never],
    sc_2: [],
  }
  /* 空的场次列表也算「处理过了」——模型写不出来时存的是合成的出口，不清空就会反复问同一个问题 */
  assert.equal(Object.keys(cp.branches).length, 2)
  /* 逐场断点不影响「已经编好哪几步」的判断：它属于 options 这一步内部的进度 */
  assert.deepEqual(checkpointSteps(cp), [])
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

test('fillThreads：被模型漏掉的主角也能拿到专属支线，每项能力至少一条路', () => {
  /* 模型常常数错人：五个主角里有一个一条专属路都没织到。
     玩家挑到那一个的时候，「挑一个人来当」就成了一句空话。 */
  const w = tinyWorld()
  w.blueprint.avatars = [
    { id: 'av_1', characterId: 'char_1', situation: 's', drive: '查清那一夜', talents: [
      { id: 'tal_seen', name: '记门', blurb: '记得谁几时进来', bonus: { stat: 'insight', value: 2 } },
    ] },
    { id: 'av_2', characterId: 'char_2', situation: 's', drive: '守住这扇门', talents: [
      { id: 'tal_gift', name: '不让过', blurb: '站定就推不动', grant: { stats: { vigor: 2 } } },
    ] },
  ] as never

  /* 先只给 av_1 织一条：av_2 与两项能力都没人管 */
  w.blueprint.scenes[0]!.branches.push({
    id: 'br_only_one',
    text: '只有他会想到的一步',
    intent: '试探',
    kind: 'secret',
    to: w.blueprint.scenes[1]!.id,
    requires: { avatar: 'av_1' },
  } as never)

  const filled = fillThreads(w.blueprint as never, w.blueprint.avatars as never)
  assert.ok(filled > 0, '应当补出若干条')

  const all = w.blueprint.scenes.flatMap((s) => s.branches)
  for (const av of w.blueprint.avatars!) {
    const mine = all.filter((b) => b.requires?.avatar === av.id)
    assert.ok(mine.length >= 2, `${av.id} 应该至少有两条专属支线，实际 ${mine.length}`)
  }
  for (const av of w.blueprint.avatars!) {
    for (const t of av.talents) {
      assert.ok(
        all.some((b) => b.requires?.talent === t.id),
        `能力「${t.name}」没有对应的路，选了也看不出来`,
      )
    }
  }
  /* 补出来的路也必须指向真实场景，否则游玩时会卡死 */
  const ids = new Set(w.blueprint.scenes.map((s) => s.id))
  for (const b of all) assert.ok(ids.has(b.to), `悬空的目标：${b.to}`)

  /* 再补一次不该再长东西 */
  const again = fillThreads(w.blueprint as never, w.blueprint.avatars as never)
  assert.equal(again, 0, '补齐应当是幂等的')
})

/* ───────────── 原文变体：谁在走，决定读到哪一版 ───────────── */

test('viewScene：没有变体命中时，读到的就是原文，一个标点都不差', () => {
  /* 这是整条变体机制的底线断言：变体是叠加上去的，不是替换掉的。
     只要这条不成立，「忠于原文」就成了一句空话。 */
  const w = tinyWorld()
  const s1 = w.blueprint.scenes[0]!
  s1.variants = [
    {
      id: 'v_only_for_other',
      when: { avatar: 'av_2' },
      edits: [{ from: '钟响了十七下', to: '钟响了十八下' }],
    },
  ]
  const state = initState(w.bible as never, w.blueprint as never, { avatarId: 'av_1', talentId: 'tal_seen' })
  const view = viewScene(s1 as never, state)
  assert.deepEqual(view.passage, s1.passage, '没命中就不能改动正文')
  assert.deepEqual(view.ids, [])
  assert.deepEqual(view.edits, [])
  assert.equal(view.note, '')
})

test('viewScene：命中某个身份时只改那几处，其余段落仍是原文', () => {
  const w = tinyWorld()
  const s1 = w.blueprint.scenes[0]!
  const original = s1.passage.slice()
  s1.variants = [
    {
      id: 'v_oracle',
      when: { avatar: 'av_1' },
      paras: [1],
      edits: [{ from: '把手往袖子里收了收', to: '把手往袖子里收了收，指节在抖' }],
      why: '守门人看得出她在怕',
    },
  ]
  const state = initState(w.bible as never, w.blueprint as never, { avatarId: 'av_1', talentId: 'tal_seen' })
  const view = viewScene(s1 as never, state)
  assert.deepEqual(view.ids, ['v_oracle'])
  assert.equal(view.edits.length, 1)
  assert.equal(view.passage[0], original[0], '没被点名的段落必须逐字不变')
  assert.equal(view.passage[1], '徐婆婆没有说话，只把手往袖子里收了收，指节在抖。')
  assert.match(view.note, /改了 1 处/)
})

test('applyVariant：from 对不上原文就不改，绝不做模糊匹配', () => {
  const passage = ['钟响了十七下。', '雾从台阶底下漫上来。']
  const res = applyVariant(passage, {
    id: 'v_1',
    when: { avatar: 'av_1' },
    edits: [
      { from: '钟响了十八下', to: '钟响了十九下' }, // 原文是十七下，对不上
      { from: '雾从台阶', to: '雾从石阶' }, // 这个能对上
    ],
  } as never)
  assert.equal(res.edits.length, 1)
  assert.equal(res.passage[0], '钟响了十七下。', '对不上的必须原封不动')
  assert.equal(res.passage[1], '雾从石阶底下漫上来。')
})

test('applyVariant：同一条 from 只替换第一次，不会把整段都改掉', () => {
  const res = applyVariant(['灯亮着。灯亮着。'], {
    id: 'v_1',
    when: { avatar: 'av_1' },
    edits: [{ from: '灯亮着', to: '灯灭了' }],
  } as never)
  assert.equal(res.passage[0], '灯灭了。灯亮着。')
})

test('conditionOk：空条件不算命中，多个条件之间是「且」', () => {
  const w = tinyWorld()
  const state = initState(w.bible as never, w.blueprint as never, { avatarId: 'av_1', talentId: 'tal_seen' })
  /* 空条件等于无条件：那种变体会把整场原文换掉，比不改更糟 */
  assert.equal(conditionOk({}, state), false)
  assert.equal(conditionOk(undefined, state), false)
  assert.equal(conditionOk({ avatar: 'av_1' }, state), true)
  assert.equal(conditionOk({ avatar: 'av_2' }, state), false)
  assert.equal(conditionOk({ avatar: 'av_1', talent: 'tal_seen' }, state), true)
  /* 身份对了但能力不对：整条不成立，不能只满足一半就套上去 */
  assert.equal(conditionOk({ avatar: 'av_1', talent: 'tal_pull' }, state), false)
  assert.equal(conditionOk({ flags: ['never_set'] }, state), false)
})

test('conditionOk：来路（branch）条件只在从那条路走过来时成立', () => {
  const w = tinyWorld()
  const state = initState(w.bible as never, w.blueprint as never, { avatarId: 'av_1' })
  assert.equal(conditionOk({ branch: 'br_2' }, state, 'br_2'), true)
  assert.equal(conditionOk({ branch: 'br_2' }, state, 'br_1'), false)
})

test('conditionLabel：说明写成人话，不是 id', () => {
  const label = conditionLabel(
    { avatar: 'av_1', talent: 'tal_seen' },
    { avatar: { av_1: '沈砚' }, talent: { tal_seen: '记门' } },
  )
  assert.match(label, /沈砚/)
  assert.match(label, /记门/)
  assert.doesNotMatch(label, /av_1|tal_seen/)
})

test('coerceVariants：引用了不存在的主角/能力，整条驳回', () => {
  const w = tinyWorld()
  const s1 = w.blueprint.scenes[0]!
  const ctx = {
    avatarIds: new Set(['av_1']),
    talentIds: new Set(['tal_seen']),
    branchIds: new Set(['br_1']),
  }
  const res = coerceVariants(
    [
      { when: { avatar: 'av_1' }, edits: [{ from: '钟响了十七下', to: '钟响了十八下' }] },
      { when: { avatar: 'av_ghost' }, edits: [{ from: '雾从台阶', to: '雾从石阶' }] },
      { when: { talent: 'tal_ghost' }, edits: [{ from: '雾从台阶', to: '雾从石阶' }] },
    ],
    s1 as never,
    ctx,
  )
  assert.equal(res.variants.length, 1, '只有引用了真实 id 的那条能留下')
  assert.equal(res.rejected, 2)
  assert.ok(conditionKnown({ avatar: 'av_1' }, ctx))
  assert.ok(!conditionKnown({ avatar: 'av_ghost' }, ctx))
})

test('coerceVariants：from 不在原始原文里就驳回，且不做模糊匹配', () => {
  const w = tinyWorld()
  const s1 = w.blueprint.scenes[0]!
  const ctx = { avatarIds: new Set(['av_1']), talentIds: new Set([]), branchIds: new Set([]) }
  const res = coerceVariants(
    [
      /* 差一个字：原文是「钟响了十七下」，这里多了个改过的尾字 */
      { when: { avatar: 'av_1' }, edits: [{ from: '钟响了十八下', to: '钟响了十九下' }] },
      /* 太短，不许 */
      { when: { avatar: 'av_1' }, edits: [{ from: '钟', to: '鼓' }] },
      /* 这一条是真的逐字存在 */
      { when: { avatar: 'av_1' }, edits: [{ from: '雾从台阶底下漫上来', to: '雾从石阶底下漫上来' }] },
    ],
    s1 as never,
    ctx,
  )
  assert.equal(res.variants.length, 1)
  assert.equal(res.variants[0]!.edits[0]!.from, '雾从台阶底下漫上来')
  assert.equal(res.rejected, 2)
})

test('coerceVariants：同一条件下同一条 from 只许改一次，避免两条变体互相覆盖', () => {
  const w = tinyWorld()
  const s1 = w.blueprint.scenes[0]!
  const ctx = { avatarIds: new Set(['av_1']), talentIds: new Set([]), branchIds: new Set([]) }
  const res = coerceVariants(
    [
      { when: { avatar: 'av_1' }, edits: [{ from: '钟响了十七下', to: '钟响了十八下' }] },
      { when: { avatar: 'av_1' }, edits: [{ from: '钟响了十七下', to: '钟响了十九下' }] },
    ],
    s1 as never,
    ctx,
  )
  assert.equal(res.variants.length, 1, '第二条改的是同一处，必须驳回')
  assert.equal(res.variants[0]!.edits[0]!.to, '钟响了十八下')
})

test('coerceVariants：paras 越界与空条件都被挡住', () => {
  const w = tinyWorld()
  const s1 = w.blueprint.scenes[0]!
  const ctx = { avatarIds: new Set(['av_1']), talentIds: new Set([]), branchIds: new Set([]) }
  const res = coerceVariants(
    [
      /* 空条件：会把整场换掉，比不改更糟 */
      { when: {}, edits: [{ from: '钟响了十七下', to: '钟响了十八下' }] },
      /* paras 指向不存在的段落：限定范围后找不到 from，应当驳回 */
      { when: { avatar: 'av_1' }, paras: [9], edits: [{ from: '钟响了十七下', to: '钟响了十八下' }] },
      /* 正常一条 */
      { when: { avatar: 'av_1' }, paras: [0], edits: [{ from: '钟响了十七下', to: '钟响了十八下' }] },
    ],
    s1 as never,
    ctx,
  )
  assert.equal(res.variants.length, 1)
  assert.deepEqual(res.variants[0]!.paras, [0])
})

test('playTurn：带变体的场景翻页后，记录的正是屏幕上那一版，且能核对改了哪几句', () => {
  const w = tinyWorld()
  const s2 = w.blueprint.scenes[1]!
  s2.variants = [
    {
      id: 'v_careful',
      when: { avatar: 'av_1' },
      edits: [{ from: '晃出一个很轻的圈', to: '晃出一个很轻的圈，圈里有一点白' }],
      why: '守门人先看见水里那点白',
    },
  ]
  const session = {
    id: 'sess_1',
    projectId: 'p1',
    state: initState(w.bible as never, w.blueprint as never, { avatarId: 'av_1', talentId: 'tal_seen' }),
    turns: [],
    createdAt: '',
    updatedAt: '',
  }
  const res = playTurn({
    session: session as never,
    bible: w.bible as never,
    blueprint: w.blueprint as never,
    choiceId: 'br_1',
  })
  assert.deepEqual(res.record.variantIds, ['v_careful'])
  assert.equal(res.record.variantEdits?.length, 1)
  assert.match(res.record.passage[0]!, /圈里有一点白/)
  /* narration 必须是 passage 拼出来的那一版，界面上不会两处不一致 */
  assert.equal(res.record.narration, res.record.passage.join('\n\n'))
})

test('playTurn：没有变体命中就不写 variantIds——那意味着每个字都是原文', () => {
  const w = tinyWorld()
  const session = {
    id: 'sess_2',
    projectId: 'p1',
    state: initState(w.bible as never, w.blueprint as never, { avatarId: 'av_1', talentId: 'tal_seen' }),
    turns: [],
    createdAt: '',
    updatedAt: '',
  }
  const res = playTurn({
    session: session as never,
    bible: w.bible as never,
    blueprint: w.blueprint as never,
    choiceId: 'br_1',
  })
  assert.equal(res.record.variantIds, undefined)
  assert.equal(res.record.variantEdits, undefined)
  assert.deepEqual(res.record.passage, w.blueprint.scenes[1]!.passage)
})

/* ───────────── 结构体检：规则算的，不是模型说的 ───────────── */

test('auditBlueprint：干净的一本，体检不报错', () => {
  const w = tinyWorld()
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  const errors = report.issues.filter((i) => i.severity === 'error')
  assert.deepEqual(errors, [])
})

test('auditBlueprint：指向不存在场景的选项被标成必须修，且说清改哪一个', () => {
  const w = tinyWorld()
  w.blueprint.scenes[0]!.branches[0]!.to = 'scene_ghost'
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  const bad = report.issues.find((i) => i.code === 'dangling-branch')
  assert.ok(bad)
  assert.equal(bad!.severity, 'error')
  assert.equal(bad!.sceneId, 's1')
  assert.equal(bad!.branchId, 'br_1')
  assert.match(bad!.fix ?? '', /s1|s2/)
})

test('auditBlueprint：两条原典分支会让主线分裂，只报警不拦', () => {
  const w = tinyWorld()
  w.blueprint.scenes[0]!.branches.push({ id: 'br_extra', text: '另一条正史', intent: '', kind: 'canon' as const, to: 's2' })
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  const issue = report.issues.find((i) => i.code === 'multi-canon')
  assert.ok(issue)
  assert.equal(issue!.severity, 'warn')
  /* 原典一条都不少：不是 error，不阻止成书 */
  assert.equal(report.issues.filter((i) => i.severity === 'error').length, 0)
})

test('auditBlueprint：结局的条件没人写，这个结局就永远打不出来', () => {
  const w = tinyWorld()
  w.blueprint.endings = [
    {
      id: 'ending_yanceng',
      title: '烟总其人',
      kind: 'good' as const,
      condition: 'flags.exposed == false 且 赵玉琪好感度 >= 60',
      epilogue: '她终于认出了你。',
    },
  ]
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  const issue = report.issues.find((i) => i.code === 'ending-unreachable')
  assert.ok(issue, '该报出来')
  assert.equal(issue!.severity, 'warn', '不拦成书，但要提醒')
  assert.match(issue!.message, /exposed|好感度/, '要说清是哪几个名字')
})

test('auditBlueprint：条件里写的量真有人在维护，就不吵', () => {
  const w = tinyWorld()
  w.blueprint.scenes[0]!.branches[0]!.effects = { flags: { exposed: false }, clocks: { danger: 2 } }
  w.blueprint.endings = [
    { id: 'e1', title: '走得干净', kind: 'good' as const, condition: 'flags.exposed == false 且 danger <= 3', epilogue: '没人知道。' },
  ]
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  assert.equal(report.issues.filter((i) => i.code === 'ending-unreachable').length, 0, '有人在写的量不该报警')
})

test('auditBlueprint：条件是大白话（没有引用任何量）时不报警', () => {
  const w = tinyWorld()
  w.blueprint.endings = [{ id: 'e1', title: '走到最后', kind: 'good' as const, condition: '走完终幕', epilogue: '你走到了最后。' }]
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  assert.equal(report.issues.filter((i) => i.code === 'ending-unreachable').length, 0)
})

test('auditBlueprint：门槛高过全书加得出来的数，也报出来', () => {
  const w = tinyWorld()
  /* 全书只给徐婆婆记了一笔 +2，条件却要 >= 60 */
  w.blueprint.scenes[0]!.branches[0]!.effects = { relations: { char_2: 2 } }
  w.blueprint.endings = [
    { id: 'e1', title: '她终于点头', kind: 'good' as const, condition: 'relations.char_2 >= 60', epilogue: '她点头了。' },
  ]
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  const issue = report.issues.find((i) => i.code === 'ending-unreachable')
  assert.ok(issue, '手段够不着门槛就该说')
  assert.match(issue!.message, /最多只能加到 2/, '要说清最多能加到多少')
})

test('evaluateCondition：同一个概念换了个名字，也认得出是同一把尺子', () => {
  /* 模型写结局时叫它 flags.exposed，写分支效果时叫它 clocks.expose */
  const { bible, blueprint } = tinyWorld()
  const state = initState(bible as never, blueprint as never)
  state.flags = {}
  state.clocks = { ...state.clocks, expose: 0 }
  const bp = bible.characters as never
  /* 精确名不存在 → 退到别名，读到 clocks.expose = 0，所以 != true 也就是没露馅 */
  assert.equal(evaluateCondition('flags.exposed == false', state, bp), true, '别名要能把两个名字接上')
  state.clocks = { ...state.clocks, expose: 5 }
  assert.equal(evaluateCondition('flags.exposed == false', state, bp), false)
})

test('auditBlueprint：走不到的场景会被指出来', () => {
  const w = tinyWorld()
  w.blueprint.scenes.push({
    ...w.blueprint.scenes[1]!,
    id: 's3',
    title: '孤岛',
    branches: [{ id: 'br_9', text: '回去', intent: '', kind: 'canon' as const, to: 's1' }],
  })
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  const issue = report.issues.find((i) => i.code === 'unreachable-scene')
  assert.ok(issue)
  assert.equal(issue!.sceneId, 's3')
})

test('auditBlueprint：段内选择点的锚点对不上正文就是必须修', () => {
  const w = tinyWorld()
  ;(w.blueprint.scenes[0] as { checkpoints?: unknown[] }).checkpoints = [
    {
      id: 'cp_x',
      anchor: '一句正文里根本没有的话',
      para: 0,
      branches: [{ id: 'cpb_1', text: '往前', intent: '', kind: 'canon' as const, to: 's2' }],
    },
  ]
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  const issue = report.issues.find((i) => i.code === 'checkpoint-anchor')
  assert.ok(issue)
  assert.equal(issue!.severity, 'error')
  assert.equal(issue!.checkpointId, 'cp_x')
})

test('auditBlueprint：引导了不存在的属性键，会被认出来', () => {
  const w = tinyWorld()
  w.blueprint.scenes[0]!.branches[0]!.check = { stat: 'lucky', dc: 10 }
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  const issue = report.issues.find((i) => i.code === 'check-stat-unknown')
  assert.ok(issue)
  assert.equal(issue!.severity, 'error')
})

test('auditBlueprint：同样的蓝图永远得到同样的结论（只有 at 变）', () => {
  const w = tinyWorld()
  w.blueprint.scenes[0]!.branches[0]!.to = 'scene_ghost'
  const a = auditBlueprint(w.blueprint as never, w.bible as never)
  const b = auditBlueprint(w.blueprint as never, w.bible as never)
  assert.deepEqual(a.issues, b.issues)
  assert.equal(a.rules, b.rules)
})

test('auditBlueprint：选择点压在本场最后一段上还指回本场，就是空转，要报出来', () => {
  const w = tinyWorld()
  const s1 = w.blueprint.scenes[0]!
  s1.passage = ['钟响了十七下。', '徐婆婆没有说话，只把手往袖子里收了收。']
  s1.checkpoints = [
    {
      id: 'cp_tail',
      anchor: '徐婆婆没有说话，只把手往袖子里收了收',
      para: 1,
      branches: [
        { id: 'cp_tail_a', text: '出声替她辩一句', intent: '护人', kind: 'side' as const, to: 's1' },
        { id: 'cp_tail_b', text: '不接话，等门口那人进来', intent: '观望', kind: 'canon' as const, to: 's2' },
      ],
    },
  ]
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  const issue = report.issues.find((i) => i.code === 'self-loop')
  assert.ok(issue, '压在本场末尾的选择点自环，和章末自环是同一个毛病')
  assert.equal(issue!.checkpointId, 'cp_tail')
  assert.equal(issue!.branchId, 'cp_tail_a')
})

test('auditBlueprint：后面还有段落可读的选择点，指回本场不算毛病', () => {
  const w = tinyWorld()
  const s1 = w.blueprint.scenes[0]!
  s1.checkpoints = [
    {
      id: 'cp_mid',
      anchor: '钟响了十七下',
      para: 0,
      branches: [{ id: 'cp_mid_a', text: '接着往下读', intent: '继续', kind: 'canon' as const, to: 's1' }],
    },
  ]
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  assert.equal(report.issues.find((i) => i.code === 'self-loop'), undefined, '后面还有段可读，这不是空转')
})

test('auditBlueprint：最后一场里的自环只提醒，不催人改——那里点不到', () => {
  const w = tinyWorld()
  /* 最后一场读完就收尾了：结局先弹出来，这些选项玩家一次都点不到。
     作者改不动、也不该被催着改，所以只给 info。 */
  const last = w.blueprint.scenes[1]!
  last.checkpoints = [
    {
      id: 'cp_last',
      anchor: '船已经离岸',
      para: 0,
      branches: [{ id: 'cp_last_a', text: '再回头看一眼岸', intent: '留恋', kind: 'side' as const, to: last.id }],
    },
  ]
  const report = auditBlueprint(w.blueprint as never, w.bible as never)
  const issue = report.issues.find((i) => i.code === 'self-loop')
  assert.ok(issue, '还是要说一声')
  assert.equal(issue!.severity, 'info', '但不能算「建议修」——玩家点不到，也没什么可修的')
})

/* ───────────── 逐场选项趟 ───────────── */

test('coerceSceneBranches：悬空目标被丢掉，能用的才留下', () => {
  const out = coerceSceneBranches(
    {
      branches: [
        { text: '循着原典往下读', to: 's2', kind: 'canon' },
        { text: '去一个不存在的地方', to: 'nowhere' },
      ],
    },
    { sceneId: 's1', targets: ['s1', 's2'], nextId: 's2' },
  )
  assert.ok(!isCoerceFailure(out))
  const list = out as Branch[]
  assert.equal(list.length, 1)
  assert.equal(list[0]!.to, 's2')
  assert.equal(list[0]!.kind, 'canon')
  assert.match(list[0]!.id, /^br_s1_/)
})

test('coerceSceneBranches：一条都不合格时，说清每条为什么被丢', () => {
  const out = coerceSceneBranches(
    { branches: [{ text: '出海', to: 'nowhere' }] },
    { sceneId: 's1', targets: ['s1', 's2'], nextId: 's2' },
  )
  assert.ok(isCoerceFailure(out))
  const fail = out as { issues: string[] }
  assert.match(fail.issues.join('\n'), /nowhere/)
})

test('coerceSceneBranches：这一场一定有且只有一条 canon，而且指向下一场', () => {
  const out = coerceSceneBranches(
    {
      branches: [
        { text: '绕个远路', to: 's1', kind: 'side' },
        { text: '往前', to: 's2', kind: 'side' },
        { text: '第三条', to: 's2', kind: 'canon' },
      ],
    },
    { sceneId: 's1', targets: ['s1', 's2'], nextId: 's2' },
  )
  const list = out as Branch[]
  const canons = list.filter((b) => b.kind === 'canon')
  assert.equal(canons.length, 1)
  assert.equal(canons[0]!.to, 's2')
})

test('coerceSceneBranches：已有的同一句话不会被重复生成', () => {
  const out = coerceSceneBranches(
    { branches: [{ text: '往前', to: 's2', kind: 'canon' }] },
    { sceneId: 's1', targets: ['s1', 's2'], nextId: 's2', existingText: ['往前'] },
  )
  assert.ok(isCoerceFailure(out))
})

/* ───────────── enforceCanon ───────────── */

test('enforceCanon： pointing at the next scene wins, others degrade to side', () => {
  const scene = {
    id: 's1',
    branches: [
      { id: 'a', text: 'A', intent: '', kind: 'canon' as const, to: 's9' },
      { id: 'b', text: 'B', intent: '', kind: 'canon' as const, to: 's2' },
      { id: 'c', text: 'C', intent: '', kind: 'secret' as const, to: 's3', requires: { stat: 'insight', min: 5 } },
    ],
  } as never as Scene
  enforceCanon(scene, 's2')
  assert.equal(scene.branches.filter((b) => b.kind === 'canon').length, 1)
  assert.equal(scene.branches.find((b) => b.id === 'b')!.kind, 'canon')
  assert.equal(scene.branches.find((b) => b.id === 'a')!.kind, 'side')
  /* secret 不动：它本来就不是主线 */
  assert.equal(scene.branches.find((b) => b.id === 'c')!.kind, 'secret')
})

test('enforceCanon：没有一条指向下一场时，也保住恰好一条 canon', () => {
  const scene = {
    id: 's1',
    branches: [
      { id: 'a', text: 'A', intent: '', kind: 'canon' as const, to: 's9' },
      { id: 'b', text: 'B', intent: '', kind: 'canon' as const, to: 's3' },
    ],
  } as never as Scene
  enforceCanon(scene, 's2')
  assert.equal(scene.branches.filter((b) => b.kind === 'canon').length, 1)
})

/* ───────────── 卷宗官 ───────────── */

test('coerceRoster：只补新出场的人，且绝不产生第二个 player', () => {
  const out = coerceRoster(
    {
      characters: [
        { name: '沈砚' },
        { name: '柳无咎', role: 'player' },
      ],
      locations: [{ name: '沉钟渡' }],
      ledger: { summary: '这一卷在雾里走完了' },
    },
    { knownNames: ['沈砚'], knownPlaces: [], from: 1, to: 6, usedLocationIds: ['loc_1'] },
  )
  assert.ok(!isCoerceFailure(out))
  const res = out as { characters: Character[]; locations: GameLocation[] }
  assert.deepEqual(
    res.characters.map((c) => c.name),
    ['柳无咎'],
  )
  assert.equal(res.characters[0]!.role, 'ally')
  assert.equal(res.locations.length, 1)
})

test('coerceRoster：新地点 id 撞车时自动换一个后缀', () => {
  const out = coerceRoster(
    {
      characters: [],
      locations: [{ id: 'loc_1', name: '沉钟渡' }],
      ledger: { summary: '这一卷在雾里走完了' },
    },
    { knownNames: [], knownPlaces: [], from: 1, to: 6, usedLocationIds: ['loc_1'] },
  )
  const res = out as { locations: GameLocation[] }
  assert.equal(res.locations.length, 1)
  assert.notEqual(res.locations[0]!.id, 'loc_1')
})

test('coerceRoster：什么都给不出来时说清楚要什么', () => {
  const out = coerceRoster(
    { characters: [], locations: [] },
    { knownNames: [], knownPlaces: [], from: 1, to: 6, usedLocationIds: [] },
  )
  assert.ok(isCoerceFailure(out))
  assert.match((out as { issues: string[] }).issues.join('\n'), /ledger\.summary/)
})

/* ───────────── 段内选择点 ───────────── */

function tinyScene() {
  return {
    id: 's1',
    passage: ['钟响了十七下。雾从台阶底下漫上来，把灯罩啃掉一圈。', '徐婆婆没有说话，只把手往袖子里收了收。'],
  } as never as Scene
}

test('coerceCheckpoints：锚点逐字存在才算，para 由正文算出来', () => {
  const out = coerceCheckpoints(
    {
      checkpoints: [
        {
          anchor: '雾从台阶底下漫上来，把灯罩啃掉一圈',
          branches: [{ text: '往上看', to: 's2', kind: 'canon' }],
        },
      ],
    },
    { scene: tinyScene(), targets: ['s1', 's2'], nextId: 's2' },
  )
  assert.ok(!isCoerceFailure(out))
  const list = out as Checkpoint[]
  assert.equal(list.length, 1)
  assert.equal(list[0]!.para, 0)
  assert.equal(list[0]!.branches[0]!.kind, 'canon')
  assert.match(list[0]!.id, /^cp_s1_/)
})

test('coerceCheckpoints：锚点在正文里找不到就丢掉这个选择点，不凭空插位置', () => {
  const out = coerceCheckpoints(
    {
      checkpoints: [
        { anchor: '这句话正文里根本没有出现过吧', branches: [{ text: '走', to: 's2', kind: 'canon' }] },
      ],
    },
    { scene: tinyScene(), targets: ['s1', 's2'], nextId: 's2' },
  )
  assert.ok(isCoerceFailure(out))
  assert.match((out as { issues: string[] }).issues.join('\n'), /逐字找不到/)
})

test('coerceCheckpoints：锚点太短不算——八个字定不住一个位置', () => {
  const out = coerceCheckpoints(
    { checkpoints: [{ anchor: '钟响了', branches: [{ text: '走', to: 's2', kind: 'canon' }] }] },
    { scene: tinyScene(), targets: ['s1', 's2'], nextId: 's2' },
  )
  assert.ok(isCoerceFailure(out))
})

test('coerceCheckpoints：多个选择点按段号排序，读起来才顺', () => {
  const out = coerceCheckpoints(
    {
      checkpoints: [
        {
          anchor: '徐婆婆没有说话，只把手往袖子里收了收',
          branches: [{ text: '问她', to: 's2', kind: 'canon' }],
        },
        {
          anchor: '雾从台阶底下漫上来，把灯罩啃掉一圈',
          branches: [{ text: '看雾', to: 's2', kind: 'canon' }],
        },
      ],
    },
    { scene: tinyScene(), targets: ['s1', 's2'], nextId: 's2' },
  )
  const list = out as Checkpoint[]
  assert.equal(list.length, 2)
  assert.deepEqual(
    list.map((c) => c.para),
    [0, 1],
  )
})

/* ───────────── 配方指纹 ───────────── */

function tinySettings(over: Record<string, unknown> = {}) {
  return {
    provider: 'inkrealm-local',
    model: 'inkrealm-storyteller',
    apiKey: '',
    baseUrl: '',
    temperature: 0.85,
    lang: 'zh-CN',
    speed: 'full',
    verbosity: 'normal',
    chaptersPerBatch: 6,
    scenesPerBatch: 6,
    levelConcurrency: 2,
    timeoutSec: 600,
    maxTokens: 16384,
    maxTurns: 60,
    reasoning: false,
    ...over,
  } as never as Settings
}

test('buildRecipe + recipeKey：同样的设置得到同样的键', () => {
  const a = recipeKey(buildRecipe(tinySettings()))
  const b = recipeKey(buildRecipe(tinySettings()))
  assert.equal(a, b)
})

test('recipeKey：换模型就换配方——前后半本不能混着写', () => {
  const a = recipeKey(buildRecipe(tinySettings()))
  const b = recipeKey(buildRecipe(tinySettings({ model: 'deepseek-v4.1-flash' })))
  assert.notEqual(a, b)
})

test('recipeKey：温度差一点点也算换配方，但两位小数以内不算', () => {
  const a = recipeKey(buildRecipe(tinySettings({ temperature: 0.85 })))
  const same = recipeKey(buildRecipe(tinySettings({ temperature: 0.8500001 })))
  const diff = recipeKey(buildRecipe(tinySettings({ temperature: 0.9 })))
  assert.equal(a, same)
  assert.notEqual(a, diff)
})

test('recipeDiff：把改动翻译成人话，而不是一串哈希', () => {
  const diff = recipeDiff(buildRecipe(tinySettings()), buildRecipe(tinySettings({ model: 'glm-4.7' })))
  assert.ok(diff.some((x) => /模型/.test(x)))
  assert.ok(diff.length > 0)
})

/* ───────────── 阅读游标与段内选择点 ───────────── */

test('readOn：一口气读到下一个段内选择点，不消耗回合、不改数值', () => {
  const w = tinyWorld()
  /* 铺长一点：两个选择点之间才有「还剩多少段」可数 */
  w.blueprint.scenes[0]!.passage = [
    '钟响了十七下。',
    '雾从台阶底下漫上来，把灯罩啃掉一圈。',
    '徐婆婆没有说话，只把手往袖子里收了收。',
    '台阶下的水洼里映着一点灯光，晃了两下就不见了。',
  ]
  const scene = w.blueprint.scenes[0] as { checkpoints?: Checkpoint[] }
  scene.checkpoints = [
    {
      id: 'cp_1',
      anchor: '雾从台阶底下漫上来，把灯罩啃掉一圈',
      para: 1,
      branches: [{ id: 'cpb_1', text: '继续', intent: '', kind: 'canon' as const, to: 's2' }],
    },
  ]
  const session = {
    id: 'sess_3',
    projectId: 'p1',
    state: initState(w.bible as never, w.blueprint as never),
    turns: [],
    createdAt: '',
    updatedAt: '',
  }
  const first = readOn({ session: session as never, bible: w.bible as never, blueprint: w.blueprint as never })
  assert.equal(first.state.turn, 0, '读一页不算一回合')
  assert.equal(first.state.sceneId, 's1', '还没选，就别挪场')
  assert.ok(first.passage.length >= 1)
  /* 停在第 1 段之后：这一口读了两段，本场还剩两段 */
  assert.equal(first.passage.length, 2)
  assert.equal(first.remaining, 2)
  assert.equal(first.checkpoint?.id, 'cp_1')
})

test('readOn：把终幕读到末尾的那一口就是结局，不能留一屏空白让人干点', () => {
  const w = tinyWorld()
  const last = w.blueprint.scenes[w.blueprint.scenes.length - 1]!
  last.passage = ['最后一页。', '灯灭了。']
  /* 站在终幕倒数第二段：再读一口就读完了 */
  const session = {
    id: 'sess_4',
    projectId: 'p1',
    state: { ...initState(w.bible as never, w.blueprint as never), sceneId: last.id, cursor: 1, turn: 9, visitedScenes: [last.id] },
    turns: [],
    createdAt: '',
    updatedAt: '',
  }
  const res = readOn({ session: session as never, bible: w.bible as never, blueprint: w.blueprint as never })
  assert.equal(res.remaining, 0, '这一口读完，本场不剩段落')
  assert.ok(res.ending, '读完了就该收尾，而不是让玩家对着空屏点一个原地打转的选项')
  assert.equal(res.choices.length, 0, '已经有结局了，就别再发选项')
  assert.equal(session.state.endingId, res.ending!.id, '结局要落进存档，刷新页面也还在')
})

test('readOn：还没读完的中间那一口不会提前收尾', () => {
  const w = tinyWorld()
  const last = w.blueprint.scenes[w.blueprint.scenes.length - 1]!
  last.passage = ['第一页。', '第二页。', '第三页。']
  /* 中间插一个段内选择点：这样「读一口」才可能停在半路，而不是一口气读到尾 */
  ;(last as { checkpoints?: Checkpoint[] }).checkpoints = [
    {
      id: 'cp_last_1',
      anchor: '第一页',
      para: 0,
      branches: [{ id: 'cpb_last_1', text: '继续', intent: '', kind: 'canon' as const, to: last.id }],
    },
  ]
  const session = {
    id: 'sess_5',
    projectId: 'p1',
    state: { ...initState(w.bible as never, w.blueprint as never), sceneId: last.id, cursor: 0, turn: 9, visitedScenes: [last.id] },
    turns: [],
    createdAt: '',
    updatedAt: '',
  }
  const res = readOn({ session: session as never, bible: w.bible as never, blueprint: w.blueprint as never })
  assert.equal(res.ending, undefined, '才读了三分之一，故事没到收尾的时候')
  assert.ok(res.passage.length > 0)
  assert.ok(res.remaining > 0, '后面还有段落没读')
})
