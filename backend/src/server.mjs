/**
 * Node HTTP server: serves the unified Fetch API app (`/api/*`, `/go/map/:id`)
 * plus static frontend files (with ETag / Last-Modified / 304), startup schema
 * validation, scheduled local SQLite backups, and optional scheduled Tencent Docs
 * incremental auto-sync.
 * No framework or third-party runtime dependency is required.
 */
import { createServer as createHttpServer } from 'node:http'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { DEFAULT_DOC_ID } from '../../database/lib/sheet-fetch-web.mjs'
import { createNodeSqliteAdapter } from './node-sqlite-adapter.mjs'
import { createAsyncRepository } from './repository-core.mjs'
import { createAsyncCommunityStore } from './community-core.mjs'
import { createBaiduMapResolver } from './baidu-map.mjs'
import { createWechatClient } from './wechat.mjs'
import { createRateLimiter } from './rate-limit.mjs'
import { syncSheetToDatabase } from './sheet-sync.mjs'
import {
  CSP,
  DEFAULT_GUEST_MINT_LIMIT,
  DEFAULT_GUEST_MINT_WINDOW_MS,
  DEFAULT_GUEST_WRITE_LIMIT,
  DEFAULT_GUEST_WRITE_WINDOW_MS,
  SECURITY_HEADERS,
  createFetchHandler,
  isBlockedStaticPath,
} from './app.mjs'
import { backupDatabase } from '../../database/scripts/backup-db.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '../..')
const DEFAULT_DB_PATH = resolve(PROJECT_ROOT, 'database/data/szms.sqlite')
const DEFAULT_FRONTEND_DIR = resolve(PROJECT_ROOT, 'frontend')

const REQUIRED_TABLES = [
  'app_meta',
  'categories',
  'districts',
  'source_tabs',
  'users',
  'invite_codes',
  'auth_identities',
  'oauth_states',
  'sessions',
  'submissions',
  'shops',
  'recommendations',
  'reports',
  'recommendation_votes',
  'legacy_shop_votes',
  'guest_recommendation_votes',
  'shop_checkins',
  'shop_reviews',
  'source_commenter_accounts',
  'source_reviews',
  'moderation_log',
  'tips',
  'actions',
  'likes_entries',
  'about_notes',
]

const REQUIRED_SHOP_STATS_COLUMNS = [
  'site_like_count',
  'site_dislike_count',
  'site_checkin_count',
  'legacy_like_count',
  'legacy_dislike_count',
]

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

function isInside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep))
}

function decodePath(pathname) {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return null
  }
}

function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number.parseInt(String(value), 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

function parseNodeRequestUrl(req) {
  const raw = req.url ?? '/'
  if (raw.startsWith('//') || raw.includes('\0')) return null
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase()
  const proto = forwardedProto === 'https' || Boolean(req.socket?.encrypted) ? 'https' : 'http'
  const rawHost = String(req.headers.host ?? 'localhost').trim()
  if (!rawHost || /[\s/@\\]/.test(rawHost)) return null
  try {
    if (raw.startsWith('/')) {
      return new URL(`${proto}://${rawHost}${raw}`)
    }
    return new URL(raw)
  } catch {
    return null
  }
}

function normalizeIp(raw) {
  const ip = String(raw ?? '').trim().toLowerCase()
  if (!ip) return ''
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

function isTrustedProxyIp(ip) {
  if (!ip) return false
  if (ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.')) return true
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true
  return false
}

function resolveNodeClientIp(req, { trustCfHeaders = false } = {}) {
  const remoteIp = normalizeIp(req.socket?.remoteAddress)
  if (isTrustedProxyIp(remoteIp)) {
    if (trustCfHeaders) {
      const cfIp = String(req.headers['cf-connecting-ip'] ?? '').trim()
      if (cfIp) return cfIp
    }
    const rawXff = req.headers['x-forwarded-for']
    const xffText = Array.isArray(rawXff) ? rawXff.join(',') : String(rawXff ?? '')
    const parts = xffText.split(',').map((part) => part.trim()).filter(Boolean)
    if (parts.length > 0) return parts[parts.length - 1]
  }
  return remoteIp || 'unknown'
}

function toWebRequest(req, url) {
  const method = (req.method ?? 'GET').toUpperCase()
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else {
      headers.set(key, value)
    }
  }
  const init = { method, headers }
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = Readable.toWeb(req)
    init.duplex = 'half'
  }
  return new Request(url.href, init)
}

async function writeWebResponse(res, response, headOnly = false) {
  const outHeaders = {}
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue
    outHeaders[key] = value
  }
  const setCookies = response.headers.getSetCookie?.() ?? []
  if (setCookies.length === 1) outHeaders['set-cookie'] = setCookies[0]
  else if (setCookies.length > 1) outHeaders['set-cookie'] = setCookies

  if (headOnly || response.status === 204 || response.status === 302 || response.status === 304) {
    if (response.body) {
      try { await response.body.cancel() } catch { /* ignore */ }
    }
    res.writeHead(response.status, outHeaders)
    res.end()
    return
  }

  const buffer = Buffer.from(await response.arrayBuffer())
  outHeaders['content-length'] = buffer.byteLength
  res.writeHead(response.status, outHeaders)
  res.end(buffer)
}

