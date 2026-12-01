/* 编辑器：改一场、加/改/删一条选项、AI 补分支的清洗与 id 避重 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addBranch, EditError, normalizeBranch, patchScene, removeBranch, repairBranchIds, updateBranch } from '../src/edit/ops.ts'
import { coerceBranches } from '../src/pipeline/coerce.ts'

/** 最小蓝图：两场，第一场一条 canon 一条 secret */
function tinyBlueprint() {
  return {
    acts: [{ id: 'act_1', title: '幕一', summary: '', sceneIds: ['s1', 's2'], chapterRange: [1, 2] }],
    scenes: [
      {
        id: 's1',
        actId: 'act_1',
        title: '雾里钟声',
        locationId: 'loc_1',
        summary: '钟响',
        atmosphere: '雾',
        mustEvents: ['钟响了十七下'],
        beats: [],
        passage: ['钟响了十七下。'],
        lines: [],
        participants: [],
        objective: '找到那样东西',
        exits: [{ to: 's2', label: '往深处走' }],
        branches: [
          { id: 'br_1', text: '跟着钟声走', intent: '追声', kind: 'canon', to: 's2' },
          { id: 'br_2', text: '盯住婆婆的袖口', intent: '试探', kind: 'secret', to: 's2', requires: { stat: 'insight', min: 8 }, hint: '洞察不足 8' },
        ],
      },
      {
        id: 's2',
        actId: 'act_1',
        title: '沉钟渡',
        locationId: 'loc_1',
        summary: '渡口',
        atmosphere: '',
        mustEvents: [],
        beats: [],
        passage: ['船已经离岸。'],
        lines: [],
        participants: [],
        objective: '',
        exits: [{ to: 's1', label: '回去' }],
        branches: [{ id: 'br_3', text: '回到岸上', intent: '折返', kind: 'canon', to: 's1' }],
      },
    ],
    endings: [
      { id: 'end_good', title: '把钟停下', kind: 'good', condition: '', epilogue: '' },
      { id: 'end_bad', title: '另一种晒干方式', kind: 'bad', condition: '', epilogue: '' },
    ],
    systems: {
      stats: [
        { key: 'vigor', label: '元气', min: 0, max: 20 },
        { key: 'insight', label: '洞察', min: 0, max: 10 },
      ],
      clocks: [{ key: 'danger', label: '危机', max: 10 }],
    },
    opening: { sceneId: 's1', situation: '雾里', hook: '钟声' },
    victory: '',
    defeat: '',
  } as never as import('../../shared/types.ts').Blueprint
}

test('patchScene：只改结构字段，正文 passage 一个字都不动', () => {
  const bp = tinyBlueprint()
  const before = bp.scenes[0]!.passage.slice()
  const scene = patchScene(bp, 's1', { title: '雾里的钟', objective: '把话说清楚', mustEvents: ['钟响了十七下', '有人应了一声'] })
  assert.equal(scene.title, '雾里的钟')
  assert.equal(scene.objective, '把话说清楚')
  assert.equal(scene.mustEvents.length, 2)
  assert.deepEqual(bp.scenes[0]!.passage, before)
})

test('patchScene：标题清空要报错，不能把场景改成没名字', () => {
  const bp = tinyBlueprint()
  assert.throws(() => patchScene(bp, 's1', { title: '  ' }), (err: unknown) => err instanceof EditError && /标题/.test((err as Error).message))
  assert.throws(() => patchScene(bp, 's9', {}), (err: unknown) => err instanceof EditError && /没有这一场/.test((err as Error).message))
})

test('normalizeBranch：目标场景必须存在，不然这条选项是死路', () => {
  const bp = tinyBlueprint()
  const scene = bp.scenes[0]!
  assert.throws(
    () => normalizeBranch(bp, scene, { text: '去火星', to: 's9' }, 'br_x'),
    (err: unknown) => err instanceof EditError && /场景不存在/.test((err as Error).message),
  )
  assert.throws(
    () => normalizeBranch(bp, scene, { text: '', to: 's2' }, 'br_x'),
    (err: unknown) => err instanceof EditError && /不能为空/.test((err as Error).message),
  )
  /* 通向自己也可以：原地再看一圈是合法玩法 */
  const loop = normalizeBranch(bp, scene, { text: '再走一圈', to: 's1' }, 'br_x')
  assert.equal(loop.to, 's1')
})

