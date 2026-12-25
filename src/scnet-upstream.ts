/**
 * SCNet（超算互联网）上游：OpenAI 兼容的 chat completions（SSE）与 /models 兜底目录。
 *
 * 对齐 dsh-connect-scnet-plus 的网关用法：`Authorization: Bearer sk-…`，SSE 流里
 * `choices[0].delta.content` 是正文、`delta.reasoning_content` 是思考过程；关闭思考用
 * `thinking: { type: 'disabled' }`，档位用 `reasoning_effort`（见 scnetWireEffort）。
 *
 * @module dsh-xdpool/scnet-upstream
 */
import {
  SCNET_CHAT_PATH,
  SCNET_GATEWAY_BASE,
  SCNET_MODELS_PATH,
  normalizeScnetModel,
  scnetWireEffort,
  type ScnetModel,
} from './scnet-protocol.ts'

/** One streamed delta from the gateway. */
export interface ScnetDelta {
  type: 'text' | 'reasoning'
  text: string
}

/** What a completed turn produced. */
export interface ScnetResult {
  text: string
  reasoning: string
  finishReason?: string
  usage?: { input: number; output: number }
}

/** Flatten a host message's content into plain text（忽略图片块，v1 只发文本）。 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (typeof record['text'] === 'string') parts.push(record['text'])
  }
  return parts.join('')
}

/** Convert the host's transcript plus system prompt into OpenAI chat messages. */
function toWireMessages(messages: readonly unknown[], system: string | undefined): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const systemParts: string[] = []
  if (system !== undefined && system !== '') systemParts.push(system)
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const record = message as Record<string, unknown>
    const rawRole = record['role']
    if (rawRole === 'system') {
      const text = textOf(record['content'])
      if (text !== '') systemParts.push(text)
      continue
    }
    const role = rawRole === 'assistant' ? 'assistant' : 'user'
    const content = textOf(record['content'])
    if (content === '') continue
    out.push({ role, content })
  }
  if (systemParts.length > 0) out.unshift({ role: 'system', content: systemParts.join('\n') })
  return out
}

/** Read the gateway's OpenAI-compatible `/models` (fallback when the local cache is missing). */
export async function scnetGatewayModels(apiKey: string, signal?: AbortSignal, gatewayBase: string = SCNET_GATEWAY_BASE): Promise<ScnetModel[]> {
  const response = await fetch(`${gatewayBase}${SCNET_MODELS_PATH}`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    signal: signal ?? AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`SCNet /models HTTP ${response.status}`)
  const body = await response.json() as Record<string, unknown>
  const data = Array.isArray(body['data']) ? body['data'] : []
  const out: ScnetModel[] = []
  for (const entry of data) {
    const model = normalizeScnetModel(entry)
    if (model !== undefined) out.push(model)
  }
  return out
}

/** Run one streamed chat turn against the SCNet gateway. */
export async function scnetChat(input: {
  apiKey: string
  modelId: string
  messages: readonly unknown[]
  system?: string
  reasoningEffort?: string
  thinkingCapable?: boolean
  signal: AbortSignal
  onDelta?: (delta: ScnetDelta) => void
  /** Override the gateway origin (tests point this at a loopback server). */
  gatewayBase?: string
}): Promise<ScnetResult> {
  const payload: Record<string, unknown> = {
    model: input.modelId,
    messages: toWireMessages(input.messages, input.system),
    stream: true,
    stream_options: { include_usage: true },
    ...scnetWireEffort(input.reasoningEffort, input.thinkingCapable === true),
  }

  const response = await fetch(`${input.gatewayBase ?? SCNET_GATEWAY_BASE}${SCNET_CHAT_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: `Bearer ${input.apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: input.signal,
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    let message = text.trim()
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      const err = parsed['error'] as Record<string, unknown> | undefined
      if (err !== undefined && typeof err['message'] === 'string') message = err['message']
      else if (typeof parsed['message'] === 'string') message = parsed['message']
    } catch { /* keep raw text */ }
    throw new Error(`SCNet 网关 HTTP ${response.status}${message === '' ? '' : `：${message.slice(0, 300)}`}`)
  }
  if (response.body === null) throw new Error('SCNet 上游没有返回内容')

  let text = ''
  let reasoning = ''
  let finishReason: string | undefined
  const usage = { input: 0, output: 0 }
  const decoder = new TextDecoder()
  let buffer = ''

  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true }).replaceAll('\r\n', '\n')
    let boundary = buffer.indexOf('\n\n')
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      boundary = buffer.indexOf('\n\n')
      for (const line of frame.split('\n')) {
        const trimmed = line.trimEnd()
        if (!trimmed.startsWith('data:')) continue
        const raw = trimmed.slice(5).trim()
        if (raw === '' || raw === '[DONE]') continue
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>
        } catch {
          continue
        }
        const error = parsed['error']
        if (error !== undefined && error !== null) {
          const message = typeof (error as Record<string, unknown>)['message'] === 'string'
            ? String((error as Record<string, unknown>)['message'])
            : JSON.stringify(error)
          throw new Error(`SCNet 流内错误：${message}`)
        }
        const usageRaw = parsed['usage']
        if (usageRaw !== null && typeof usageRaw === 'object') {
          const record = usageRaw as Record<string, unknown>
          const prompt = Number(record['prompt_tokens'])
          const completion = Number(record['completion_tokens'])
          if (Number.isFinite(prompt)) usage.input = prompt
          if (Number.isFinite(completion)) usage.output = completion
        }
        const choices = parsed['choices']
        if (!Array.isArray(choices) || choices.length === 0) continue
        const choice = choices[0] as Record<string, unknown>
        const finish = choice['finish_reason']
        if (typeof finish === 'string' && finish !== '') finishReason = finish
        const delta = choice['delta']
        if (delta === null || typeof delta !== 'object') continue
        const record = delta as Record<string, unknown>
        const reasoningPiece = record['reasoning_content'] ?? record['reasoning']
        if (typeof reasoningPiece === 'string' && reasoningPiece !== '') {
          reasoning += reasoningPiece
          input.onDelta?.({ type: 'reasoning', text: reasoningPiece })
        }
        const piece = record['content']
        if (typeof piece === 'string' && piece !== '') {
          text += piece
          input.onDelta?.({ type: 'text', text: piece })
        }
      }
    }
  }

  const result: ScnetResult = { text, reasoning, ...(finishReason === undefined ? {} : { finishReason }) }
  if (usage.input > 0 || usage.output > 0) result.usage = usage
  return result
}
