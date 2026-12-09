/**
 * 分镜：把原文拆成旁白与台词，补写要留痕，删除要人点头。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Blueprint, Character, Scene } from '../../shared/types.ts'
import {
  addOmissions,
  attachScripts,
  pendingOmissions,
  rebuildScript,
  resolveOmission,
  scriptOf,
  splitScript,
} from '../src/pipeline/beats.ts'

const chars: Character[] = [
  {
    id: 'char_1',
    name: '沈砚',
    aliases: [],
    role: 'player',
    title: '船工',
    age: 24,
    appearance: '',
    personality: { traits: [], values: [], fears: [], voice: '' },
    motivation: '',
    secret: '',
    relationships: [],
    arc: { start: '', turn: '', end: '' },
    stats: {},
    hue: 20,
  },
  {
    id: 'char_2',
    name: '徐婆婆',
    aliases: [],
    role: 'ally',
    title: '摆渡人',
    age: 70,
    appearance: '',
    personality: { traits: [], values: [], fears: [], voice: '' },
    motivation: '',
    secret: '',
    relationships: [],
    arc: { start: '', turn: '', end: '' },
    stats: {},
    hue: 200,
  },
]

function sceneOf(): Scene {
  return {
    id: 's1',
    actId: 'act_1',
    title: '雾里钟声',
    locationId: 'loc_1',
    summary: '钟响了十七下。',
    atmosphere: '湿冷',
    beats: ['钟响了十七下'],
    participants: ['char_1', 'char_2'],
    objective: '问清钟声',
    exits: [],
    mustEvents: ['钟响了十七下'],
    passage: [
      '雾从江面漫上来，把观星台的石阶泡得发白。',
      '徐婆婆说：「别往上看，那口钟不是给人听的。」',
      '沈砚抬头，看见钟身上一层薄薄的水光。',
    ],
    lines: [],
    branches: [],
    script: [],
  }
}

function blueprintOf(scene: Scene): Blueprint {
  return {
    acts: [{ id: 'act_1', title: '第一幕', summary: '', sceneIds: [scene.id], chapterRange: [1, 1] }],
    scenes: [scene],
    endings: [],
    systems: { stats: [], clocks: [] },
    opening: { sceneId: scene.id, situation: '', hook: '' },
    victory: '',
    defeat: '',
  }
}

test('splitScript：引号里的句子变成台词，说话人认得出', () => {
  const scene = sceneOf()
  const beats = splitScript(scene, chars)
  assert.ok(beats.length >= 3)
  const line = beats.find((b) => b.kind === 'dialogue')
  assert.ok(line, '应该有台词')
  assert.equal(line.text, '别往上看，那口钟不是给人听的。')
  assert.equal(line.characterId, 'char_2')
  assert.equal(line.who, '徐婆婆')
  assert.equal(line.source, 'origin')
  // 旁白必须是原文的一部分（不增不改）
  const joined = scene.passage.join('\n')
  for (const b of beats.filter((x) => x.kind === 'view')) {
    assert.ok(joined.includes(b.text), `旁白必须逐字来自原文：${b.text}`)
  }
  // 台词也来自原文
  assert.ok(joined.includes(line.text))
})

test('splitScript：主角的台词标成本人，但不写死「你」', () => {
  /* 玩家可以扮演书中任何一个人，所以分镜层只记「这是谁」，
     「你」是渲染时按当前存档的主角换算出来的——同一份分镜要能被所有主角复用。 */
  const scene = sceneOf()
  scene.passage = ['沈砚说：「船还没走。」']
  const beats = splitScript(scene, chars)
  const line = beats.find((b) => b.kind === 'dialogue')
  assert.ok(line)
  assert.equal(line.characterId, 'char_1')
  assert.equal(line.who, '沈砚')
  assert.notEqual(line.who, '你', '「你」不能进数据：换个人扮演，这一句就成了别人说的')
})

