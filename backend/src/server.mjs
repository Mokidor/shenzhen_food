/**
 * Node-only HTTP server: JSON API plus the built frontend files.
 * No framework or build step is required.
 */
import { createServer as createHttpServer } from 'node:http'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { createRepository } from './repository.mjs'
import { createCommunityStore } from './community.mjs'
import { createBaiduMapResolver } from './baidu-map.mjs'
import { createWechatClient } from './wechat.mjs'
import { buildCenteredMapLink, buildMapLink, hasExplicitMapLink } from '../../frontend/src/lib/map.js'
import { backupDatabase } from '../../database/scripts/backup-db.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '../..')
const DEFAULT_DB_PATH = resolve(PROJECT_ROOT, 'database/data/szms.sqlite')
const DEFAULT_FRONTEND_DIR = resolve(PROJECT_ROOT, 'frontend')
const SESSION_COOKIE = 'szms_session'
const OAUTH_STATE_COOKIE = 'szms_oauth_state'
const OAUTH_STATE_SECONDS = 10 * 60
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
const MAX_JSON_BYTES = 64 * 1024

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

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
}

const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
].join('; ')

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

function normalizeHost(hostHeader, protocol) {
  const raw = String(hostHeader ?? '').split(',')[0].trim().toLowerCase()
  if (!raw) return ''
  try {
    const parsed = new URL(`${protocol === 'https:' ? 'https' : 'http'}://${raw}`)
    return parsed.host.toLowerCase()
  } catch {
    return ''
  }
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

function sanitizeRedirectUrl(candidate, fallbackItem) {
  try {
    const parsed = new URL(String(candidate ?? ''))
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href
    }
  } catch {
    // Fall through to city-center fallback.
  }
  try {
    return new URL(buildMapLink({ ...fallbackItem, address: '' })).href
  } catch {
    return 'https://map.baidu.com/'
  }
}

/**
 * Validate that the SQLite database matches the v2 schema before serving requests
 * (prevents opaque runtime 500s on unmigrated VPS databases).
 */
export function verifyDatabaseSchema(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000')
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
        + '请先依次运行 `pnpm migrate:votes`、`pnpm migrate:reviews`、`pnpm migrate:wechat`、`pnpm migrate:source-reviews` 升级现有数据库后再启动服务；如果是全新空库请运行 `pnpm build:db`。',
      )
      error.code = 'schema_outdated'
      throw error
    }
  } finally {
    db.close()
  }
}

/**
 * @param {{dbPath?: string, frontendDir?: string, backupDir?: string, backupIntervalMs?: number, backupKeepDays?: number, mapResolver?: Function, wechatClient?: object, publicOrigin?: string}} options
 * @returns {import('node:http').Server}
 */
