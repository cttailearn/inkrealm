import { createModels, type MutableModels, type Provider } from '@earendil-works/pi-ai'

export interface ProviderPreset {
  id: string
  label: string
  /** 官方接口地址；设置面板拿它当占位与「一键填回」 */
  baseUrl?: string
  hint: string
  defaultModel: string
  local?: boolean
}

/** 可选 provider（按中文用户常用程度排序） */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'inkrealm-local', label: '墨境本地演绎引擎', hint: '无需密钥 · 离线可玩', defaultModel: 'inkrealm-storyteller', local: true },
  { id: 'deepseek', label: 'DeepSeek', hint: 'DEEPSEEK_API_KEY', defaultModel: 'deepseek-chat', baseUrl: 'https://api.deepseek.com' },
  { id: 'zai', label: '智谱 GLM', hint: 'ZAI_API_KEY', defaultModel: 'glm-4.6', baseUrl: 'https://api.z.ai/api/coding/paas/v4' },
  { id: 'moonshotai', label: '月之暗面 Kimi', hint: 'MOONSHOT_API_KEY', defaultModel: 'kimi-k2-0905-preview', baseUrl: 'https://api.moonshot.ai/v1' },
  { id: 'moonshotai-cn', label: 'Kimi（国内站）', hint: 'MOONSHOT_API_KEY', defaultModel: 'kimi-k2-0905-preview', baseUrl: 'https://api.moonshot.cn/v1' },
  { id: 'openai', label: 'OpenAI', hint: 'OPENAI_API_KEY', defaultModel: 'gpt-5.4', baseUrl: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic Claude', hint: 'ANTHROPIC_API_KEY', defaultModel: 'claude-sonnet-4-5', baseUrl: 'https://api.anthropic.com' },
  { id: 'google', label: 'Google Gemini', hint: 'GEMINI_API_KEY', defaultModel: 'gemini-2.5-pro', baseUrl: 'https://generativelanguage.googleapis.com' },
  { id: 'openrouter', label: 'OpenRouter 聚合', hint: 'OPENROUTER_API_KEY', defaultModel: 'anthropic/claude-sonnet-4.5', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'minimax', label: 'MiniMax', hint: 'MINIMAX_API_KEY', defaultModel: 'MiniMax-M3', baseUrl: 'https://api.minimax.io/v1' },
  { id: 'groq', label: 'Groq', hint: 'GROQ_API_KEY', defaultModel: 'openai/gpt-oss-120b', baseUrl: 'https://api.groq.com/openai/v1' },
  { id: 'xai', label: 'xAI Grok', hint: 'XAI_API_KEY', defaultModel: 'grok-4.3', baseUrl: 'https://api.x.ai/v1' },
  { id: 'mistral', label: 'Mistral', hint: 'MISTRAL_API_KEY', defaultModel: 'mistral-large-latest', baseUrl: 'https://api.mistral.ai/v1' },
  { id: 'together', label: 'Together AI', hint: 'TOGETHER_API_KEY', defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash', baseUrl: 'https://api.together.xyz/v1' },
  { id: 'nvidia', label: 'NVIDIA NIM', hint: 'NVIDIA_API_KEY', defaultModel: 'google/gemma-3-12b-it', baseUrl: 'https://integrate.api.nvidia.com/v1' },
  { id: 'cerebras', label: 'Cerebras', hint: 'CEREBRAS_API_KEY', defaultModel: 'gpt-oss-120b', baseUrl: 'https://api.cerebras.ai/v1' },
  { id: 'fireworks', label: 'Fireworks', hint: 'FIREWORKS_API_KEY', defaultModel: 'accounts/fireworks/models/deepseek-v4p1-flash', baseUrl: 'https://api.fireworks.ai/inference/v1' },
  { id: 'huggingface', label: 'Hugging Face', hint: 'HF_TOKEN', defaultModel: 'deepseek-ai/DeepSeek-V3', baseUrl: 'https://router.huggingface.co/v1' },
  { id: 'openai-compatible', label: '自定义 OpenAI 兼容端点', hint: '在下方填写 Base URL 与密钥', defaultModel: '' },
]

const FACTORIES: Record<string, () => Promise<Provider>> = {
  openai: async () => (await import('@earendil-works/pi-ai/providers/openai')).openaiProvider(),
  anthropic: async () => (await import('@earendil-works/pi-ai/providers/anthropic')).anthropicProvider(),
  google: async () => (await import('@earendil-works/pi-ai/providers/google')).googleProvider(),
  deepseek: async () => (await import('@earendil-works/pi-ai/providers/deepseek')).deepseekProvider(),
  openrouter: async () => (await import('@earendil-works/pi-ai/providers/openrouter')).openrouterProvider(),
  zai: async () => (await import('@earendil-works/pi-ai/providers/zai')).zaiProvider(),
  moonshotai: async () => (await import('@earendil-works/pi-ai/providers/moonshotai')).moonshotaiProvider(),
  'moonshotai-cn': async () => (await import('@earendil-works/pi-ai/providers/moonshotai-cn')).moonshotaiCnProvider(),
  minimax: async () => (await import('@earendil-works/pi-ai/providers/minimax')).minimaxProvider(),
  groq: async () => (await import('@earendil-works/pi-ai/providers/groq')).groqProvider(),
  xai: async () => (await import('@earendil-works/pi-ai/providers/xai')).xaiProvider(),
  mistral: async () => (await import('@earendil-works/pi-ai/providers/mistral')).mistralProvider(),
  together: async () => (await import('@earendil-works/pi-ai/providers/together')).togetherProvider(),
  nvidia: async () => (await import('@earendil-works/pi-ai/providers/nvidia')).nvidiaProvider(),
  cerebras: async () => (await import('@earendil-works/pi-ai/providers/cerebras')).cerebrasProvider(),
  fireworks: async () => (await import('@earendil-works/pi-ai/providers/fireworks')).fireworksProvider(),
  huggingface: async () => (await import('@earendil-works/pi-ai/providers/huggingface')).huggingfaceProvider(),
}

let registry: MutableModels | undefined
const loading = new Map<string, Promise<void>>()

export function getRegistry(): MutableModels {
  if (!registry) registry = createModels()
  return registry
}

/** 装入某个 provider（幂等） */
export async function loadProvider(id: string): Promise<boolean> {
  const factory = FACTORIES[id]
  if (!factory) return false
  const reg = getRegistry()
  if (reg.getModels(id).length > 0) return true
  const existing = loading.get(id)
  if (existing) {
    await existing
    return true
  }
  const task = (async () => {
    const provider = await factory()
    reg.setProvider(provider)
  })()
  loading.set(id, task)
  try {
    await task
    return true
  } catch {
    loading.delete(id)
    return false
  } finally {
    loading.delete(id)
  }
}

export function presetOf(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id)
}

/** 目录里的模型名（进程内缓存，失败不缓存以便重试） */
const modelCache = new Map<string, string[]>()

export async function modelsOf(id: string): Promise<string[]> {
  const cached = modelCache.get(id)
  if (cached) return cached
  const preset = presetOf(id)
  if (!preset || preset.local) return []
  const ok = await loadProvider(id)
  if (!ok) return []
  const ids = getRegistry()
    .getModels(id)
    .map((m) => m.id)
    .filter(Boolean)
  if (!ids.length) return []
  ids.sort()
  modelCache.set(id, ids)
  return ids
}
