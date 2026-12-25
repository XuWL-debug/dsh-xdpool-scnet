/**
 * SCNet（超算互联网 / 计算服务）渠道的协议常量与模型形状。
 *
 * 纯数据模块：不 import node 内建，客户端与单测都能安全引用。
 *
 * 来源：dsh-connect-scnet-plus 的 catalog.js / model-descriptor.js —— scnet 客户端
 * 在 `~/.sclaw/agent/models.json` 的 `providers.scnet.models` 里缓存了每个模型的
 * `thinkingMode: "levels"`（是否支持思考档位）、`input`（含 "image" 才支持图）、
 * `contextWindow`、`maxTokens`、`priceLabel` 等字段，这里只做归一化，不做网络请求。
 *
 * @module dsh-xdpool/scnet-protocol
 */

/** The provider id the picker groups by. */
export const SCNET_PROVIDER_ID = 'scnet'

/** The name the picker shows. */
export const SCNET_PROVIDER_NAME = '超算互联网'

/** The OpenAI-compatible gateway the scnet client talks to. */
export const SCNET_GATEWAY_BASE = 'https://api.scnet.cn/api/llm/v1'

/** Chat completion path under {@link SCNET_GATEWAY_BASE}. */
export const SCNET_CHAT_PATH = '/chat/completions'

/** Model catalogue path under {@link SCNET_GATEWAY_BASE} (fallback when the local cache is missing). */
export const SCNET_MODELS_PATH = '/models'

/** The thinking tiers `thinkingMode: "levels"` models understand on the wire. */
export const SCNET_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** One normalized SCNet model row. */
export interface ScnetModel {
  id: string
  name: string
  /** Token window the model claims. */
  contextWindow: number
  /** Output ceiling. */
  maxTokens: number
  /** Whether the catalogue declares image input. */
  supportsImage: boolean
  /**
   * `'levels'` when the wire honours a thinking-tier vocabulary (`thinkingMode` in the
   * scnet cache); `undefined` means "no vocabulary" (off-only path).
   */
  thinking: 'levels' | undefined
  /** Free models carry `priceLabel: "free"`; the display name is suffixed in that case. */
  priceLabel?: string
}

/** True when a value looks like an SCNet API key (`sk-…`). */
export function isUsableScnetKey(key: unknown): key is string {
  return typeof key === 'string' && key.trim().startsWith('sk-') && key.trim().length > 8
}

/** DSH-facing display name: free models are marked. */
export function scnetDisplayName(entry: Record<string, unknown>): string {
  const name = typeof entry['name'] === 'string' && entry['name'] !== '' ? entry['name'] : String(entry['id'])
  return entry['priceLabel'] === 'free' ? `${name} · 免费` : name
}

/** Normalize one local-cache / gateway entry into {@link ScnetModel}. */
export function normalizeScnetModel(entry: unknown): ScnetModel | undefined {
  if (entry === null || typeof entry !== 'object') return undefined
  const record = entry as Record<string, unknown>
  if (typeof record['id'] !== 'string' || record['id'] === '') return undefined
  const contextWindow = typeof record['contextWindow'] === 'number' && Number.isFinite(record['contextWindow']) && record['contextWindow'] > 0
    ? record['contextWindow']
    : 128_000
  const maxTokens = typeof record['maxTokens'] === 'number' && Number.isFinite(record['maxTokens']) && record['maxTokens'] > 0
    ? record['maxTokens']
    : Math.min(contextWindow, 8_192)
  const input = Array.isArray(record['input']) ? record['input'] : []
  const supportsImage = input.some(mode => String(mode).toLowerCase() === 'image')
  return {
    id: record['id'],
    name: scnetDisplayName(record),
    contextWindow,
    maxTokens,
    supportsImage,
    thinking: record['thinkingMode'] === 'levels' ? 'levels' : undefined,
    ...(typeof record['priceLabel'] === 'string' ? { priceLabel: record['priceLabel'] } : {}),
  }
}

/**
 * Which wire fields express the requested effort for this model.
 *
 * 只对 `thinkingMode: "levels"` 的模型发档位字段：不发 `reasoning_effort` 会被某些模型
 * 忽略、乱发又可能被不认字段的模型拒掉。`off`/未指定时显式发 `thinking: {type:"disabled"}`，
 * 这是 scnet 网关（DeepSeek 风格）关闭思考的写法。
 */
export function scnetWireEffort(requested: string | undefined, thinkingCapable: boolean): Record<string, unknown> {
  if (!thinkingCapable) return {}
  if (requested === undefined || requested === '' || requested === 'off' || requested === 'none') {
    return { thinking: { type: 'disabled' } }
  }
  if ((SCNET_THINKING_LEVELS as readonly string[]).includes(requested)) {
    return { reasoning_effort: requested }
  }
  return {}
}
