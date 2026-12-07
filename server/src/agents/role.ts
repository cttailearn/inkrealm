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
import type { CoerceFailure } from '../util/coerce-result.ts'
import { MAX_COERCE_ISSUES, describeIssues, isCoerceFailure } from '../util/coerce-result.ts'
import { asRecord, parseJsonLoose } from '../util/json.ts'

export class RoleError extends Error {
  readonly agent: AgentKey
  /** 输出被长度上限截断：这类失败重试原样提问没用，必须把问题缩小 */
  readonly truncated: boolean

  constructor(message: string, agent: AgentKey, truncated = false) {
    super(message)
    this.name = 'RoleError'
    this.agent = agent
    this.truncated = truncated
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

/**
 * 输出预算越大，等的时间就该越长。
 *
 * 一个 16k 输出的推理模型调用，光把 token 吐完就可能要四五分钟——如果超时还按
 * 小输出的标准来，用户只会看到「超时」两个字，而其实模型正在正常写。
 * 这里按 40 tokens/秒 的保守速度给预算配时间，再和设置里的超时取大者：
 * 设置是下限，不是上限。
 */
export function budgetTimeoutMs(model: Model<Api> | undefined, configured: number): number {
  const budget = Number(model?.maxTokens ?? 0)
  if (!Number.isFinite(budget) || budget <= 0) return configured
  const needed = Math.round((budget / 40) * 1000) + 60_000
  return Math.max(configured, needed)
}

/** 这次失败是不是「等一会儿再问就好」的那种。 */
export function isTransientMessage(msg: string): boolean {
  return TRANSIENT.test(msg)
}

/** 跑一次角色智能体，返回纯文本 + 调用轨迹。 */
export async function runRole(options: RoleRunOptions): Promise<RoleRunResult> {
  /* 按角色分档的模型：挂在上面的 forRole 决定这一步该用哪个后端。
     解析不出来就用全局后端，分档是优化，不该让编译翻车。 */
  let backend = options.backend
  if (backend.forRole) {
    const scoped = await backend.forRole(options.agent)
    if (scoped) backend = scoped
  }
  const started = performance.now()
  const agent = new Agent({
    streamFn: backend.streamFn,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    initialState: {
      systemPrompt: options.system,
      model: backend.model as Model<Api>,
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

  const timeoutMs = options.timeoutMs ?? budgetTimeoutMs(backend.model, configuredTimeoutMs())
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
    throw new RoleError(
      `${AGENT_NAMES[options.agent] ?? options.agent} 没有返回任何内容${why}`,
      options.agent,
      String(lastAssistant?.stopReason ?? '') === 'length',
    )
  }
  return { text, trace }
}

export interface AskJsonOptions<T> extends Omit<RoleRunOptions, 'agent'> {
  agent: AgentKey
  /**
   * 把模型输出的对象校验/规整成目标结构。
   *
   * 不合格有两种说法：返回 null（旧写法，等于「结构与约定不符」），
   * 或者返回 `coerceFail('scenes[2].branches 缺 to 字段', ...)`——后者能让修复请求
   * 指名道姓地告诉模型哪里错了，而不是让它原样再猜一遍。
   */
  coerce: (value: Record<string, unknown>) => T | CoerceFailure | null
  /** 失败了带着错误信息重试的次数 */
  retries?: number
}

/** 网络抖动、限流、网关 5xx：这些错不该让整次编译翻车，等一会儿再问一遍。 */
const TRANSIENT =
  /(connect timeout|timed out|timeout|econnreset|econnrefused|etimedout|socket hang up|fetch failed|network|429|500|502|503|504|internal server error|bad gateway|service unavailable|overloaded|terminated|other side closed|und_err_socket|und_err_connect_timeout|premature close|aborted|超时|没有响应|网络|连接被重置|连接中断|限流|稍后重试|服务不可用)/i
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
  let lastIssues: string[] = []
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
      /* 截断不是抖动：原样再问一次只会再截一次，白白再烧一遍 token。
         交给上层收缩问题（劈半重来 / 减少场次 / 调大上限）。 */
      const transient = TRANSIENT.test(msg) && !isTruncation(err)
      if (transient && attempt <= retries) {
        await sleep(1200 * attempt * attempt)
        continue
      }
      throw err
    }
    lastTrace = res.trace
    const parsed = parseJsonLoose(res.text)
    let value: T | null = null
    if (parsed) {
      const out = options.coerce(asRecord(parsed) ?? {})
      if (isCoerceFailure(out)) lastIssues = out.issues.length ? out.issues : ['输出结构与约定不符']
      else value = (out ?? null) as T | null
    } else {
      lastIssues = ['无法解析为 JSON（请只输出一个完整的 JSON 值，不要代码块、不要解释）']
    }
    if (value !== null) {
      return { value, trace: { ...res.trace, inputChars }, attempts: attempt }
    }
    if (attempt <= retries) {
      const listed = lastIssues
        .slice(0, MAX_COERCE_ISSUES)
        .map((x, i) => `${i + 1}. ${x.length > 120 ? `${x.slice(0, 120)}…` : x}`)
        .join('\n')
      promptText = `${options.user}

---
【修复请求 ${attempt}】你上一次的输出有这些问题：
${listed}

请只针对上面这几条修正，其余内容保持原样；严格只输出一个 JSON 值，不要代码块、不要解释、不要多余文字。`
      inputChars = promptText.length
    }
  }
  const snippet = (lastTrace?.raw ?? '').slice(0, 240).replace(/\s+/g, ' ')
  const lastError = describeIssues(lastIssues)
  /* 输出被截断时，最后一次的 raw 也一定是不完整的，标出来让上层换个问法 */
  const cut = /stop=length/.test(lastError) || (lastTrace?.stopReason ?? '') === 'length'
  throw new RoleError(
    `${AGENT_NAMES[options.agent] ?? options.agent} 输出不合规（${lastError}）：${snippet}`,
    options.agent,
    cut,
  )
}

/** 是不是「输出被长度上限截断」这类错误：重试原样提问没用，得把问题缩小或调大上限。 */
export function isTruncation(err: unknown): boolean {
  if (err instanceof RoleError) return err.truncated
  const msg = err instanceof Error ? err.message : String(err)
  return /stop=length|max_tokens|maximum context|context length exceeded|output limit/i.test(msg)
}

/** 截断后追加的收缩指令：不改变任务，只要求交一份更小的作业。 */
const SHRINK_HINT = `

---
【空间不够了】上一次你写到一半就被输出长度上限砍断了。这次请交一份<b>最小可用</b>的版本：
条目数量减到原先的一半以内，每段文字控制在 40 字以内，不要修饰语，不要举例。
结构必须完整（该闭合的括号、引号、数组都要闭合），宁可少写也不要写一半。`

export interface AskShrinkOptions<T> {
  backend: Backend
  agent: AgentKey
  system: string
  /** 按 scale 拼用户消息；scale < 1 时应该要求更少的东西 */
  build: (scale: number) => string
  coerce: (value: Record<string, unknown>) => T | CoerceFailure | null
  signal?: AbortSignal
  rawLimit?: number
  /** 截断后要不要自动收缩；默认 true。少数步骤（如叙事正文）不需要 */
  shrink?: boolean
  /** 收缩时打声招呼，方便用户在日志里看懂发生了什么 */
  onShrink?: (scale: number, reason: string) => void
  /** 测试注入；默认走真 askJson */
  ask?: typeof askJson
}

/** 收缩序列：原样 → 六成 → 三成半。三次都截断就认输。 */
export const SHRINK_SCALES = [1, 0.6, 0.35] as const

/**
 * 会自己把作业改小的 askJson。
 *
 * 输出被截断时原样重试没有意义——模型只会把同样的内容再写一半又被砍断。
 * 所以第一次按原样问；一旦撞上 length，就把「要几样东西」按 0.6 → 0.35 收缩，
 * 让它在同一个输出预算里交出一份完整但更小的结果。三次都不行才报错。
 */
export async function askJsonShrink<T>(options: AskShrinkOptions<T>): Promise<AskJsonResult<T> & { scale: number }> {
  const ask = options.ask ?? askJson
  const scales = options.shrink === false ? [1] : [...SHRINK_SCALES]
  let lastError: unknown

  for (let i = 0; i < scales.length; i++) {
    const scale = scales[i]!
    try {
      const res = await ask<T>({
        backend: options.backend,
        agent: options.agent,
        system: options.system,
        user: options.build(scale) + (i === 0 ? '' : SHRINK_HINT),
        coerce: options.coerce,
        retries: i === 0 ? 2 : 1,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.rawLimit ? { rawLimit: options.rawLimit } : {}),
      })
      return { ...res, scale }
    } catch (err) {
      lastError = err
      if (!isTruncation(err)) throw err
      const next = scales[i + 1]
      if (next === undefined) break
      options.onShrink?.(next, err instanceof Error ? err.message : String(err))
    }
  }
  throw lastError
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
