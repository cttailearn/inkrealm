/**
 * 智能体执行器
 *
 * 每个「角色」都是一次独立的 pi-agent-core Agent 调用：独立的系统提示词、独立的
 * transcript、独立的 token 预算。这样叙事者不会被世界观的措辞污染，NPC 演员之间
 * 也不会互相看见对方的内心独白。
 */

import { Agent } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Message, Model } from '@earendil-works/pi-ai'
import type { AgentKey, AgentTrace } from '../../../shared/types.ts'
import { AGENT_NAMES } from '../../../shared/types.ts'
import type { Backend } from '../llm/backend.ts'
import { getSettings } from '../llm/settings.ts'
import { asRecord, parseJsonLoose } from '../util/json.ts'

export class RoleError extends Error {
  readonly agent: AgentKey

  constructor(message: string, agent: AgentKey) {
    super(message)
    this.name = 'RoleError'
    this.agent = agent
  }
}

export interface RoleRunOptions {
  backend: Backend
  agent: AgentKey
  system: string
  user: string
  sessionId?: string
  signal?: AbortSignal
  onDelta?: (delta: string) => void
  /** 记录在 trace.raw 里的截断上限 */
  rawLimit?: number
  /** 单次调用最长等待毫秒数（默认 240s） */
  timeoutMs?: number
}

export interface RoleRunResult {
  text: string
  trace: AgentTrace
}

function textOf(message: Message): string {
  if (message.role !== 'assistant') return ''
  const msg = message as AssistantMessage
  return (msg.content ?? [])
    .map((part) => (part && part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('')
}

/** 单次角色调用最长等多久：模型端卡住时不能把整次编译吊死。 */
const DEFAULT_TIMEOUT_MS = 240_000

/**
 * 超时时间跟着设置走，但不希望每次调用都读一遍文件。
 * 两秒缓存：用户在设置面板改完，下一次编译就生效，翻书时不做多余 IO。
 */
let cachedTimeout = 0
let cachedAt = 0
function configuredTimeoutMs(): number {
  const now = Date.now()
  if (now - cachedAt > 2000) {
    try {
      const sec = Number(getSettings().timeoutSec)
      cachedTimeout = Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0
    } catch {
      cachedTimeout = 0
    }
    cachedAt = now
  }
  return cachedTimeout || DEFAULT_TIMEOUT_MS
}

/** 跑一次角色智能体，返回纯文本 + 调用轨迹。 */
export async function runRole(options: RoleRunOptions): Promise<RoleRunResult> {
  const started = performance.now()
  const agent = new Agent({
    streamFn: options.backend.streamFn,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    initialState: {
      systemPrompt: options.system,
      model: options.backend.model as Model<Api>,
      tools: [],
    },
  })

  let streamed = ''
  const off = agent.subscribe((event) => {
    if (event.type === 'message_update') {
      const inner = event.assistantMessageEvent
      if (inner && inner.type === 'text_delta' && inner.delta) {
        streamed += inner.delta
        options.onDelta?.(inner.delta)
      }
      return
    }
  })

  const timeoutMs = options.timeoutMs ?? configuredTimeoutMs()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    agent.abort()
  }, timeoutMs)

  const onAbort = () => agent.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })

  let failure: unknown
  try {
    await agent.prompt(options.user)
  } catch (err) {
    failure = err
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    off()
  }

  if (timedOut) {
    throw new RoleError(`${AGENT_NAMES[options.agent] ?? options.agent} 超时：${Math.round(timeoutMs / 1000)} 秒没有响应`, options.agent)
  }

  const messages = agent.state.messages ?? []
  let text = ''
  let lastAssistant: AssistantMessage | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.role === 'assistant') {
      lastAssistant = msg as AssistantMessage
      text = textOf(msg)
      if (text) break
    }
  }
  if (!text) text = streamed

  const ms = Math.round(performance.now() - started)
  const trace: AgentTrace = {
    agent: options.agent,
    label: AGENT_NAMES[options.agent] ?? options.agent,
    ms,
    inputChars: options.system.length + options.user.length,
    outputChars: text.length,
    raw: text.slice(0, options.rawLimit ?? 4000),
    ok: !failure && Boolean(text),
    ...(lastAssistant?.stopReason ? { stopReason: String(lastAssistant.stopReason) } : {}),
    ...(lastAssistant?.usage?.totalTokens ? { tokens: lastAssistant.usage.totalTokens } : {}),
  }

  if (options.signal?.aborted) throw new RoleError('已取消', options.agent)
  if (failure) {
    const msg = failure instanceof Error ? failure.message : String(failure)
    throw new RoleError(`${AGENT_NAMES[options.agent] ?? options.agent} 调用失败：${msg}`, options.agent)
  }
  if (agent.state.errorMessage) {
    throw new RoleError(`${AGENT_NAMES[options.agent] ?? options.agent} 返回错误：${agent.state.errorMessage}`, options.agent)
  }
  if (!text.trim()) {
    const why = lastAssistant
      ? `（stop=${String(lastAssistant.stopReason ?? '?')}，tokens=${lastAssistant.usage?.totalTokens ?? '?'}）`
      : ''
    throw new RoleError(`${AGENT_NAMES[options.agent] ?? options.agent} 没有返回任何内容${why}`, options.agent)
  }
  return { text, trace }
}

