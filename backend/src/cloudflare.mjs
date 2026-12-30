/**
 * Shared Cloudflare Workers & Pages Functions runtime adapter.
 *
 * Uses zero node:* imports so it runs natively on Cloudflare's V8 isolate runtime
 * without requiring nodejs_compat.
 */
import { DEFAULT_DOC_ID } from '../../database/lib/sheet-fetch-web.mjs'
import { createCatalogStore, invalidateCatalogStore, matchesIfNoneMatch } from './catalog-cache.mjs'
import { randomBase64Url } from './crypto.mjs'
import { createD1Adapter } from './db-adapter.mjs'
import { createAsyncRepository } from './repository-core.mjs'
import { createAsyncCommunityStore } from './community-core.mjs'
import { createBaiduMapResolver } from './baidu-map.mjs'
import { createWechatClient } from './wechat.mjs'
import { createRateLimiter } from './rate-limit.mjs'
import { createR2Backup } from './r2-backup.mjs'
import { syncSheetToDatabase } from './sheet-sync.mjs'
import {
  CSP,
  DEFAULT_CF_PUBLIC_CACHE_CONTROL,
  DEFAULT_GUEST_MINT_LIMIT,
  DEFAULT_GUEST_MINT_WINDOW_MS,
  DEFAULT_GUEST_WRITE_LIMIT,
  DEFAULT_GUEST_WRITE_WINDOW_MS,
  SECURITY_HEADERS,
  createFetchHandler,
  hasFileExtension,
  hasViewerCookieHeader,
  isBlockedStaticPath,
} from './app.mjs'

const PUBLIC_CACHEABLE_API_PATHS = new Set([
  '/api/bootstrap',
  '/api/meta',
  '/api/stats',
  '/api/tips',
  '/api/warnings',
  '/api/items',
  '/api/suggest',
  '/api/shop-options',
])

function isPublicCacheableApiPath(pathname) {
  if (PUBLIC_CACHEABLE_API_PATHS.has(pathname)) return true
  if (pathname.startsWith('/api/items/')) {
    const rest = pathname.slice('/api/items/'.length)
    return rest.length > 0 && !rest.includes('/')
  }
  return false
}

// Plain-data isolate-level caches (never store in-flight Promises / I/O handles across requests).
const WORKER_MAP_MEMORY_CACHE = new Map()
const WORKER_RATE_LIMITER = createRateLimiter()
const WORKER_CATALOG_STORES = new WeakMap()
const WORKER_EDGE_CACHE_KEYS = new WeakMap()
// Lazily initialized inside request handler (never at module top-level, complying with Workers V8 startup rules).
let workerEphemeralGuestSecret = null
let workerWarnedMissingGuestSecret = false
const BACKUP_CRON = '0 3 * * *'
const AUTO_SYNC_CRON = '0 */6 * * *'

function getIsolateCatalogStore(key) {
  if (!key || (typeof key !== 'object' && typeof key !== 'function')) {
    return createCatalogStore()
  }
  let store = WORKER_CATALOG_STORES.get(key)
  if (!store) {
    store = createCatalogStore()
    WORKER_CATALOG_STORES.set(key, store)
  }
  return store
}

function getEdgeCacheKeySet(cache) {
  if (!cache || (typeof cache !== 'object' && typeof cache !== 'function')) return new Set()
  let set = WORKER_EDGE_CACHE_KEYS.get(cache)
  if (!set) {
    set = new Set()
    WORKER_EDGE_CACHE_KEYS.set(cache, set)
  }
  return set
}

function resolveDefaultEdgeCache(overrides) {
  if (overrides?.edgeCache !== undefined) return overrides.edgeCache
  try {
    return globalThis.caches?.default ?? null
  } catch {
    return null
  }
}

