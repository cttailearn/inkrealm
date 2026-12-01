/**
 * 本地引擎的 pi-ai 适配层
 *
 * 把本地生成器包装成一条合法的 pi-ai 事件流：这样 agent-core 的 Agent 在两种模式下
 * （本地 / 云端）走的是完全相同的协议，不需要任何 if 分支。
 */

import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai'
import { createFauxCore, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { AssistantMessageEventStream } from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { generateLocal } from './engine.ts'

export const LOCAL_PROVIDER_ID = 'inkrealm-local'
export const LOCAL_MODEL_ID = 'inkrealm-storyteller'

export const LOCAL_MODEL = {
  id: LOCAL_MODEL_ID,
  name: 'InkRealm 本地演绎引擎',
  api: LOCAL_PROVIDER_ID,
  provider: LOCAL_PROVIDER_ID,
  baseUrl: 'local://inkrealm',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 200_000,
  maxTokens: 8_192,
} as unknown as Model<Api>

/** 从 transcript 里取最后一条用户消息的纯文本。 */
export function lastUserText(context: TranscriptContext): string {
  const messages: Message[] = context.messages ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const content = m.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((part) => (part && part.type === 'text' ? part.text : ''))
        .filter(Boolean)
        .join('\n')
    }
    return ''
  }
  return ''
}

/** 从 transcript 里拼出 system 段（system 消息 content 可能是字符串或分段结构）。 */
export function systemText(context: TranscriptContext): string {
  const out: string[] = []
  for (const m of context.messages ?? []) {
    if (m.role !== 'system') continue
    const content = m.content
    if (typeof content === 'string') {
      out.push(content)
      continue
    }
    if (content && typeof content === 'object') {
      const rec = content as unknown as Record<string, unknown>
      const sections = rec['sections']
      if (sections && typeof sections === 'object') {
        for (const [key, value] of Object.entries(sections as Record<string, unknown>)) {
          out.push(`【${key}】${typeof value === 'string' ? value : JSON.stringify(value)}`)
        }
      } else if (typeof rec['text'] === 'string') {
        out.push(rec['text'])
      }
    }
  }
  return out.join('\n')
}

/**
 * 本地 StreamFn：每次调用新建一个隔离的 faux core，避免并发智能体争抢同一个响应队列。
 * 生成器按 payload.task 分派，因此对上层来说就是一个正常的模型。
 */
export const localStreamFn: StreamFn = (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
  const core = createFauxCore({
    provider: LOCAL_PROVIDER_ID,
    api: LOCAL_PROVIDER_ID,
    models: [{ id: LOCAL_MODEL_ID, name: 'InkRealm 本地演绎引擎', contextWindow: 200_000, maxTokens: 8_192 }],
  })
  const payload = lastUserText(context)
  core.setResponses([
    (): AssistantMessage => {
      const text = generateLocal(payload)
      return fauxAssistantMessage(text)
    },
  ])
  return core.streamSimple(model ?? (core.getModel() as unknown as Model<Api>), context, options)
}
