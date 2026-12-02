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