test('normalizeBranch：隐秘分支没有条件就报错，检定难度被夹到 2–30', () => {
  const bp = tinyBlueprint()
  const scene = bp.scenes[0]!
  assert.throws(
    () => normalizeBranch(bp, scene, { text: '偷偷问一句', to: 's2', kind: 'secret' }, 'br_x'),
    (err: unknown) => err instanceof EditError && /隐秘分支要有条件/.test((err as Error).message),
  )
  const withCheck = normalizeBranch(bp, scene, { text: '翻检痕迹', to: 's2', check: { stat: 'insight', dc: 99 } }, 'br_x')
  assert.equal(withCheck.check?.dc, 30)
  assert.equal(withCheck.kind, 'side')
})

test('addBranch：加进去就出现在选项里，重复文字要拦', () => {
  const bp = tinyBlueprint()
  const branch = addBranch(bp, 's1', { text: '把灯举高', to: 's2' })
  assert.equal(bp.scenes[0]!.branches.length, 3)
  assert.ok(bp.scenes[0]!.branches.some((b) => b.id === branch.id))
  assert.throws(
    () => addBranch(bp, 's1', { text: '把灯举高', to: 's2' }),
    (err: unknown) => err instanceof EditError && /已经在选项里了/.test((err as Error).message),
  )
})

test('updateBranch：改文字与去向，id 保持不变', () => {
  const bp = tinyBlueprint()
  const before = bp.scenes[0]!.branches[0]!
  const after = updateBranch(bp, 's1', 'br_1', { text: '顺着钟声往前走', to: 's1' })
  assert.equal(after.id, before.id)
  assert.equal(after.text, '顺着钟声往前走')
  assert.equal(after.to, 's1')
  assert.throws(
    () => updateBranch(bp, 's1', 'nope', { text: 'x' }),
    (err: unknown) => err instanceof EditError && /已经不在了/.test((err as Error).message),
  )
})

test('removeBranch：删掉之后不再出现在选项里', () => {
  const bp = tinyBlueprint()
  const gone = removeBranch(bp, 's1', 'br_2')
  assert.equal(gone.id, 'br_2')
  assert.equal(bp.scenes[0]!.branches.length, 1)
  assert.ok(!bp.scenes[0]!.branches.some((b) => b.id === 'br_2'))
})

test('repairBranchIds：撞车的 id 就地改名，玩法层才找得到分支', () => {
  const bp = tinyBlueprint()
  bp.scenes[0]!.branches.push({ id: 'br_1', text: '另一条也叫 br_1', intent: '', kind: 'side', to: 's2' })
  assert.equal(repairBranchIds(bp), true)
  const ids = bp.scenes[0]!.branches.map((b) => b.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(repairBranchIds(bp), false)
})

test('coerceBranches：文字重复的选项被合并，kind 与去向保留', () => {
  const out = coerceBranches([
    { text: '往渡口去', to: 's2', kind: 'canon' },
    { text: '往渡口去', to: 's1', kind: 'side' },
    { text: '问一句没人敢问的话', to: 's2', kind: 'secret' },
  ])
  assert.equal(out.length, 2)
  assert.equal(out[0]!.to, 's2')
  assert.equal(out[1]!.kind, 'secret')
})

test('coerceBranches 不负责校验目标是否存在——这一层由 coerceLevel 与编辑器负责', () => {
  /* 目标是否真实存在要看整张蓝图，所以这里放行，由上层过滤（编辑器里由 sanitizeSuggested 丢掉） */
  const out = coerceBranches([{ text: '往火星去', to: 's9', kind: 'side' }])
  assert.equal(out.length, 1)
  assert.equal(out[0]!.to, 's9')
})
