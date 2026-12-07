/**
 * 后端解析：把「设置」翻译成一个可用的模型 + 一条 StreamFn
 *
 * - provider = inkrealm-local：走本地生成引擎（零成本、可离线、可端到端验证）
 * - 其它 provider：走 pi-ai 的真实适配器；用户填的 Key / 温度 / baseUrl 逐层覆盖
 * - 模型能力（上下文、输出上限、多模态、推理强度）来自 profile：手填优先，其次目录，最后默认
 */

import { createProvider } from '@earendil-works/pi-ai'
import type { Api, Model, SimpleStreamOptions, ThinkingLevel } from '@earendil-works/pi-ai'
import type { Provider } from '@earendil-works/pi-ai'
import { stream as ocStream, streamSimple as ocStreamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { LOCAL_MODEL, LOCAL_MODEL_ID, LOCAL_PROVIDER_ID, localStreamFn } from './local/provider.ts'
import { resolveProfile } from './profiles.ts'
import { getRegistry, loadProvider, presetOf } from './providers.ts'
import { resolveApiKey } from './settings.ts'
import type { ModelProfile, Settings } from '../../../shared/types.ts'

export interface Backend {
  local: boolean
  providerId: string
  modelId: string
  model: Model<Api>
  streamFn: StreamFn
  label: string
  profile: ModelProfile
  /**
   * 这个角色该用哪个后端。
   *
   * 由编译流程挂在全局后端上：`runRole` 拿到 agent 之后先问一句，
   * 于是「按角色分档模型」不需要改任何一处 askJson 调用。
   * 没配分档时返回 undefined，等同于「沿用全局」。
   */
  forRole?: (agent: string) => Promise<Backend | undefined>
}

export class BackendError extends Error {}

/** 自定义 OpenAI 兼容端点的 provider 缓存（同一 baseUrl+model+能力 只建一次） */
const customCache = new Map<string, { provider: Provider<Api>; model: Model<Api> }>()

function makeCustom(
  baseUrl: string,
  modelId: string,
  label: string,
  profile: ModelProfile,
): { provider: Provider<Api>; model: Model<Api> } {
  const key = `${baseUrl}::${modelId}::${profile.contextWindow}::${profile.maxTokens}::${profile.vision}::${profile.reasoning}`
  const hit = customCache.get(key)
  if (hit) return hit
  const id = `custom-${Buffer.from(key).toString('base64url').slice(-12)}`
  const model = {
    id: modelId,
    name: label || modelId,
    api: 'openai-completions',
    provider: id,
    baseUrl,
    input: profile.vision ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: profile.reasoning,
    contextWindow: profile.contextWindow,
    maxTokens: profile.maxTokens,
    // 自定义端点多半不认 developer 角色与 store；推理强度默认放行——
    // 目录探测靠不住，用户填了强度就是想发出去。
    compat: {
      supportsDeveloperRole: false,
      supportsStore: false,
      supportsReasoningEffort: true,
      maxTokensField: 'max_tokens',
    },
  } as unknown as Model<Api>

  const provider = createProvider({
    id,
    name: label || '自定义端点',
    baseUrl,
    auth: {
      apiKey: {
        name: 'API Key',
        async resolve(input) {
          const cred = input.credential
          const fromCred = cred && cred.type === 'api_key' ? cred.key : undefined
          const fromEnv = process.env['INKREAL_API_KEY']
          const apiKey = fromCred ?? fromEnv
          return apiKey ? { auth: { apiKey }, source: fromCred ? 'settings' : 'INKREAL_API_KEY' } : undefined
        },
      },
    },
    models: [model],
    api: { stream: ocStream, streamSimple: ocStreamSimple },
  })
  const entry = { provider, model }
  customCache.set(key, entry)
  return entry
}

/** 把设置解析成 backend。真实 provider 需要先加载适配器模块。 */
export async function makeBackend(settings: Settings): Promise<Backend> {
  if (settings.provider === LOCAL_PROVIDER_ID) {
    return {
      local: true,
      providerId: LOCAL_PROVIDER_ID,
      modelId: LOCAL_MODEL_ID,
      model: LOCAL_MODEL,
      streamFn: localStreamFn,
      label: 'InkRealm 本地演绎引擎',
      profile: { contextWindow: 128_000, maxTokens: 32_768, vision: false, reasoning: false, effort: 'off' },
    }
  }

  const models = getRegistry()
  const apiKey = resolveApiKey(settings)
  const preset = presetOf(settings.provider)
  const temperature = clampTemp(settings.temperature)

  // 自定义 OpenAI 兼容端点：不依赖任何内置目录
  if (settings.provider === 'openai-compatible') {
    const baseUrl = (settings.baseUrl || '').trim()
    if (!baseUrl) throw new BackendError('自定义端点需要填写 Base URL')
    const modelId = (settings.model || '').trim() || 'gpt-4o-mini'
    const profile = resolveProfile(settings, settings.provider, modelId)
    const { provider, model } = makeCustom(baseUrl, modelId, preset?.label ?? '自定义端点', profile)
    models.setProvider(provider)
    return {
      local: false,
      providerId: 'openai-compatible',
      modelId,
      model,
      streamFn: realStreamFn(models.streamSimple.bind(models), model, apiKey, temperature, profile.effort),
      label: `${preset?.label ?? '自定义端点'} · ${modelId}`,
      profile,
    }
  }

  const loaded = await loadProvider(settings.provider)
  if (!loaded) throw new BackendError(`provider ${settings.provider} 尚未支持`)

  const found = models.getModel(settings.provider, settings.model)
  if (!found) {
    const list = models
      .getModels(settings.provider)
      .map((m) => m.id)
      .slice(0, 12)
    throw new BackendError(
      `模型 ${settings.model} 不在 ${preset?.label ?? settings.provider} 的目录中${list.length ? `，可用：${list.join(', ')}` : ''}`,
    )
  }

  const profile = resolveProfile(settings, settings.provider, settings.model, {
    contextWindow: found.contextWindow,
    maxTokens: found.maxTokens,
    reasoning: found.reasoning,
    input: found.input as string[],
  })

  // 允许用自定义 baseUrl 覆盖（代理 / 私有网关）；能力以 profile 为准
  const patched: Model<Api> = {
    ...found,
    ...(settings.baseUrl ? { baseUrl: settings.baseUrl.trim() } : {}),
    input: profile.vision ? (['text', 'image'] as Model<Api>['input']) : (['text'] as Model<Api>['input']),
    contextWindow: profile.contextWindow,
    maxTokens: profile.maxTokens,
    reasoning: profile.reasoning,
  } as Model<Api>
  const model = patched

  return {
    local: false,
    providerId: settings.provider,
    modelId: settings.model,
    model,
    streamFn: realStreamFn(models.streamSimple.bind(models), model, apiKey, temperature, profile.effort),
    label: `${preset?.label ?? settings.provider} · ${settings.model}`,
    profile,
  }
}

function clampTemp(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0.85
  return Math.min(1.5, Math.max(0, v))
}

/**
 * 真实模型 StreamFn：每次请求把 Key / 温度 / 推理强度显式传下去，不做全局状态共享。
 *
 * 推理强度只在模型声明 reasoning 时才发（关掉时绝不带，免得端点 400）。
 * pi-ai 会把 'off' 之外的等级 clamp 到这个模型支持的范围内。
 */
function realStreamFn(
  streamSimple: (model: Model<Api>, context: never, options?: SimpleStreamOptions) => unknown,
  model: Model<Api>,
  apiKey: string,
  temperature: number,
  effort: string,
): StreamFn {
  const reasoning = effort && effort !== 'off' && model.reasoning ? (effort as ThinkingLevel) : undefined
  return (_model, context, options) => {
    const merged = {
      ...(options ?? {}),
      temperature,
      ...(apiKey ? { apiKey } : {}),
      ...(reasoning ? { reasoning } : {}),
    } as SimpleStreamOptions
    return (streamSimple as unknown as StreamFn)(model, context, merged)
  }
}

/** 供 UI 探活：当前设置是否配置完整。 */
export function describeBackend(b: Backend): { provider: string; model: string; local: boolean; label: string } {
  return { provider: b.providerId, model: b.modelId, local: b.local, label: b.label }
}

/* ─────────────────────── 按角色分档的模型 ─────────────────────── */

/**
 * 结构关卡要的是稳、台词归因要的是快、原文校订要的是听话。
 *
 * 拿同一个模型跑所有角色，要么贵要么糙：给台词归因排 1908 句上最强的模型，
 * 钱花在不需要推理的地方；给关卡设计用小模型，结构又会崩。
 * 这里让每个角色可以单独指定 provider / model / 温度 / 输出上限，
 * 没配的角色沿用全局设置。
 */

const roleCache = new Map<string, Promise<Backend>>()

/** 把一个角色的覆盖合并进全局设置，得到这个角色真正要用的设置。 */
export function settingsForRole(agent: string, base: Settings): Settings {
  const role = base.roleModels?.[agent]
  if (!role) return base
  const provider = role.provider?.trim() || base.provider
  const model = role.model?.trim() || base.model
  return {
    ...base,
    provider,
    model,
    temperature: typeof role.temperature === 'number' ? role.temperature : base.temperature,
    ...(typeof role.maxTokens === 'number' && role.maxTokens > 0 ? { maxTokens: role.maxTokens } : {}),
  }
}

/**
 * 这个角色这次该用哪个后端。
 *
 * 任何一步失败都不该由「分档模型没配好」来背锅：解不出来就退回全局后端，
 * 只在日志里说一句。角色分档是优化，不是正确性的前提。
 */
export async function backendForRole(
  agent: string,
  base: Backend,
  settings: Settings,
): Promise<{ backend: Backend; fallbackNote?: string }> {
  const role = settings.roleModels?.[agent]
  if (!role) return { backend: base }
  const scoped = settingsForRole(agent, settings)
  if (scoped.provider === base.providerId && scoped.model === base.modelId && scoped.temperature === settings.temperature) {
    return { backend: base }
  }
  const key = `${agent}|${scoped.provider}|${scoped.model}|${scoped.temperature}|${scoped.maxTokens}|${scoped.baseUrl}|${scoped.reasoning}|${scoped.apiKey ? 'k' : '-'}`
  let pending = roleCache.get(key)
  if (!pending) {
    pending = makeBackend(scoped)
    roleCache.set(key, pending)
    /* 失败了要把缓存清掉，否则这个角色会一直拿到同一个失败的 Promise */
    pending.catch(() => roleCache.delete(key))
  }
  try {
    return { backend: await pending }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { backend: base, fallbackNote: `${agent} 的分档模型用不了（${msg}），这次退回全局模型` }
  }
}

/** 设置改了之后调用：分档模型要重新解析。 */
export function clearRoleBackends(): void {
  roleCache.clear()
}