function resolveWorkerGuestSecret(env, overrides) {
  const explicit = overrides.guestSecret ?? env?.SZMS_GUEST_SECRET ?? ''
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
  if (!workerEphemeralGuestSecret) {
    workerEphemeralGuestSecret = randomBase64Url(32)
    if (!workerWarnedMissingGuestSecret) {
      workerWarnedMissingGuestSecret = true
      console.warn('[szms] WARNING: SZMS_GUEST_SECRET is not configured; using an ephemeral per-isolate random secret. Run `wrangler secret put SZMS_GUEST_SECRET` in production.')
    }
  }
  return workerEphemeralGuestSecret
}

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number.parseInt(String(value), 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers)
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(key)) headers.set(key, value)
  }
  const contentType = headers.get('content-type') ?? ''
  if (contentType.toLowerCase().startsWith('text/html') && !headers.has('Content-Security-Policy')) {
    headers.set('Content-Security-Policy', CSP)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function buildAppFromEnv(env, overrides = {}) {
  const adapter = overrides.adapter ?? createD1Adapter(env?.DB)
  const catalogStore = overrides.catalogStore ?? getIsolateCatalogStore(env?.DB ?? overrides.adapter)
  const edgeCache = resolveDefaultEdgeCache(overrides)
  const edgeCacheKeys = getEdgeCacheKeySet(edgeCache)
  const repository = createAsyncRepository(adapter, { catalogStore })
  const community = createAsyncCommunityStore(adapter)
  const r2 = env?.R2 ?? null
  const backupKeepDays = parsePositiveInt(env?.SZMS_BACKUP_KEEP_DAYS, 30)
  const mapCacheTtlSeconds = parsePositiveInt(env?.SZMS_MAP_CACHE_TTL_SECONDS, 30 * 24 * 60 * 60)

  const mapResolver = overrides.mapResolver ?? createBaiduMapResolver({
    fetchImpl: overrides.fetchImpl ?? globalThis.fetch,
    cache: overrides.mapCache ?? WORKER_MAP_MEMORY_CACHE,
    r2,
    ttlSeconds: mapCacheTtlSeconds,
  })

  const wechatClient = overrides.wechatClient ?? createWechatClient({
    serviceAccount: {
      appId: env?.SZMS_WECHAT_SERVICE_APP_ID,
      appSecret: env?.SZMS_WECHAT_SERVICE_APP_SECRET,
    },
    websiteApp: {
      appId: env?.SZMS_WECHAT_WEBSITE_APP_ID,
      appSecret: env?.SZMS_WECHAT_WEBSITE_APP_SECRET,
    },
    fetchImpl: overrides.wechatFetchImpl ?? overrides.fetchImpl ?? globalThis.fetch,
  })

  const syncConfig = {
    docId: env?.SZMS_SYNC_DOC_ID || DEFAULT_DOC_ID,
    cookie: env?.TENCENT_DOCS_COOKIE || '',
    autoSyncEnabled: String(env?.SZMS_AUTO_SYNC ?? '0') === '1',
    intervalHours: String(env?.SZMS_AUTO_SYNC ?? '0') === '1' ? 6 : null,
    fetchImpl: overrides.syncFetchImpl ?? overrides.fetchImpl ?? globalThis.fetch,
    lockKey: overrides.syncLockKey ?? 'cloudflare-d1',
    ...(overrides.syncMaxStatements !== undefined ? { maxStatements: overrides.syncMaxStatements } : {}),
  }

  const guestRateLimits = overrides.guestRateLimits ?? {
    mintLimit: parsePositiveInt(env?.SZMS_GUEST_MINT_LIMIT, DEFAULT_GUEST_MINT_LIMIT),
    mintWindowMs: parsePositiveInt(env?.SZMS_GUEST_MINT_WINDOW_MS, DEFAULT_GUEST_MINT_WINDOW_MS),
    writeLimit: parsePositiveInt(env?.SZMS_GUEST_WRITE_LIMIT, DEFAULT_GUEST_WRITE_LIMIT),
    writeWindowMs: parsePositiveInt(env?.SZMS_GUEST_WRITE_WINDOW_MS, DEFAULT_GUEST_WRITE_WINDOW_MS),
  }

  const app = createFetchHandler({
    repository,
    community,
    mapResolver,
    wechatClient,
    publicOrigin: overrides.publicOrigin ?? env?.SZMS_PUBLIC_ORIGIN ?? '',
    r2,
    backupAdapter: adapter,
    backupKeepDays,
    syncAdapter: adapter,
    syncConfig,
    guestSecret: resolveWorkerGuestSecret(env, overrides),
    rateLimiter: overrides.rateLimiter ?? WORKER_RATE_LIMITER,
    guestRateLimits,
    trustCfHeaders: true,
    trustForwardedFor: true,
    turnstileSecretKey: overrides.turnstileSecretKey ?? env?.SZMS_TURNSTILE_SECRET_KEY ?? '',
    turnstileFetchImpl: overrides.turnstileFetchImpl ?? overrides.fetchImpl ?? globalThis.fetch,
    edgeCache,
    edgeCacheKeys,
    publicCacheControl: overrides.publicCacheControl ?? DEFAULT_CF_PUBLIC_CACHE_CONTROL,
  })

  return { app, adapter, r2, backupKeepDays, syncConfig }
}

/**
 * Unified request entry point for both Cloudflare Workers (`fetch`) and
 * Cloudflare Pages Functions (`onRequest`).
 */
export async function handleCloudflareRequest(request, env, ctx = null, overrides = {}) {
  let url
  try {
    url = new URL(request.url)
  } catch {
    return new Response(request.method === 'HEAD' ? null : 'Bad request', {
      status: 400,
      headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    })
  }

  const pathname = url.pathname
  const isApi = pathname === '/api' || pathname.startsWith('/api/')
  const isMap = /^\/go\/map\/[^/]+$/.test(pathname)

  if (isApi || isMap) {
    if (!env?.DB && !overrides.adapter) {
      return new Response(
        request.method === 'HEAD'
          ? null
          : JSON.stringify({ error: { code: 'db_not_configured', message: '未配置 Cloudflare D1 绑定 (DB)' } }),
        {
          status: 500,
          headers: {
            ...SECURITY_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        },
      )
    }

    const method = (request.method ?? 'GET').toUpperCase()
    if (
      isApi
      && (method === 'GET' || method === 'HEAD')
      && isPublicCacheableApiPath(pathname)
      && !hasViewerCookieHeader(request.headers.get('cookie'))
    ) {
      const edgeCache = resolveDefaultEdgeCache(overrides)
      if (edgeCache && typeof edgeCache.match === 'function') {
        try {
          const cached = await edgeCache.match(new Request(url.href, { method: 'GET' }))
          if (cached) {
            const cachedEtag = cached.headers.get('etag')
            if (matchesIfNoneMatch(request.headers.get('if-none-match'), cachedEtag)) {
              if (cached.body) {
                try { await cached.body.cancel() } catch { /* ignore */ }
              }
              return new Response(null, { status: 304, headers: new Headers(cached.headers) })
            }
            if (method === 'HEAD') {
              if (cached.body) {
                try { await cached.body.cancel() } catch { /* ignore */ }
              }
              return new Response(null, { status: cached.status, headers: new Headers(cached.headers) })
            }
            return cached
          }
        } catch {
          // Fall through to origin handler on cache error.
        }
      }
    }

    const { app } = buildAppFromEnv(env, overrides)
    return app.fetch(request, ctx)
  }

  const headOnly = (request.method ?? 'GET').toUpperCase() === 'HEAD'
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(
      JSON.stringify({ error: { code: 'method_not_allowed', message: '只支持 GET / HEAD' } }),
      {
        status: 405,
        headers: {
          ...SECURITY_HEADERS,
          Allow: 'GET, HEAD',
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      },
    )
  }

  let decodedPath
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    return new Response(headOnly ? null : 'Bad request', {
      status: 400,
      headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    })
  }

  if (decodedPath.includes('\0') || isBlockedStaticPath(decodedPath)) {
    return new Response(headOnly ? null : 'Not found', {
      status: 404,
      headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    })
  }

  if (env?.ASSETS && typeof env.ASSETS.fetch === 'function') {
    const assetResponse = await env.ASSETS.fetch(request)
    if (hasFileExtension(decodedPath)) {
      const contentType = (assetResponse.headers.get('content-type') ?? '').toLowerCase()
      const isHtml = contentType.startsWith('text/html')
      const requestedHtml = /\.html?$/i.test(decodedPath)
      if (assetResponse.status === 404 || (isHtml && !requestedHtml)) {
        return new Response(headOnly ? null : 'Not found', {
          status: 404,
          headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
        })
      }
      return withSecurityHeaders(assetResponse)
    }

    if (assetResponse.status !== 404) {
      return withSecurityHeaders(assetResponse)
    }

    // Extensionless SPA route fallback (not_found_handling = "none").
    // Try `/` first because Workers Static Assets' default html_handling
    // ("auto-trailing-slash") serves index.html at `/` and 307-redirects `/index.html` to `/`.
    for (const fallbackPath of ['/', '/index.html']) {
      const shellResponse = await env.ASSETS.fetch(
        new Request(new URL(fallbackPath, request.url), { method: headOnly ? 'HEAD' : 'GET' }),
      )
      if (shellResponse.status === 200) {
        return withSecurityHeaders(shellResponse)
      }
    }
  }

  return new Response(headOnly ? null : 'Not found', {
    status: 404,
    headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
  })
}

/**
 * Cloudflare Workers Cron Trigger handler (`scheduled`):
 * - `"0 3 * * *"` (or default): archive D1 logical JSON backup into private R2.
 * - `"0 *\/6 * * *"`: check Tencent Docs for updates and apply incremental diff
 *   when `env.SZMS_AUTO_SYNC === "1"` (recommended on Workers Paid plans; Free
 *   plans should use a GitHub Actions sync workflow due to 10ms CPU limit; add the
 *   workflow when enabling Cloudflare.
 */
export async function handleCloudflareScheduled(controller, env, ctx = null, overrides = {}) {
  const cron = String(controller?.cron ?? '')

  if (cron === AUTO_SYNC_CRON) {
    if (String(env?.SZMS_AUTO_SYNC ?? '0') !== '1') {
      return { task: 'sync', skipped: true, reason: 'auto_sync_disabled' }
    }
    if (!env?.DB && !overrides.adapter) {
      console.error('[szms] scheduled auto-sync skipped: missing DB binding')
      return null
    }
    const adapter = overrides.adapter ?? createD1Adapter(env.DB)
    const run = async () => {
      const result = await syncSheetToDatabase(adapter, {
        docId: env?.SZMS_SYNC_DOC_ID || DEFAULT_DOC_ID,
        cookie: env?.TENCENT_DOCS_COOKIE || '',
        fetchImpl: overrides.syncFetchImpl ?? overrides.fetchImpl ?? globalThis.fetch,
        r2: env?.R2 ?? null,
        lockKey: overrides.syncLockKey ?? 'cloudflare-d1',
        ...(overrides.syncMaxStatements !== undefined ? { maxStatements: overrides.syncMaxStatements } : {}),
      })
      if (result?.changed) {
        const key = env?.DB ?? overrides.adapter
        if (key && WORKER_CATALOG_STORES.has(key)) {
          invalidateCatalogStore(WORKER_CATALOG_STORES.get(key))
        }
        const edgeCache = resolveDefaultEdgeCache(overrides)
        if (edgeCache && typeof edgeCache.delete === 'function') {
          const tracked = getEdgeCacheKeySet(edgeCache)
          const urls = [...tracked]
          tracked.clear()
          await Promise.allSettled(
            urls.map((targetUrl) => Promise.resolve(edgeCache.delete(new Request(targetUrl, { method: 'GET' }))).catch(() => false)),
          )
        }
      }
      console.log(
        `[szms] scheduled sync (${result.docId}): status=${result.status}, `
        + `shops=+${result.summary.shops.inserted}/~${result.summary.shops.updated}/-${result.summary.shops.hidden}, `
        + `statements=${result.summary.statementCount}`,
      )
      return { task: 'sync', ...result }
    }
    if (typeof ctx?.waitUntil === 'function') {
      const promise = run()
      ctx.waitUntil(promise)
      return promise
    }
    return run()
  }

  if (cron && cron !== BACKUP_CRON) {
    console.log(`[szms] unrecognized cron "${cron}", defaulting to R2 backup`)
  }

  if (!env?.DB && !overrides.adapter) {
    console.error('[szms] scheduled backup skipped: missing DB binding')
    return null
  }
  if (!env?.R2) {
    console.error('[szms] scheduled backup skipped: missing R2 binding')
    return null
  }

  const adapter = overrides.adapter ?? createD1Adapter(env.DB)
  const keepDays = parsePositiveInt(env?.SZMS_BACKUP_KEEP_DAYS, 30)
  const run = async () => {
    const result = await createR2Backup(adapter, env.R2, { keepDays, source: 'd1' })
    console.log(`[szms] scheduled R2 backup: ${result.key} (${result.bytes} bytes, pruned ${result.removed.length})`)
    return result
  }

  if (typeof ctx?.waitUntil === 'function') {
    const promise = run()
    ctx.waitUntil(promise)
    return promise
  }
  return run()
}
