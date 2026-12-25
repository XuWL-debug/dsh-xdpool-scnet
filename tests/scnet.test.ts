import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SCNET_PROVIDER_ID,
  SCNET_GATEWAY_BASE,
  isUsableScnetKey,
  normalizeScnetModel,
  scnetDisplayName,
  scnetWireEffort,
} from '../src/scnet-protocol.ts'
import {
  normalizeScnetCatalogDocument,
  scanScnetCredentialFiles,
  discoverScnetCredential,
  maskScnetKey,
} from '../src/scnet-store.ts'
import { POOL_SCNET_SESSION_PATH } from '../src/status-paths.ts'

describe('scnet model normalization', () => {
  it('reads the local-cache shape (thinkingMode, input, windows, priceLabel)', () => {
    const model = normalizeScnetModel({
      id: 'deepseek-v3',
      name: 'DeepSeek V3',
      contextWindow: 65536,
      maxTokens: 8192,
      input: ['text', 'image'],
      thinkingMode: 'levels',
      priceLabel: 'free',
    })
    expect(model).toEqual({
      id: 'deepseek-v3',
      name: 'DeepSeek V3 · 免费',
      contextWindow: 65536,
      maxTokens: 8192,
      supportsImage: true,
      thinking: 'levels',
      priceLabel: 'free',
    })
  })

  it('defaults missing limits and treats a non-levels thinking mode as no vocabulary', () => {
    const model = normalizeScnetModel({ id: 'plain', input: ['text'] })
    expect(model).toBeDefined()
    expect(model?.contextWindow).toBe(128_000)
    expect(model?.maxTokens).toBeLessThanOrEqual(128_000)
    expect(model?.supportsImage).toBe(false)
    expect(model?.thinking).toBeUndefined()
  })

  it('drops entries without an id', () => {
    expect(normalizeScnetModel({})).toBeUndefined()
    expect(normalizeScnetModel(null)).toBeUndefined()
  })

  it('marks free models in the display name only when free', () => {
    expect(scnetDisplayName({ id: 'x', name: 'X', priceLabel: 'free' })).toBe('X · 免费')
    expect(scnetDisplayName({ id: 'x', name: 'X' })).toBe('X')
  })
})

describe('scnet thinking effort', () => {
  it('sends a tier only for thinking-capable models', () => {
    expect(scnetWireEffort('high', true)).toEqual({ reasoning_effort: 'high' })
    expect(scnetWireEffort('high', false)).toEqual({})
  })

  it('turns thinking off explicitly for off / missing on capable models', () => {
    expect(scnetWireEffort('off', true)).toEqual({ thinking: { type: 'disabled' } })
    expect(scnetWireEffort(undefined, true)).toEqual({ thinking: { type: 'disabled' } })
  })

  it('ignores tiers outside the vocabulary', () => {
    expect(scnetWireEffort('bogus', true)).toEqual({})
  })
})

describe('scnet catalog document', () => {
  it('normalizes providers.scnet.models and honours visibleModelIds', () => {
    const models = normalizeScnetCatalogDocument({
      providers: {
        scnet: {
          models: [
            { id: 'a', name: 'A', thinkingMode: 'levels' },
            { id: 'b', name: 'B' },
            { id: 'c', name: 'C' },
          ],
          visibleModelIds: ['a', 'c'],
        },
      },
    })
    expect(models.map(model => model.id)).toEqual(['a', 'c'])
    expect(models[0]?.thinking).toBe('levels')
  })

  it('returns [] for a missing or malformed document', () => {
    expect(normalizeScnetCatalogDocument(undefined)).toEqual([])
    expect(normalizeScnetCatalogDocument({ providers: {} })).toEqual([])
  })
})

describe('scnet credentials (read-only)', () => {
  it('finds an sk- key in a credential document', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scnet-store-'))
    try {
      writeFileSync(join(dir, 'abc.json'), JSON.stringify({ type: 'api_key', key: 'sk-test-123456789' }))
      const found = await scanScnetCredentialFiles(dir)
      expect(found).toHaveLength(1)
      expect(found[0]?.key).toBe('sk-test-123456789')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prefers manual → env → files in that order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scnet-store-'))
    try {
      writeFileSync(join(dir, 'abc.json'), JSON.stringify({ type: 'api_key', key: 'sk-file-123456789' }))
      const manual = await discoverScnetCredential({ apiKey: 'sk-manual-123456', env: { SCNET_API_KEY: 'sk-env-123456' }, dir })
      expect(manual?.key).toBe('sk-manual-123456')
      const env = await discoverScnetCredential({ env: { SCNET_API_KEY: 'sk-env-123456' }, dir })
      expect(env?.key).toBe('sk-env-123456')
      const file = await discoverScnetCredential({ env: {}, dir })
      expect(file?.key).toBe('sk-file-123456789')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns [] for a missing directory', async () => {
    expect(await scanScnetCredentialFiles(join(tmpdir(), 'scnet-store-does-not-exist-xyz'))).toEqual([])
  })
})

describe('scnet wire constants', () => {
  it('targets the OpenAI-compatible scnet gateway', () => {
    expect(SCNET_PROVIDER_ID).toBe('scnet')
    expect(SCNET_GATEWAY_BASE).toBe('https://api.scnet.cn/api/llm/v1')
  })

  it('accepts only sk- keys', () => {
    expect(isUsableScnetKey('sk-test-123456789')).toBe(true)
    expect(isUsableScnetKey('not-a-key')).toBe(false)
    expect(isUsableScnetKey('')).toBe(false)
  })

  it('masks keys the same way dsh-connect-scnet-plus does', () => {
    expect(maskScnetKey('sk-abcdef1234567890abcdef')).toBe('sk-abc…cdef')
    expect(maskScnetKey('short')).toBe('(hidden)')
  })

  it('registers the channel in the login roster with a session route', async () => {
    const { REGISTERED_CHANNELS } = await import('../src/channel-roster.ts')
    const scnet = REGISTERED_CHANNELS.find(channel => channel.id === 'scnet')
    expect(scnet).toBeDefined()
    expect(scnet?.login).toBe('apikey')
    expect(scnet?.note ?? '').toMatch(/[一-鿿]/u)
    expect(POOL_SCNET_SESSION_PATH).toBe('/dsh-xdpool/scnet/session')
  })
})