export function createServer(options = {}) {
  const dbPath = options.dbPath ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB_PATH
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
  if (!existsSync(dbPath)) {
    throw new Error(`数据库不存在：${dbPath}。请先在项目根目录运行 pnpm build:db。`)
  }
  verifyDatabaseSchema(dbPath)
  const community = createCommunityStore(dbPath)
  const repository = createRepository(dbPath)
  repository.getMeta()
  repository.getStats()
  const mapResolver = options.mapResolver ?? createBaiduMapResolver()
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

  async function sendJson(res, status, body, headOnly = false, extraHeaders = null) {
    const payload = Buffer.from(JSON.stringify(body))
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.length,
      'Cache-Control': 'no-store',
      ...(extraHeaders || {}),
    })
    if (headOnly) res.end()
    else res.end(payload)
  }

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

  function sendRedirect(res, location) {
    res.writeHead(302, {
      ...SECURITY_HEADERS,
      Location: location,
      'Cache-Control': 'no-store',
    })
    res.end()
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

  function apiError(status, code, message) {
    const error = new Error(message)
    error.status = status
    error.code = code
    error.expose = true
    return error
  }

  function parseCookies(req) {
    const header = req.headers.cookie ?? ''
    const cookies = Object.create(null)
    for (const part of header.split(';')) {
      const index = part.indexOf('=')
      if (index < 0) continue
      const key = part.slice(0, index).trim()
      const value = part.slice(index + 1).trim()
      if (key) cookies[key] = value
    }
    return cookies
  }

  function sessionToken(req) {
    return parseCookies(req)[SESSION_COOKIE] || ''
  }

  function requestIsSecure(req) {
    const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase()
    return proto === 'https' || Boolean(req.socket?.encrypted)
  }

  function sessionCookie(req, value, maxAgeSeconds) {
    const parts = [
      `${SESSION_COOKIE}=${value}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAgeSeconds}`,
    ]
    if (maxAgeSeconds === 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT')
    if (requestIsSecure(req)) parts.push('Secure')
    return parts.join('; ')
  }

  function oauthStateCookie(req, value, maxAgeSeconds) {
    const parts = [
      `${OAUTH_STATE_COOKIE}=${value}`,
      'Path=/api/auth/wechat',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAgeSeconds}`,
    ]
    if (maxAgeSeconds === 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT')
    if (requestIsSecure(req)) parts.push('Secure')
    return parts.join('; ')
  }

  function publicOrigin(req, url) {
    const configured = options.publicOrigin ?? process.env.SZMS_PUBLIC_ORIGIN
    if (configured) return String(configured).replace(/\/+$/, '')
    const proto = requestIsSecure(req) ? 'https' : 'http'
    const rawHost = req.headers['x-forwarded-host'] || req.headers.host || url.host
    const host = normalizeHost(rawHost, `${proto}:`) || url.host
    return `${proto}://${host}`
  }

  function redirectAuthError(res, code) {
    sendRedirect(res, `/workspace?wechat_error=${encodeURIComponent(code || 'wechat_failed')}`)
  }

  async function handleWechatCallback(req, res, url) {
    res.setHeader('Set-Cookie', oauthStateCookie(req, '', 0))
    try {
      const state = url.searchParams.get('state') || ''
      const stateCookie = parseCookies(req)[OAUTH_STATE_COOKIE] || ''
      if (!state || !stateCookie || state !== stateCookie) {
        redirectAuthError(res, 'state_invalid')
        return
      }
      const oauth = community.consumeOAuthState(state)
      if (!oauth) {
        redirectAuthError(res, 'state_invalid')
        return
      }
      if (!wechatClient.channels()[oauth.channel]) {
        redirectAuthError(res, 'wechat_not_configured')
        return
      }
      if (oauth.mode === 'bind') {
        const viewer = currentUser(req)
        if (!viewer || viewer.id !== oauth.userId) {
          redirectAuthError(res, 'bind_session_mismatch')
          return
        }
      }
      const code = url.searchParams.get('code') || ''
      if (!code) {
        redirectAuthError(res, 'access_denied')
        return
      }
      const identity = await wechatClient.exchangeCode({ channel: oauth.channel, code })
      if (oauth.mode === 'bind') {
        const viewer = currentUser(req)
        if (!viewer || viewer.id !== oauth.userId) {
          redirectAuthError(res, 'bind_session_mismatch')
          return
        }
        community.bindWechatIdentity({
          userId: viewer.id,
          channel: oauth.channel,
          appId: identity.appId,
          openid: identity.openid,
          unionid: identity.unionid,
          nickname: identity.nickname,
          avatarUrl: identity.avatarUrl,
        })
        sendRedirect(res, '/workspace')
        return
      }
      const session = community.loginWithWechat({
        channel: oauth.channel,
        appId: identity.appId,
        openid: identity.openid,
        unionid: identity.unionid,
        nickname: identity.nickname,
        avatarUrl: identity.avatarUrl,
        inviteId: oauth.inviteId,
      })
      res.appendHeader('Set-Cookie', sessionCookie(req, session.token, SESSION_MAX_AGE_SECONDS))
      sendRedirect(res, '/workspace')
    } catch (error) {
      const code = error?.code || 'wechat_failed'
      redirectAuthError(res, code)
    }
  }

  function currentUser(req) {
    const token = sessionToken(req)
    return token ? community.getSessionUser(token) : null
  }

  function requireUser(req, roles = []) {
    const user = currentUser(req)
    if (!user) throw apiError(401, 'unauthenticated', '请先登录')
    if (roles.length > 0 && !roles.includes(user.role)) {
      throw apiError(403, 'forbidden', '没有权限执行这个操作')
    }
    return user
  }

  function requireCsrf(req, url) {
    if (req.headers['x-szms-csrf'] !== '1') {
      throw apiError(403, 'csrf_failed', '请求缺少同源校验标记')
    }
    const origin = req.headers.origin
    if (origin) {
      let parsedOrigin = null
      try {
        parsedOrigin = new URL(origin)
      } catch {
        parsedOrigin = null
      }
      if (!parsedOrigin || (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:')) {
        throw apiError(403, 'origin_mismatch', '请求来源不匹配')
      }
      const proto = requestIsSecure(req) ? 'https:' : 'http:'
      const rawHost = req.headers['x-forwarded-host'] || req.headers.host || url.host
      const expectedHost = normalizeHost(rawHost, proto)
      if (!expectedHost || parsedOrigin.host.toLowerCase() !== expectedHost) {
        throw apiError(403, 'origin_mismatch', '请求来源不匹配')
      }
    }
  }

  async function readJsonBody(req) {
    const rawType = String(req.headers['content-type'] ?? '')
    const mediaType = rawType.split(';')[0].trim().toLowerCase()
    if (mediaType !== 'application/json') {
      throw apiError(415, 'unsupported_media_type', '请求体必须是 JSON')
    }
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_JSON_BYTES) throw apiError(413, 'payload_too_large', '请求体过大')
      chunks.push(chunk)
    }
    if (chunks.length === 0) return {}
    let parsed
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw apiError(400, 'invalid_json', '请求体不是有效的 JSON')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw apiError(400, 'invalid_json', '请求体必须是 JSON 对象')
    }
    return parsed
  }

  async function handleApi(req, res, url, pathname) {
    const headOnly = req.method === 'HEAD'
    const query = Object.fromEntries(url.searchParams)

    if (req.method === 'POST') {
      await handleApiPost(req, res, url, pathname)
      return true
    }

    if (pathname === '/api/auth/providers') {
      await sendJson(res, 200, { wechat: wechatClient.channels() }, headOnly)
      return true
    }
    if (pathname === '/api/auth/wechat/callback') {
      if (headOnly) {
        await sendJson(res, 405, {
          error: { code: 'method_not_allowed', message: '微信回调只支持 GET' },
        }, true, { Allow: 'GET' })
        return true
      }
      await handleWechatCallback(req, res, url)
      return true
    }
    if (pathname === '/api/auth/me') {
      await sendJson(res, 200, { user: currentUser(req) }, headOnly)
      return true
    }
    if (pathname === '/api/admin/users') {
      requireUser(req, ['admin'])
      await sendJson(res, 200, { users: community.listUsers() }, headOnly)
      return true
    }
    if (pathname === '/api/admin/reviews') {
      requireUser(req, ['admin'])
      await sendJson(res, 200, { reviews: community.listAdminReviews() }, headOnly)
      return true
    }
    if (pathname === '/api/shop-options') {
      await sendJson(res, 200, { shops: repository.listShopOptions() }, headOnly)
      return true
    }
    if (pathname === '/api/submissions') {
      const user = requireUser(req)
      const submissions = community.listSubmissions({
        viewerId: user.id,
        status: query.status ?? '',
      })
      await sendJson(res, 200, { submissions, total: submissions.length }, headOnly)
      return true
    }
    if (pathname === '/api/health') {
      if (!repository.ping()) {
        await sendJson(res, 503, {
          ok: false,
          service: 'szms',
          error: { code: 'db_unavailable', message: '数据库不可用' },
        }, headOnly)
        return true
      }
      await sendJson(res, 200, { ok: true, service: 'szms', time: new Date().toISOString() }, headOnly)
      return true
    }
    if (pathname === '/api/meta') {
      await sendJson(res, 200, repository.getMeta(), headOnly)
      return true
    }
    if (pathname === '/api/items') {
      await sendJson(res, 200, repository.listItems(query, currentUser(req)?.id ?? null), headOnly)
      return true
    }
    if (pathname === '/api/random') {
      await sendJson(res, 200, repository.randomItem({
        category: query.category ?? '',
        district: query.district ?? '',
        exclude: query.exclude ?? '',
      }), headOnly)
      return true
    }
    const itemMatch = pathname.match(/^\/api\/items\/([^/]+)$/)
    if (itemMatch) {
      const id = decodePath(itemMatch[1])
      if (id === null) {
        await sendJson(res, 400, { error: { code: 'bad_request', message: '无效的记录编号' } }, headOnly)
        return true
      }
      const found = repository.getItem(id, currentUser(req)?.id ?? null)
      if (!found) {
        await sendJson(res, 404, { error: { code: 'not_found', message: '找不到这条记录' } }, headOnly)
        return true
      }
      await sendJson(res, 200, found, headOnly)
      return true
    }
    if (pathname === '/api/suggest') {
      await sendJson(res, 200, repository.suggest(query.q ?? '', query.limit ?? 6), headOnly)
      return true
    }
    if (pathname === '/api/warnings') {
      await sendJson(res, 200, repository.listWarnings(query.q ?? ''), headOnly)
      return true
    }
    if (pathname === '/api/tips') {
      await sendJson(res, 200, repository.listTips(), headOnly)
      return true
    }
    if (pathname === '/api/stats') {
      await sendJson(res, 200, repository.getStats(), headOnly)
      return true
    }

    await sendJson(res, 404, { error: { code: 'not_found', message: '接口不存在' } }, headOnly)
    return true
  }

  async function handleApiPost(req, res, url, pathname) {
    requireCsrf(req, url)

    if (pathname === '/api/auth/logout') {
      const token = sessionToken(req)
      if (token) community.revokeSession(token)
      res.setHeader('Set-Cookie', sessionCookie(req, '', 0))
      await sendJson(res, 200, { ok: true })
      return
    }

    const reviewWithdrawMatch = pathname.match(/^\/api\/shops\/([^/]+)\/review\/withdraw$/)
    if (reviewWithdrawMatch) {
      const user = requireUser(req)
      const id = decodePath(reviewWithdrawMatch[1])
      if (id === null) throw apiError(400, 'bad_request', '无效的店铺编号')
      const result = community.withdrawShopReview({ userId: user.id, shopId: id })
      await sendJson(res, 200, result)
      return
    }

    const shopReviewMatch = pathname.match(/^\/api\/shops\/([^/]+)\/review$/)
    if (shopReviewMatch) {
      const user = requireUser(req)
      const id = decodePath(shopReviewMatch[1])
      if (id === null) throw apiError(400, 'bad_request', '无效的店铺编号')
      const body = await readJsonBody(req)
      const review = community.saveShopReview({
        userId: user.id,
        shopId: id,
        content: body.content,
      })
      await sendJson(res, 200, { review })
      return
    }

    const reviewVisibilityMatch = pathname.match(/^\/api\/admin\/reviews\/([^/]+)\/visibility$/)
    if (reviewVisibilityMatch) {
      const admin = requireUser(req, ['admin'])
      const id = decodePath(reviewVisibilityMatch[1])
      if (id === null) throw apiError(400, 'bad_request', '无效的评价编号')
      const body = await readJsonBody(req)
      const review = community.setReviewVisibility({
        actorUserId: admin.id,
        reviewId: id,
        hidden: body.hidden,
      })
      await sendJson(res, 200, { review })
      return
    }

    const voteMatch = pathname.match(/^\/api\/recommendations\/([^/]+)\/vote$/)
    if (voteMatch) {
      const user = requireUser(req)
      const id = decodePath(voteMatch[1])
      if (id === null) throw apiError(400, 'bad_request', '无效的推荐编号')
      const body = await readJsonBody(req)
      const result = community.toggleRecommendationVote({
        userId: user.id,
        recommendationId: id,
        value: body.value,
      })
      await sendJson(res, 200, result)
      return
    }

    if (pathname === '/api/auth/wechat/start') {
      const body = await readJsonBody(req)
      const channel = String(body.channel ?? '')
      const mode = body.mode === 'bind' ? 'bind' : 'login'
      if (body.mode !== undefined && mode !== body.mode) {
        throw apiError(400, 'invalid_mode', '不支持的登录模式')
      }
      if (!wechatClient.channels()[channel]) {
        throw apiError(503, 'wechat_not_configured', '这个微信登录通道尚未配置')
      }
      let viewer = null
      let invite = null
      if (mode === 'bind') {
        viewer = requireUser(req)
        if (body.inviteCode) throw apiError(400, 'invalid_payload', '绑定微信时不要填写邀请码')
      } else if (body.inviteCode) {
        invite = community.resolveInviteCode(body.inviteCode)
        if (!invite) throw apiError(400, 'invalid_invite', '邀请码无效或已失效')
      }
      const state = community.createOAuthState({
        channel,
        mode,
        userId: viewer?.id ?? null,
        inviteId: invite?.inviteId ?? null,
        ttlSeconds: OAUTH_STATE_SECONDS,
      })
      const redirectUri = `${publicOrigin(req, url)}/api/auth/wechat/callback`
      const authUrl = wechatClient.authorizationUrl({ channel, state: state.state, redirectUri })
      res.setHeader('Set-Cookie', oauthStateCookie(req, state.state, OAUTH_STATE_SECONDS))
      await sendJson(res, 200, { url: authUrl })
      return
    }

    if (pathname === '/api/auth/login-code') {
      const user = requireUser(req)
      const result = community.rotateLoginCodeForUser({
        userId: user.id,
        generatedByUserId: user.id,
        label: '备用登录码',
      })
      await sendJson(res, 200, result)
      return
    }

    const adminLoginCodeMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/login-code$/)
    if (adminLoginCodeMatch) {
      const admin = requireUser(req, ['admin'])
      const id = decodePath(adminLoginCodeMatch[1])
      if (id === null) throw apiError(400, 'bad_request', '无效的用户编号')
      const result = community.rotateLoginCodeForUser({
        userId: id,
        generatedByUserId: admin.id,
        label: '管理员重置登录码',
      })
      await sendJson(res, 200, result)
      return
    }

    const userRoleMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/role$/)
    if (userRoleMatch) {
      const admin = requireUser(req, ['admin'])
      const id = decodePath(userRoleMatch[1])
      if (id === null) throw apiError(400, 'bad_request', '无效的用户编号')
      const body = await readJsonBody(req)
      const user = community.updateUserRole({ actorUserId: admin.id, userId: id, role: body.role })
      await sendJson(res, 200, { user })
      return
    }

    if (pathname === '/api/auth/login') {
      const body = await readJsonBody(req)
      const session = community.loginWithCode(body.code)
      if (!session) throw apiError(401, 'invalid_invite', '邀请码无效或已失效')
      res.setHeader('Set-Cookie', sessionCookie(req, session.token, SESSION_MAX_AGE_SECONDS))
      await sendJson(res, 200, { user: session.user })
      return
    }

    if (pathname === '/api/admin/users') {
      const admin = requireUser(req, ['admin'])
      const body = await readJsonBody(req)
      const created = community.createUserWithCode({
        displayName: body.displayName,
        role: body.role || 'member',
        label: body.label ?? '',
        expiresAt: body.expiresAt || null,
        createdByUserId: admin.id,
      })
      await sendJson(res, 201, created)
      return
    }

    if (pathname === '/api/submissions') {
      const user = requireUser(req)
      const body = await readJsonBody(req)
      const submission = community.createSubmission({
        submitterUserId: user.id,
        kind: body.kind,
        payload: body.payload,
      })
      await sendJson(res, 201, { submission })
      return
    }

    const reviewMatch = pathname.match(/^\/api\/submissions\/([^/]+)\/review$/)
    if (reviewMatch) {
      const reviewer = requireUser(req, ['reviewer', 'admin'])
      const id = decodePath(reviewMatch[1])
      if (id === null) throw apiError(400, 'bad_request', '无效的投稿编号')
      const body = await readJsonBody(req)
      const result = community.reviewSubmission({
        submissionId: id,
        reviewerUserId: reviewer.id,
        decision: body.decision,
        note: body.note ?? '',
      })
      await sendJson(res, 200, result)
      return
    }

    throw apiError(404, 'not_found', '接口不存在')
  }

  async function handleStatic(req, res, pathname, headOnly) {
    const decoded = decodePath(pathname)
    if (decoded === null || decoded.includes('\0')) {
      sendText(res, 400, 'Bad request', headOnly)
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
      const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/')
      const allowed = method === 'GET' || method === 'HEAD' || (isApi && method === 'POST')
      if (!allowed) {
        const allow = isApi ? 'GET, HEAD, POST' : 'GET, HEAD'
        await sendJson(res, 405, {
          error: { code: 'method_not_allowed', message: isApi ? '只支持 GET / HEAD / POST' : '只支持 GET / HEAD' },
        }, headOnly, { Allow: allow })
        return
      }
      if (isApi) {
        await handleApi(req, res, url, url.pathname)
        return
      }
      const mapMatch = url.pathname.match(/^\/go\/map\/([^/]+)$/)
      if (mapMatch) {
        const id = decodePath(mapMatch[1])
        if (id === null) {
          sendText(res, 400, 'Bad request', headOnly)
          return
        }
        const found = repository.getItem(id)
        if (!found) {
          sendText(res, 404, 'Not found', headOnly)
          return
        }
        let target = buildMapLink(found.item)
        if (!hasExplicitMapLink(found.item) && !headOnly) {
          try {
            const place = await mapResolver(found.item)
            if (place) target = buildCenteredMapLink(found.item, place)
          } catch (error) {
            console.error('[szms] map resolve failed:', error?.message ?? error)
          }
        }
        sendRedirect(res, sanitizeRedirectUrl(target, found.item))
        return
      }
      await handleStatic(req, res, url.pathname, headOnly)
    } catch (error) {
      const known = Number.isInteger(error?.status)
        && ((error.status >= 400 && error.status < 500) || (error.expose === true && error.status >= 500 && error.status < 600))
      if (!res.headersSent) {
        if (known) {
          await sendJson(res, error.status, {
            error: { code: error.code || 'request_error', message: error.message || '请求失败' },
          }, headOnly)
        } else {
          console.error('[szms] request failed:', error)
          if (req.url?.startsWith('/api')) {
            await sendJson(res, 500, { error: { code: 'internal_error', message: '服务器内部错误' } }, headOnly)
          } else {
            sendText(res, 500, 'Internal server error', headOnly)
          }
        }
      } else {
        res.destroy()
      }
    }
  })

  let backupTimer = null
  if (Number.isFinite(backupIntervalMs) && backupIntervalMs > 0) {
    backupTimer = setInterval(() => {
      try {
        const result = backupDatabase({ dbPath, backupDir, keepDays: backupKeepDays })
        console.log(`[szms] backup: ${result.path}`)
      } catch (error) {
        console.error('[szms] automatic backup failed:', error?.message ?? error)
      }
    }, backupIntervalMs)
    backupTimer.unref?.()
  }

  server.on('close', () => {
    if (backupTimer) clearInterval(backupTimer)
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
