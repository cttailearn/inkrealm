/**
 * 提示词覆盖层
 *
 * 内置提示词写在 prompts.ts 里，不动的部分是常量。用户想改哪一条，
 * 就在 data/prompts.json 里存一份覆盖；跑智能体时先看覆盖、再看内置。
 *
 * 为什么不直接改 prompts.ts：
 * 1. 那是代码，改完要重启、要重新构建，也不能在界面上做「恢复默认」。
 * 2. 覆盖文件坏了 / 被删了，内置的那份永远还在——这是兜底。
 * 3. 覆盖按角色存，一本书用哪套提示词，评审的时候一眼能看见。
 */

import path from 'node:path'
import type { AgentKey, PromptInfo } from '../../../shared/types.ts'
import { AGENT_NAMES } from '../../../shared/types.ts'
import { DATA_DIR, readJson, writeJson } from '../util/fsx.ts'
import { ROLES, roleSystem } from './prompts.ts'

const PROMPTS_FILE = path.join(DATA_DIR, 'prompts.json')

/** 一条提示词最多存多少字：够写长，也不至于把设置文件撑成几 MB */
export const PROMPT_MAX = 8000

type Overrides = Partial<Record<AgentKey, string>>

function readOverrides(): Overrides {
  const raw = readJson<Record<string, unknown>>(PROMPTS_FILE, {})
  const out: Overrides = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in ROLES)) continue
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text) out[key as AgentKey] = text.slice(0, PROMPT_MAX)
  }
  return out
}

function writeOverrides(next: Overrides): void {
  writeJson(PROMPTS_FILE, next)
}

/** 这个角色当前实际生效的系统提示词（覆盖优先）。 */
export function agentSystem(key: AgentKey): string {
  const custom = readOverrides()[key]
  return custom && custom.trim() ? custom : roleSystem(key)
}

/** 给设置面板用：每个角色一条，带内置原文与当前覆盖。 */
export function listPrompts(): PromptInfo[] {
  const overrides = readOverrides()
  return Object.values(ROLES).map((role) => {
    const custom = overrides[role.key] ?? ''
    return {
      key: role.key,
      name: role.name,
      blurb: role.blurb,
      json: role.json,
      defaultText: role.system,
      customText: custom,
      edited: custom.length > 0,
    }
  })
}

/**
 * 保存一条覆盖。传空串等于恢复默认——把键删掉，而不是存一个空串，
 * 免得以后内置提示词改好了，用户这边还压着一份空的。
 */
export function savePrompt(key: AgentKey, text: string): PromptInfo[] {
  if (!(key in ROLES)) throw new Error(`${key} 不是一个已知的智能体`)
  const clean = typeof text === 'string' ? text.trim() : ''
  if (clean.length > PROMPT_MAX) throw new Error(`提示词太长了：最多 ${PROMPT_MAX} 个字`)
  const next = readOverrides()
  if (clean) next[key] = clean
  else delete next[key]
  writeOverrides(next)
  return listPrompts()
}

/** 全部恢复默认：直接删文件，比逐个删键干净。 */
export function resetPrompts(key?: AgentKey): PromptInfo[] {
  if (key) {
    const next = readOverrides()
    delete next[key]
    writeOverrides(next)
  } else {
    writeOverrides({})
  }
  return listPrompts()
}

/** 给编译日志用：这个角色现在用的是内置的还是改过的。 */
export function promptSource(key: AgentKey): 'default' | 'custom' {
  return readOverrides()[key] ? 'custom' : 'default'
}

/** 校验一个键是不是已知智能体。 */
export function isAgentKey(key: string): key is AgentKey {
  return key in ROLES
}

/** 给前端下拉用的名字表；AGENT_NAMES 里含非智能体角色（splitter 等），这里只留真跑模型的。 */
export function roleNames(): { key: AgentKey; name: string }[] {
  return Object.values(ROLES).map((role) => ({ key: role.key, name: AGENT_NAMES[role.key] ?? role.name }))
}

export { PROMPTS_FILE }