/**
 * Validate that the SQLite database matches the current v2 schema before serving
 * requests (prevents opaque runtime 500s on unmigrated VPS databases).
 */
export function verifyDatabaseSchema(db, dbPath) {
  const existingObjects = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((row) => row.name),
  )
  const missingTables = REQUIRED_TABLES.filter((name) => !existingObjects.has(name))
  const missingViews = existingObjects.has('shop_stats') ? [] : ['shop_stats']

  let missingStatsCols = []
  if (existingObjects.has('shop_stats')) {
    const cols = new Set(db.prepare('PRAGMA table_info(shop_stats)').all().map((row) => row.name))
    missingStatsCols = REQUIRED_SHOP_STATS_COLUMNS.filter((col) => !cols.has(col))
  }

  if (missingTables.length > 0 || missingViews.length > 0 || missingStatsCols.length > 0) {
    const details = []
    if (missingTables.length > 0) details.push(`缺少表：${missingTables.join(', ')}`)
    if (missingViews.length > 0) details.push(`缺少视图：${missingViews.join(', ')}`)
    if (missingStatsCols.length > 0) details.push(`shop_stats 视图缺少列：${missingStatsCols.join(', ')}`)
    const error = new Error(
      `运行库 Schema 版本不兼容（${dbPath}）：${details.join('；')}。`
      + '请先运行 `pnpm migrate:all`（或依次运行 `pnpm migrate:votes`、`pnpm migrate:reviews`、`pnpm migrate:wechat`、`pnpm migrate:source-reviews`）升级现有数据库后再启动服务；如果是全新空库请运行 `pnpm build:db`。',
    )
    error.code = 'schema_outdated'
    throw error
  }
}

/**
 * @param {{
 *   dbPath?: string,
 *   frontendDir?: string,
 *   backupDir?: string,
 *   backupIntervalMs?: number,
 *   backupKeepDays?: number,
 *   syncIntervalMs?: number,
 *   syncDocId?: string,
 *   syncCookie?: string,
 *   syncFetchImpl?: typeof fetch,
 *   syncBackupBeforeWrite?: boolean,
 *   mapResolver?: Function,
 *   wechatClient?: object,
 *   publicOrigin?: string,
 *   guestSecret?: string,
 *   rateLimiter?: ReturnType<typeof createRateLimiter>,
 *   guestRateLimits?: { mintLimit?: number, mintWindowMs?: number, writeLimit?: number, writeWindowMs?: number },
 *   turnstileSecretKey?: string,
 *   turnstileFetchImpl?: typeof fetch,
 *   r2?: object | null,
 * }} options
 * @returns {import('node:http').Server}
 */
