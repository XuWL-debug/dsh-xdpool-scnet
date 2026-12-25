/**
 * SCNet（超算互联网）as a host adapter.
 *
 * 凭据与模型目录都是**只读**发现：scnet 客户端（计算服务）已登录时把 sk-key 存在
 * `~/.sclaw/agent/scnet-credentials/*.json`，把模型缓存写在 `~/.sclaw/agent/models.json`。
 * 本适配器直接读这两处，不需要用户在卡片里再次登录。
 *
 * 网关是 OpenAI 兼容的 `https://api.scnet.cn/api/llm/v1`：SSE 正文在 `delta.content`，
 * 思考过程在 `delta.reasoning_content`；只有缓存里 `thinkingMode: "levels"` 的模型才
 * 声明思考档位（关闭用 `thinking: {type:'disabled'}`，档位用 `reasoning_effort`）。
 *
 * @module dsh-xdpool/scnet-host-adapter
 */
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  SCNET_PROVIDER_ID,
  SCNET_PROVIDER_NAME,
  SCNET_THINKING_LEVELS,
  type ScnetModel,
} from './scnet-protocol.ts'
import {
  discoverScnetCredential,
  readLocalScnetCatalog,
  type ScnetCredential,
} from './scnet-store.ts'
import { scnetChat, scnetGatewayModels } from './scnet-upstream.ts'

/** The output ceiling when the catalogue does not publish one. */
const DEFAULT_MAX_OUTPUT = 32_000

/** How long a remote catalogue fallback stays usable. */
const CATALOG_TTL_MS = 10 * 60_000

/** The tier labels the picker prints. */
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
}

/** What the adapter reads per call; injectable for tests. */
export interface ScnetHostAdapterOptions {
  /** Resolve the API key; default reads env then the scnet client's credential files. */
  credential?: () => Promise<ScnetCredential | undefined>
  /** Read the local model cache (tests point this at a fixture file). */
  catalogFile?: string
  /** Override the gateway origin (tests point this at a loopback server). */
  gatewayBase?: string
}

/** SCNet as a DSH host adapter (provider id `scnet`). */
export class ScnetHostAdapter extends LlmAdapter {
  private models: ScnetModel[] = []
  private modelsFor = ''
  private modelsAt = 0
  private readonly options: ScnetHostAdapterOptions

  constructor(options: ScnetHostAdapterOptions = {}) {
    super()
    this.options = options
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: SCNET_PROVIDER_ID, name: SCNET_PROVIDER_NAME }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const credential = await this.credential()
    if (credential === undefined) return []
    await this.refresh(credential)
    return this.models.map(model => this.describe(model))
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const known = this.models.find(row => row.id === model)
    return this.describe(known ?? {
      id: model,
      name: model,
      contextWindow: 0,
      maxTokens: DEFAULT_MAX_OUTPUT,
      supportsImage: false,
      thinking: undefined,
    })
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model, signal)
    return { model: resolved, stream: (streamOptions: GenerateOptions) => this.stream(streamOptions) }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const credential = await this.credential()
    if (credential === undefined) {
      throw new LlmError('没有发现 SCNet 凭据。请先在本机登录 scnet 客户端（计算服务）。', 'auth')
    }
    const modelId = typeof options['model'] === 'string' ? options['model'] : ''
    if (modelId === '') throw new LlmError('这条请求没有指定模型', 'invalid')
    const messages = Array.isArray(options['messages']) ? options['messages'] as unknown[] : []
    const system = typeof options['system'] === 'string' ? options['system'] : ''
    const requested = options['reasoningEffort']
    const effort = typeof requested === 'string' && requested !== '' ? requested : undefined
    const signal = options['signal'] instanceof AbortSignal
      ? options['signal'] as AbortSignal
      : new AbortController().signal
    const thinkingCapable = this.models.find(row => row.id === modelId)?.thinking === 'levels'

    const queue: { type: 'text' | 'reasoning'; text: string }[] = []
    let done = false
    let failure: Error | undefined
    const turn = scnetChat({
      apiKey: credential.key,
      modelId,
      messages,
      ...(system === '' ? {} : { system }),
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      thinkingCapable,
      signal,
      onDelta: delta => { queue.push(delta) },
      ...(this.options.gatewayBase === undefined ? {} : { gatewayBase: this.options.gatewayBase }),
    })
      .catch((error: unknown) => { failure = error instanceof Error ? error : new Error(String(error)) })
      .finally(() => { done = true })

    while (!done || queue.length > 0) {
      const next = queue.shift()
      if (next !== undefined) {
        yield next.type === 'reasoning'
          ? { type: 'reasoning-delta', index: 0, text: next.text }
          : { type: 'text-delta', index: 0, text: next.text }
        continue
      }
      if (done) break
      await Promise.race([turn, new Promise(resolve => setTimeout(resolve, 20))])
    }
    await turn
    if (failure !== undefined) throw failure
  }

  private async credential(): Promise<ScnetCredential | undefined> {
    return this.options.credential !== undefined
      ? await this.options.credential()
      : await discoverScnetCredential()
  }

  /** Read the catalogue: local scnet cache first, gateway `/models` as fallback (per TTL). */
  private async refresh(credential: ScnetCredential): Promise<void> {
    const local = await readLocalScnetCatalog(this.options.catalogFile)
    if (local.length > 0) {
      this.models = local
      this.modelsFor = credential.key
      this.modelsAt = Date.now()
      return
    }
    const changed = this.modelsFor !== credential.key
    if (!changed && this.models.length > 0 && Date.now() - this.modelsAt < CATALOG_TTL_MS) return
    try {
      const live = await scnetGatewayModels(credential.key)
      if (live.length > 0) {
        this.models = live
        this.modelsFor = credential.key
        this.modelsAt = Date.now()
      }
    } catch {
      // Keep whatever catalogue we already had; a gateway blip must not blank the picker.
    }
  }

  /** Everything the picker shows for one model. */
  private describe(model: ScnetModel): LlmResolvedModelInfo {
    const context = model.contextWindow > 0 ? model.contextWindow : 128_000
    const thinking = model.thinking === 'levels'
    const efforts = thinking ? ['off', ...SCNET_THINKING_LEVELS] : []
    return {
      provider: SCNET_PROVIDER_ID,
      id: model.id,
      name: model.name,
      inputModalities: model.supportsImage ? ['text', 'image'] : ['text'],
      defaultMaxTokens: model.maxTokens > 0 ? model.maxTokens : DEFAULT_MAX_OUTPUT,
      context: { contextWindow: context },
      ...(efforts.length === 0
        ? {}
        : {
          reasoning: {
            efforts: efforts.map(effort => ({
              id: ReasoningEffortId(effort),
              name: EFFORT_LABELS[effort] ?? effort,
            })),
            defaultEffort: ReasoningEffortId('off'),
          },
        }),
    }
  }
}
