/**
 * 提示词覆盖层：保存、生效、恢复默认、非法输入。
 *
 * 这些用例会真的读写 data/prompts.json，所以每条用例结束都重置一次，
 * 不给开发机留下残留状态。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { agentSystem, listPrompts, PROMPT_MAX, promptSource, resetPrompts, savePrompt } from '../src/agents/prompts-store.ts'
import { roleSystem } from '../src/agents/prompts.ts'

test('提示词：默认全部是内置版本', () => {
  resetPrompts()
  const all = listPrompts()
  assert.ok(all.length >= 9, `应该至少九个智能体，实际 ${all.length}`)
  assert.ok(all.every((p) => !p.edited && p.customText === ''))
  assert.ok(all.every((p) => p.defaultText.length > 20))
  resetPrompts()
})

test('提示词：改动立刻生效，空串等于恢复默认', () => {
  resetPrompts()
  assert.equal(agentSystem('worldsmith'), roleSystem('worldsmith'))
  assert.equal(promptSource('worldsmith'), 'default')

  savePrompt('worldsmith', '你是一个只关心潮汐的世界观构架师。')
  assert.equal(agentSystem('worldsmith'), '你是一个只关心潮汐的世界观构架师。')
  assert.equal(promptSource('worldsmith'), 'custom')
  assert.equal(listPrompts().find((p) => p.key === 'worldsmith')?.edited, true)
  /* 没改的那几个不受影响 */
  assert.equal(agentSystem('castforge'), roleSystem('castforge'))

  savePrompt('worldsmith', '   ')
  assert.equal(promptSource('worldsmith'), 'default')
  assert.equal(agentSystem('worldsmith'), roleSystem('worldsmith'))
  resetPrompts()
})

test('提示词：未知角色与超长文本都被拒绝', () => {
  assert.throws(() => savePrompt('narrator' as never, 'x'), /不是一个已知的智能体/)
  assert.throws(() => savePrompt('worldsmith', '字'.repeat(PROMPT_MAX + 1)), /太长/)
  resetPrompts()
})
