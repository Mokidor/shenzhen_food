/**
 * Shared Cloudflare Workers & Pages Functions runtime adapter (23-table v2 schema).
 *
 * Uses zero node:* imports so it runs natively on Cloudflare's V8 isolate runtime
 * without requiring nodejs_compat.
 */
import { createD1Adapter } from './db-adapter.mjs'
import { createAsyncRepository } from './repository-core.mjs'
import { createAsyncCommunityStore } from './community-core.mjs'
import { createBaiduMapResolver } from './baidu-map.mjs'
import { createWechatClient } from './wechat.mjs'
import { createR2Backup } from './r2-backup.mjs'
import {
  CSP,
  SECURITY_HEADERS,
  createFetchHandler,
  hasFileExtension,
  isBlockedStaticPath,
} from './app.mjs'

// Plain-data isolate-level cache (never stores in-flight Promises / I/O handles across requests).
const WORKER_MAP_MEMORY_CACHE = new Map()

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
  const repository = createAsyncRepository(adapter)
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

  const app = createFetchHandler({
    repository,
    community,
    mapResolver,
    wechatClient,
    publicOrigin: overrides.publicOrigin ?? env?.SZMS_PUBLIC_ORIGIN ?? '',
    r2,
    backupAdapter: adapter,
    backupKeepDays,
  })

  return { app, adapter, r2, backupKeepDays }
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
 * Archives D1 logical JSON backup into private R2 (`0 3 * * *`).
 */
export async function handleCloudflareScheduled(controller, env, ctx = null, overrides = {}) {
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