export function createServer(options = {}) {
  const dbPath = resolve(options.dbPath ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB_PATH)
  const frontendDir = resolve(options.frontendDir ?? process.env.SZMS_FRONTEND_DIR ?? DEFAULT_FRONTEND_DIR)
  const backupDir = options.backupDir ?? process.env.SZMS_BACKUP_DIR
  const backupKeepDays = options.backupKeepDays !== undefined
    ? parseNonNegativeInt(options.backupKeepDays, 30)
    : parseNonNegativeInt(process.env.SZMS_BACKUP_KEEP_DAYS, 30)
  const backupIntervalHours = options.backupIntervalMs !== undefined
    ? null
    : Number.parseFloat(process.env.SZMS_BACKUP_INTERVAL_HOURS ?? '24')
  const backupIntervalMs = options.backupIntervalMs !== undefined
    ? options.backupIntervalMs
    : (Number.isFinite(backupIntervalHours) && backupIntervalHours > 0 ? backupIntervalHours * 60 * 60 * 1000 : 0)

  const syncIntervalHours = options.syncIntervalMs !== undefined
    ? (options.syncIntervalMs > 0 ? options.syncIntervalMs / (60 * 60 * 1000) : null)
    : Number.parseFloat(process.env.SZMS_SYNC_INTERVAL_HOURS ?? '0')
  const syncIntervalMs = options.syncIntervalMs !== undefined
    ? options.syncIntervalMs
    : (Number.isFinite(syncIntervalHours) && syncIntervalHours > 0 ? syncIntervalHours * 60 * 60 * 1000 : 0)
  const syncDocId = options.syncDocId ?? process.env.SZMS_SYNC_DOC_ID ?? DEFAULT_DOC_ID
  const syncCookie = options.syncCookie ?? process.env.TENCENT_DOCS_COOKIE ?? ''
  const syncFetchImpl = options.syncFetchImpl ?? globalThis.fetch
  const syncBackupBeforeWrite = options.syncBackupBeforeWrite ?? true

  if (!existsSync(dbPath)) {
    throw new Error(`数据库不存在：${dbPath}。请先在项目根目录运行 pnpm build:db。`)
  }

  const writeAdapter = createNodeSqliteAdapter(dbPath, { readOnly: false })
  const readAdapter = createNodeSqliteAdapter(dbPath, { readOnly: true })
  try {
    verifyDatabaseSchema(readAdapter.rawDb, dbPath)
  } catch (error) {
    try { readAdapter.close() } catch { /* ignore */ }
    try { writeAdapter.close() } catch { /* ignore */ }
    throw error
  }

  const community = createAsyncCommunityStore(writeAdapter)
  const repository = createAsyncRepository(readAdapter)
  const r2 = options.r2 ?? null
  const mapResolver = options.mapResolver ?? createBaiduMapResolver({ r2 })
  const wechatClient = options.wechatClient ?? createWechatClient({
    serviceAccount: {
      appId: process.env.SZMS_WECHAT_SERVICE_APP_ID,
      appSecret: process.env.SZMS_WECHAT_SERVICE_APP_SECRET,
    },
    websiteApp: {
      appId: process.env.SZMS_WECHAT_WEBSITE_APP_ID,
      appSecret: process.env.SZMS_WECHAT_WEBSITE_APP_SECRET,
    },
  })

  // Warm the small metadata/stats read caches on startup (same as upstream).
  Promise.all([repository.getMeta(), repository.getStats()]).catch(() => {})

  const syncLockKey = `node:${dbPath}`
  let closed = false
  const beforeSyncWrite = syncBackupBeforeWrite
    ? () => {
        if (closed) return
        const result = backupDatabase({ dbPath, backupDir, keepDays: backupKeepDays })
        console.log(`[szms] pre-sync backup: ${result.path}`)
      }
    : null

  const syncConfig = {
    docId: syncDocId,
    cookie: syncCookie,
    autoSyncEnabled: Number.isFinite(syncIntervalMs) && syncIntervalMs > 0,
    intervalHours: Number.isFinite(syncIntervalMs) && syncIntervalMs > 0 ? syncIntervalMs / (60 * 60 * 1000) : null,
    fetchImpl: syncFetchImpl,
    lockKey: syncLockKey,
    beforeWrite: beforeSyncWrite,
  }

  const guestRateLimits = options.guestRateLimits ?? {
    mintLimit: parseNonNegativeInt(process.env.SZMS_GUEST_MINT_LIMIT, DEFAULT_GUEST_MINT_LIMIT),
    mintWindowMs: parseNonNegativeInt(process.env.SZMS_GUEST_MINT_WINDOW_MS, DEFAULT_GUEST_MINT_WINDOW_MS),
    writeLimit: parseNonNegativeInt(process.env.SZMS_GUEST_WRITE_LIMIT, DEFAULT_GUEST_WRITE_LIMIT),
    writeWindowMs: parseNonNegativeInt(process.env.SZMS_GUEST_WRITE_WINDOW_MS, DEFAULT_GUEST_WRITE_WINDOW_MS),
  }

  const trustCfHeaders = options.trustCfHeaders ?? String(process.env.SZMS_TRUST_CF_HEADERS ?? '0') === '1'
  const requestClientIps = new WeakMap()

  const app = createFetchHandler({
    repository,
    community,
    mapResolver,
    wechatClient,
    publicOrigin: options.publicOrigin ?? process.env.SZMS_PUBLIC_ORIGIN ?? '',
    r2,
    backupAdapter: readAdapter,
    backupKeepDays,
    syncAdapter: writeAdapter,
    syncConfig,
    guestSecret: options.guestSecret ?? process.env.SZMS_GUEST_SECRET ?? '',
    rateLimiter: options.rateLimiter ?? createRateLimiter(),
    guestRateLimits,
    trustCfHeaders,
    resolveClientIp: (request) => requestClientIps.get(request) ?? 'unknown',
    turnstileSecretKey: options.turnstileSecretKey ?? process.env.SZMS_TURNSTILE_SECRET_KEY ?? '',
    turnstileFetchImpl: options.turnstileFetchImpl ?? globalThis.fetch,
  })

  function sendText(res, status, text, headOnly = false) {
    const payload = Buffer.from(text)
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': payload.length,
    })
    if (headOnly) res.end()
    else res.end(payload)
  }

  async function sendFile(req, res, filePath, headOnly = false) {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    const type = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
    const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`
    const lastModified = new Date(info.mtimeMs).toUTCString()
    const cacheHeaders = {
      ...SECURITY_HEADERS,
      'Cache-Control': 'no-cache',
      ETag: etag,
      'Last-Modified': lastModified,
    }
    if (type.startsWith('text/html')) cacheHeaders['Content-Security-Policy'] = CSP

    let notModified = false
    const ifNoneMatch = req.headers['if-none-match']
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim()) {
      const tags = ifNoneMatch.split(',').map((tag) => tag.trim())
      notModified = tags.includes('*') || tags.some((tag) => tag.replace(/^W\//, '') === etag.replace(/^W\//, ''))
    } else {
      const ifModifiedSince = req.headers['if-modified-since']
      const since = typeof ifModifiedSince === 'string' ? Date.parse(ifModifiedSince) : NaN
      notModified = Number.isFinite(since) && Math.trunc(info.mtimeMs / 1000) * 1000 <= since
    }
    if (notModified) {
      res.writeHead(304, cacheHeaders)
      res.end()
      return true
    }

    const payload = await readFile(filePath)
    const headers = {
      ...cacheHeaders,
      'Content-Type': type,
      'Content-Length': payload.length,
    }
    res.writeHead(200, headers)
    if (headOnly) res.end()
    else res.end(payload)
    return true
  }

  async function handleStatic(req, res, pathname, headOnly) {
    const decoded = decodePath(pathname)
    if (decoded === null || decoded.includes('\0')) {
      sendText(res, 400, 'Bad request', headOnly)
      return
    }
    if (isBlockedStaticPath(decoded)) {
      sendText(res, 404, 'Not found', headOnly)
      return
    }

    const relativePath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '')
    const candidate = resolve(frontendDir, relativePath)
    if (!isInside(frontendDir, candidate)) {
      sendText(res, 403, 'Forbidden', headOnly)
      return
    }

    try {
      const served = await sendFile(req, res, candidate, headOnly)
      if (served) return
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    }

    if (extname(decoded)) {
      sendText(res, 404, 'Not found', headOnly)
      return
    }
    try {
      const served = await sendFile(req, res, resolve(frontendDir, 'index.html'), headOnly)
      if (!served) sendText(res, 404, 'Not found', headOnly)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        sendText(res, 404, 'Not found', headOnly)
        return
      }
      throw error
    }
  }

  const server = createHttpServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const headOnly = method === 'HEAD'
    try {
      const url = parseNodeRequestUrl(req)
      if (!url) {
        sendText(res, 400, 'Bad request', headOnly)
        return
      }

      const webRequest = toWebRequest(req, url)
      requestClientIps.set(webRequest, resolveNodeClientIp(req, { trustCfHeaders }))
      const response = await app.fetch(webRequest)
      if (response) {
        await writeWebResponse(res, response, headOnly)
        return
      }

      await handleStatic(req, res, url.pathname, headOnly)
    } catch (error) {
      if (!res.headersSent) {
        console.error('[szms] request failed:', error)
        const rawUrl = String(req.url ?? '')
        const isApi = rawUrl === '/api' || rawUrl.startsWith('/api/') || rawUrl.startsWith('/api?')
        if (isApi) {
          const payload = Buffer.from(JSON.stringify({ error: { code: 'internal_error', message: '服务器内部错误' } }))
          res.writeHead(500, {
            ...SECURITY_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': payload.length,
            'Cache-Control': 'no-store',
          })
          if (headOnly) res.end()
          else res.end(payload)
        } else {
          sendText(res, 500, 'Internal server error', headOnly)
        }
      } else {
        res.destroy()
      }
    }
  })

  let backupTimer = null
  if (Number.isFinite(backupIntervalMs) && backupIntervalMs > 0) {
    backupTimer = setInterval(() => {
      if (closed) return
      try {
        const result = backupDatabase({ dbPath, backupDir, keepDays: backupKeepDays })
        console.log(`[szms] backup: ${result.path}`)
      } catch (error) {
        console.error('[szms] automatic backup failed:', error?.message ?? error)
      }
    }, backupIntervalMs)
    backupTimer.unref?.()
  }

  let syncTimer = null
  if (Number.isFinite(syncIntervalMs) && syncIntervalMs > 0) {
    syncTimer = setInterval(() => {
      if (closed) return
      syncSheetToDatabase(writeAdapter, {
        docId: syncDocId,
        cookie: syncCookie,
        fetchImpl: syncFetchImpl,
        r2,
        lockKey: syncLockKey,
        beforeWrite: beforeSyncWrite,
      })
        .then((result) => {
          if (closed) return
          console.log(
            `[szms] automatic sync (${result.docId}): status=${result.status}, `
            + `shops=+${result.summary.shops.inserted}/~${result.summary.shops.updated}/-${result.summary.shops.hidden}`,
          )
        })
        .catch((error) => {
          if (closed || error?.code === 'sync_in_progress') return
          console.error('[szms] automatic sync failed:', error?.message ?? error)
        })
    }, syncIntervalMs)
    syncTimer.unref?.()
  }

  server.on('close', () => {
    closed = true
    if (backupTimer) clearInterval(backupTimer)
    if (syncTimer) clearInterval(syncTimer)
    try { repository.close() } catch { /* already closed */ }
    try { community.close() } catch { /* already closed */ }
  })

  return server
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const port = Number.parseInt(process.env.SZMS_PORT ?? '43118', 10)
  const host = process.env.SZMS_HOST ?? '127.0.0.1'
  const server = createServer()
  server.once('error', (error) => {
    console.error(`[szms] failed to start: ${error.message}`)
    process.exitCode = 1
  })
  server.listen(port, host, () => {
    console.log(`szms listening on http://${host}:${port}`)
  })
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.closeIdleConnections?.()
      server.close(() => process.exit(0))
    })
  }
}
