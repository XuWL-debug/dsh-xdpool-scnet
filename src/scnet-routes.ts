/**
 * SCNet routes: read-only session document.
 *
 * SCNet 不是一个「登录」渠道：凭据永远来自本机 scnet 客户端（~/.sclaw），本插件从不
 * 写入、从不代理登录。所以这里只有一个 GET 路由，回答卡片要的三件事：
 * 有没有凭据、来自哪个文件（脱敏）、本地模型缓存里有几个模型。
 * DELETE 显式拒绝——scnet 渠道没有「退出登录」可言。
 *
 * @module dsh-xdpool/scnet-routes
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { POOL_SCNET_SESSION_PATH } from './status-paths.ts'
import { originTrusted, type TrustedHosts } from './origin-trust.ts'
import { discoverScnetCredential, readLocalScnetCatalog, maskScnetKey } from './scnet-store.ts'

/** The routes' dependencies. */
export interface ScnetRouteOptions {
  trustedHosts?: () => TrustedHosts
}

/** Write JSON. */
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/** The safe message of an unknown error. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** One discovered credential as the card may see it: key masked, never the raw value. */
function strip(credential: { file: string; key: string } | undefined): Record<string, unknown> | undefined {
  if (credential === undefined) return undefined
  return { file: credential.file, keyMasked: maskScnetKey(credential.key) }
}

/** Mount the SCNet session route. */
export function registerScnetRoutes(ctx: Context, deps: ScnetRouteOptions): void {
  ctx.effect(() => {
    const disposeSession = ctx.webServer.register({
      kind: 'exact',
      path: POOL_SCNET_SESSION_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!originTrusted(req, deps.trustedHosts?.() ?? [])) {
          return json(res, 403, { error: 'origin-not-trusted' })
        }
        try {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          const credential = await discoverScnetCredential()
          const models = credential === undefined ? [] : await readLocalScnetCatalog()
          return json(res, 200, {
            ok: true,
            signedIn: credential !== undefined,
            ...(credential === undefined ? {} : { account: strip(credential) }),
            modelCount: models.length,
            models: models.map(model => ({ id: model.id, name: model.name })),
          })
        } catch (error: unknown) {
          return json(res, 500, { error: messageOf(error) })
        }
      },
    })
    return () => { disposeSession() }
  })
}
