/**
 * Where SCNet credentials and the model cache live — read-only discovery.
 *
 * The scnet client（计算服务）keeps its LLM key in `~/.sclaw/agent/scnet-credentials/*.json`
 * (documents containing `{ type: 'api_key', key: 'sk-…' }` entries) and the model catalogue
 * in `~/.sclaw/agent/models.json`（`providers.scnet.models` + 可选 `visibleModelIds`）.
 * 本模块只读这些文件，从不写回——与 dsh-connect-scnet-plus 的只读约定一致。
 *
 * @module dsh-xdpool/scnet-store
 */
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isUsableScnetKey, normalizeScnetModel, type ScnetModel } from './scnet-protocol.ts'

/** The directory the scnet client stores its API-key documents in. */
export const SCNET_CREDENTIALS_DIR = join(homedir(), '.sclaw', 'agent', 'scnet-credentials')

/** The scnet client's model cache. */
export const SCNET_MODELS_FILE = join(homedir(), '.sclaw', 'agent', 'models.json')

/** One usable key found in a credential document. */
export interface ScnetCredential {
  /** File the key came from (`(env)` / `(config)` for non-file sources). */
  file: string
  key: string
}

/** Walk one credential document collecting `type === 'api_key'` entries. */
function collectKeys(node: unknown, out: ScnetCredential[], file: string): void {
  if (Array.isArray(node)) {
    for (const entry of node) collectKeys(entry, out, file)
    return
  }
  if (node === null || typeof node !== 'object') return
  const record = node as Record<string, unknown>
  if (record['type'] === 'api_key' && isUsableScnetKey(record['key'])) {
    out.push({ file, key: record['key'].trim() })
    return
  }
  for (const value of Object.values(record)) {
    if (value !== null && typeof value === 'object') collectKeys(value, out, file)
  }
}

/** Scan the credentials directory. Returns `[]` when it does not exist. */
export async function scanScnetCredentialFiles(dir: string = SCNET_CREDENTIALS_DIR): Promise<ScnetCredential[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const found: ScnetCredential[] = []
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.json')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(join(dir, name), 'utf8'))
    } catch {
      continue
    }
    collectKeys(parsed, found, name)
  }
  return found
}

/** Resolve the first usable credential: manual → env `SCNET_API_KEY` → credential files. */
export async function discoverScnetCredential(options: {
  apiKey?: string
  env?: Record<string, string | undefined>
  dir?: string
} = {}): Promise<ScnetCredential | undefined> {
  const manual = typeof options.apiKey === 'string' ? options.apiKey.trim() : ''
  if (manual !== '') return { file: '(config)', key: manual }
  const env = options.env ?? process.env
  const fromEnv = typeof env['SCNET_API_KEY'] === 'string' ? env['SCNET_API_KEY'].trim() : ''
  if (fromEnv !== '') return { file: '(env:SCNET_API_KEY)', key: fromEnv }
  const accounts = await scanScnetCredentialFiles(options.dir)
  return accounts[0]
}

/** Never render a full key: first 6 chars + … + last 4 (same rule as dsh-connect-scnet-plus). */
export function maskScnetKey(key: string): string {
  if (key.length < 12) return '(hidden)'
  return `${key.slice(0, 6)}…${key.slice(-4)}`
}

/** Normalize the `providers.scnet.models` rows, honouring `visibleModelIds` when present. */
export function normalizeScnetCatalogDocument(document: unknown): ScnetModel[] {
  if (document === null || typeof document !== 'object') return []
  const providers = (document as Record<string, unknown>)['providers']
  if (providers === null || typeof providers !== 'object') return []
  const scnet = (providers as Record<string, unknown>)['scnet']
  if (scnet === null || typeof scnet !== 'object') return []
  const provider = scnet as Record<string, unknown>
  const models = Array.isArray(provider['models']) ? provider['models'] : []
  const visible = Array.isArray(provider['visibleModelIds']) ? new Set(provider['visibleModelIds'].map(String)) : undefined
  const out: ScnetModel[] = []
  const seen = new Set<string>()
  for (const entry of models) {
    const model = normalizeScnetModel(entry)
    if (model === undefined || seen.has(model.id)) continue
    if (visible !== undefined && visible.size > 0 && !visible.has(model.id)) continue
    seen.add(model.id)
    out.push(model)
  }
  return out
}

/** Read the scnet client's local model cache. Missing/invalid file → `[]`. */
export async function readLocalScnetCatalog(path: string = SCNET_MODELS_FILE): Promise<ScnetModel[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    return normalizeScnetCatalogDocument(parsed)
  } catch {
    return []
  }
}