test('splitScript：认不出说话人就不标，绝不标错人', () => {
  const scene = sceneOf()
  scene.passage = ['“又白等一夜。”徐婆婆在廊下煮茶。', '“云太厚。”']
  const beats = splitScript(scene, chars)
  const lines = beats.filter((b) => b.kind === 'dialogue')
  assert.equal(lines.length, 2)
  assert.equal(lines[0]!.who, '徐婆婆', '后面紧跟名字的引号，说话人认得出来')
  assert.equal(lines[1]!.who, undefined, '下一段没有署名的引号，不硬按到上一个人头上')
})

test('attachScripts：没有分镜的场景会被拆好，已有的不动', () => {
  const scene = sceneOf()
  const bp = blueprintOf(scene)
  const stats = attachScripts(bp, chars)
  assert.equal(stats.scenes, 1)
  assert.ok(stats.dialogue >= 1)
  assert.ok(bp.scenes[0]!.script.length >= 3)

  const before = bp.scenes[0]!.script
  const again = attachScripts(bp, chars)
  assert.equal(again.scenes, 0, '已经有分镜就不再拆')
  assert.equal(bp.scenes[0]!.script, before)
  assert.equal(again.beats, before.length)
})

test('scriptOf：老数据没有 script 时现拆一份', () => {
  const scene = sceneOf()
  const bp = blueprintOf(scene)
  const beats = scriptOf(bp, 's1', chars)
  assert.ok(beats.length >= 3)
  assert.ok(bp.scenes[0]!.script.length >= 3, '顺手写回蓝图')
})

test('addOmissions：编造的片段进不来，重复的不重复记', () => {
  const scene = sceneOf()
  const bp = blueprintOf(scene)
  const added = addOmissions(bp, 's1', 'scriptor', [
    { from: '这句话原文里没有', reason: '编的' },
    { from: '钟响', reason: '太短' },
    { from: '把观星台的石阶泡得发白', reason: '节奏慢' },
    { from: '把观星台的石阶泡得发白', reason: '又说了一遍' },
  ])
  assert.equal(added.length, 1)
  assert.equal(added[0]!.status, 'pending')
  assert.equal(pendingOmissions(bp).length, 1)
  // 提议阶段一个字都不动
  assert.equal(scene.passage[0], '雾从江面漫上来，把观星台的石阶泡得发白。')
})

test('resolveOmission：点确认才删，删完重拆分镜', () => {
  const scene = sceneOf()
  const bp = blueprintOf(scene)
  const [omit] = addOmissions(bp, 's1', 'scriptor', [{ from: '，把观星台的石阶泡得发白', reason: '细节太碎' }])
  assert.ok(omit)

  const res = resolveOmission(bp, chars, omit.id, true)
  assert.ok(res)
  assert.equal(res.removed.length, 1)
  assert.ok(!bp.scenes[0]!.passage.join('').includes('石阶泡得发白'))
  assert.equal(res.omission.status, 'approved')
  // 删完要重拆：台词仍然在
  assert.ok(bp.scenes[0]!.script.some((b) => b.kind === 'dialogue'))
})

test('resolveOmission：点保留，正文一个字都不动', () => {
  const scene = sceneOf()
  const bp = blueprintOf(scene)
  const before = [...scene.passage]
  const [omit] = addOmissions(bp, 's1', 'author', [{ from: '钟身上一层薄薄的水光', reason: '试试' }])
  assert.ok(omit)
  const res = resolveOmission(bp, chars, omit.id, false)
  assert.ok(res)
  assert.equal(res.removed.length, 0)
  assert.deepEqual(bp.scenes[0]!.passage, before)
  assert.equal(res.omission.status, 'rejected')
  assert.equal(pendingOmissions(bp).length, 0)
})

test('rebuildScript：改了原文之后重新拆一次', () => {
  const scene = sceneOf()
  const bp = blueprintOf(scene)
  attachScripts(bp, chars)
  bp.scenes[0]!.passage = ['徐婆婆说：「走吧。」']
  const rebuilt = rebuildScript(bp, 's1', chars)
  assert.ok(rebuilt)
  assert.equal(rebuilt.script.filter((b) => b.kind === 'dialogue').length, 1)
  assert.equal(bp.scenes[0]!.script.length, rebuilt.script.length)
})