export interface AskJsonOptions<T> extends Omit<RoleRunOptions, 'agent'> {
  agent: AgentKey
  /** 把模型输出的对象校验/规整成目标结构；返回 null 表示不合格 */
  coerce: (value: Record<string, unknown>) => T | null
  /** 失败了带着错误信息重试的次数 */
  retries?: number
}

/** 网络抖动、限流、网关 5xx：这些错不该让整次编译翻车，等一会儿再问一遍。 */
const TRANSIENT =
  /(connect timeout|timed out|timeout|econnreset|econnrefused|etimedout|socket hang up|fetch failed|network|429|500|502|503|504|internal server error|bad gateway|service unavailable|overloaded)/i
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface AskJsonResult<T> {
  value: T
  trace: AgentTrace
  attempts: number
}

/**
 * 要求模型输出 JSON 并解析。解析/校验失败时带上错误说明追加一轮修复请求，
 * 这是我们对所有 LLM 结构化产出的统一兜底。
 */
export async function askJson<T>(options: AskJsonOptions<T>): Promise<AskJsonResult<T>> {
  const retries = options.retries ?? 2
  let lastError = ''
  let lastTrace: AgentTrace | undefined
  let promptText = options.user
  let inputChars = options.user.length

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    let res: RoleRunResult
    try {
      res = await runRole({ ...options, user: promptText })
    } catch (err) {
      // 网络抖动 / 限流：同一个问题再问一遍，最多三次
      const msg = err instanceof Error ? err.message : String(err)
      const transient = TRANSIENT.test(msg)
      if (transient && attempt <= retries) {
        await sleep(1200 * attempt * attempt)
        continue
      }
      throw err
    }
    lastTrace = res.trace
    const parsed = parseJsonLoose(res.text)
    const value = parsed ? options.coerce(asRecord(parsed) ?? {}) : null
    if (value !== null) {
      return { value, trace: { ...res.trace, inputChars }, attempts: attempt }
    }
    lastError = parsed ? '结构与约定不符' : '无法解析为 JSON'
    if (attempt <= retries) {
      promptText = `${options.user}\n\n---\n【修复请求 ${attempt}】你上一次的输出${lastError}。请严格只输出一个 JSON 值，不要代码块、不要解释、不要多余文字。`
      inputChars = promptText.length
    }
  }
  const snippet = (lastTrace?.raw ?? '').slice(0, 240).replace(/\s+/g, ' ')
  throw new RoleError(`${AGENT_NAMES[options.agent] ?? options.agent} 输出不合规（${lastError}）：${snippet}`, options.agent)
}

/** 受限并发跑一组任务，保持输入顺序返回。 */
export async function pMap<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), Math.max(1, items.length)) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      out[index] = await fn(items[index]!, index)
    }
  })
  await Promise.all(workers)
  return out
}
