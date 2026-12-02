/**
 * 拉取一个端点有哪些模型。
 *
 * 顺序是：先问端点自己的 /models（绝大多数 OpenAI 兼容服务都有），
 * 拿不到再回落到 pi-ai 目录里已知的模型清单。
 * 全程短超时——这是设置面板里的一次点击，不该让人等。
 */
import type { ProbeModel, ProbeRequest, ProbeResult } from '../../../shared/types.ts'
import { modelsOf, presetOf, PROVIDER_PRESETS } from './providers.ts'

const TIMEOUT_MS = 9000

/** 去掉末尾斜杠；已经以 /v1 之类结尾的不再补。 */
export function normalizeBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '')
}

/** 拼出 models 端点：/v1 → /v1/models，其它原样接 /models。 */
export function modelsUrl(baseUrl: string): string {
  const base = normalizeBase(baseUrl)
  if (!base) return ''
  if (/\/models$/i.test(base)) return base
  return `${base}/models`
}

/** 从各种形状的响应里尽量抠出模型条目。 */
export function parseModelList(raw: unknown): ProbeModel[] {
  const out: ProbeModel[] = []
  const seen = new Set<string>()

  const push = (id: unknown, name?: unknown, contextWindow?: unknown) => {
    const key = typeof id === 'string' ? id.trim() : ''
    if (!key || seen.has(key)) return
    seen.add(key)
    const label = typeof name === 'string' && name.trim() ? name.trim() : key
    const ctx = Number(contextWindow)
    out.push({
      id: key,
      name: label,
      ...(Number.isFinite(ctx) && ctx > 0 ? { contextWindow: Math.round(ctx) } : {}),
    })
  }

  const rows = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? (Array.isArray((raw as Record<string, unknown>)['data'])
          ? ((raw as Record<string, unknown>)['data'] as unknown[])
          : Array.isArray((raw as Record<string, unknown>)['models'])
            ? ((raw as Record<string, unknown>)['models'] as unknown[])
            : [])
      : []

  for (const row of rows) {
    if (typeof row === 'string') {
      push(row)
      continue
    }
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    const id = r['id'] ?? r['name'] ?? r['model'] ?? r['slug']
    if (typeof id !== 'string') continue
    const ctx =
      r['context_length'] ??
      r['context_window'] ??
      r['max_context_length'] ??
      r['max_input_tokens'] ??
      (r['top_provider'] as Record<string, unknown> | undefined)?.['context_length']
    push(id, r['display_name'] ?? r['title'] ?? r['name'], ctx)
  }

  return out.sort((a, b) => a.id.localeCompare(b.id))
}

/** 挑一个像样的默认模型：避开 embedding / 语音 / 审核这类非对话模型。 */
export function pickDefault(models: ProbeModel[]): string {
  const noisy = /(embed|tts|whisper|audio|moderation|rerank|dall|image|video|ocr|guard|search|codex-mini)/i
  const good = models.filter((m) => !noisy.test(m.id))
  const pool = good.length ? good : models
  const chatty = pool.find((m) => /(gpt-4|gpt-5|claude|deepseek|kimi|glm|qwen|gemini|llama)/i.test(m.id))
  return (chatty ?? pool[0])?.id ?? ''
}

export async function probeModels(input: ProbeRequest): Promise<ProbeResult> {
  const started = Date.now()
  const base = normalizeBase(input.baseUrl)
  const providerId = input.provider ?? ''

  if (!base) {
    return { ok: false, via: 'catalog', models: [], error: '还没有填写接口地址' }
  }
  if (!/^https?:\/\//i.test(base)) {
    return { ok: false, via: 'catalog', models: [], error: '接口地址要以 http:// 或 https:// 开头' }
  }

  const headers: Record<string, string> = { accept: 'application/json' }
  const key = input.apiKey?.trim()
  if (key) headers['authorization'] = `Bearer ${key}`

  try {
    const res = await fetch(modelsUrl(base), { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const hint = res.status === 401 || res.status === 403 ? '（密钥可能不对）' : ''
      throw new Error(`端点返回 ${res.status}${hint}${text ? `：${text.slice(0, 160)}` : ''}`)
    }
    const raw: unknown = await res.json()
    const models = parseModelList(raw)
    if (!models.length) throw new Error('端点返回了内容，但没有解析出任何模型')
    return { ok: true, via: 'models', models, raw: models.length, ms: Date.now() - started }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // 回落到目录：自定义端点没在目录里，那就只能把已知模型名列出来供参考。
    const fallback = await catalogModels(providerId).catch(() => [] as ProbeModel[])
    if (fallback.length) {
      return {
        ok: true,
        via: 'catalog',
        models: fallback,
        raw: fallback.length,
        error: `没能在端点上列出模型（${reason}），以下是内置目录里的模型名`,
        ms: Date.now() - started,
      }
    }
    return { ok: false, via: 'catalog', models: [], error: reason, ms: Date.now() - started }
  }
}

async function catalogModels(providerId: string): Promise<ProbeModel[]> {
  if (!providerId || !PROVIDER_PRESETS.some((p) => p.id === providerId) || providerId === 'openai-compatible') return []
  const ids = await modelsOf(providerId)
  const preset = presetOf(providerId)
  return ids.map((id) => ({ id, name: id, ...(preset ? {} : {}) }))
}
