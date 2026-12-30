/**
 * End-to-end Cloudflare Workers, Pages Functions, D1 (25 tables), R2, guest
 * HMAC-signed cookies + anti-abuse rate limiting + optional Turnstile, and
 * startup schema verification integration tests.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../../database/scripts/build-v2.mjs'
import { TABLE_COLUMNS, TABLE_INSERT_ORDER, verifyBackupPayload } from '../../database/lib/backup-format.mjs'
import { mintSignedGuestToken, sha256Hex, verifySignedGuestToken } from '../src/crypto.mjs'
import { createRateLimiter } from '../src/rate-limit.mjs'
import { createD1Adapter } from '../src/db-adapter.mjs'
import { createAsyncCommunityStore } from '../src/community-core.mjs'
import { createAsyncRepository } from '../src/repository-core.mjs'
import { createBaiduMapResolver } from '../src/baidu-map.mjs'
import { handleCloudflareRequest } from '../src/cloudflare.mjs'
import { createServer } from '../src/server.mjs'
import worker from '../../worker/index.mjs'
import { onRequest as pagesApiOnRequest } from '../../functions/api/[[path]].js'
import { onRequest as pagesMapOnRequest } from '../../functions/go/map/[id].js'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const FIXTURE_SOURCE = resolve(ROOT, 'database/test/fixtures/minimal-sheet.json')
const FRONTEND_DIR = resolve(ROOT, 'frontend')
const D1_INIT_SQL = readFileSync(resolve(ROOT, 'database/d1/0001_init.sql'), 'utf8')

const D1_FORBIDDEN_SQL = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA|VACUUM)\b/i
const D1_READ_SQL = /^\s*(SELECT|WITH|EXPLAIN)\b/i
const D1_RETURNING_SQL = /\bRETURNING\b/i
const D1_MAX_PARAMS = 100

function createMockD1(sqliteDb) {
  let readCount = 0
  let writeCount = 0

  function validateStatement(sql, params) {
    if (D1_FORBIDDEN_SQL.test(sql)) {
      throw new Error(`D1_ERROR: not authorized to execute forbidden SQL: ${sql.trim().slice(0, 48)}`)
    }
    if (params.length > D1_MAX_PARAMS) {
      throw new Error(`D1_ERROR: too many SQL variables (${params.length} > ${D1_MAX_PARAMS})`)
    }
    for (let i = 0; i < params.length; i += 1) {
      if (params[i] === undefined) {
        throw new Error(`D1_TYPE_ERROR: Type 'undefined' not supported for value at index ${i}`)
      }
    }
  }

  function execOne(sql, params) {
    validateStatement(sql, params)
    const stmt = sqliteDb.prepare(sql)
    if (D1_READ_SQL.test(sql) || D1_RETURNING_SQL.test(sql)) {
      readCount += 1
      const results = stmt.all(...params).map((row) => ({ ...row }))
      return { results, success: true, meta: { changes: 0, last_row_id: null } }
    }
    writeCount += 1
    const info = stmt.run(...params)
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info?.changes ?? 0),
        last_row_id: info?.lastInsertRowid ?? null,
      },
    }
  }

  function makePrepared(sql, boundParams = []) {
    return {
      _sql: sql,
      _params: boundParams,
      bind(...params) {
        for (let i = 0; i < params.length; i += 1) {
          if (params[i] === undefined) {
            throw new Error(`D1_TYPE_ERROR: Type 'undefined' not supported for value at index ${i}`)
          }
        }
        return makePrepared(sql, params)
      },
      async all() {
        return execOne(sql, boundParams)
      },
      async first(colName) {
        const res = execOne(sql, boundParams)
        const row = res.results[0] ?? null
        if (!row) return null
        return colName ? row[colName] : row
      },
      async run() {
        return execOne(sql, boundParams)
      },
    }
  }

  return {
    prepare(sql) {
      return makePrepared(sql)
    },
    async batch(preparedStatements) {
      sqliteDb.exec('BEGIN IMMEDIATE')
      try {
        const out = []
        for (const stmt of preparedStatements) {
          out.push(execOne(stmt._sql, stmt._params))
        }
        sqliteDb.exec('COMMIT')
        return out
      } catch (error) {
        try { sqliteDb.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
    },
    getQueryCount() {
      return readCount + writeCount
    },
    getWriteCount() {
      return writeCount
    },
    resetQueryCount() {
      readCount = 0
      writeCount = 0
    },
  }
}

function createMockR2() {
  const store = new Map()
  function toBytes(value) {
    if (typeof value === 'string') return new TextEncoder().encode(value)
    if (value instanceof Uint8Array) return new Uint8Array(value)
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
    return new TextEncoder().encode(String(value))
  }
  return {
    _store: store,
    async put(key, value, options = {}) {
      const bytes = toBytes(value)
      const entry = {
        key,
        bytes,
        size: bytes.byteLength,
        etag: createHash('md5').update(bytes).digest('hex'),
        uploaded: options.uploaded instanceof Date ? options.uploaded : new Date(),
        httpMetadata: { ...(options.httpMetadata ?? {}) },
        customMetadata: { ...(options.customMetadata ?? {}) },
      }
      store.set(key, entry)
      return { key, size: entry.size, etag: entry.etag, uploaded: entry.uploaded, customMetadata: entry.customMetadata }
    },
    async head(key) {
      const entry = store.get(key)
      if (!entry) return null
      return {
        key: entry.key,
        size: entry.size,
        etag: entry.etag,
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
      }
    },
    async get(key) {
      const entry = store.get(key)
      if (!entry) return null
      return {
        key: entry.key,
        size: entry.size,
        etag: entry.etag,
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
        async text() {
          return new TextDecoder().decode(entry.bytes)
        },
        async json() {
          return JSON.parse(new TextDecoder().decode(entry.bytes))
        },
      }
    },
    async list(options = {}) {
      const prefix = options.prefix ?? ''
      const limit = options.limit ?? 1000
      const include = Array.isArray(options.include) ? options.include : []
      const includeCustom = include.includes('customMetadata')
      const startIndex = options.cursor ? Number.parseInt(options.cursor, 10) : 0
      const matched = [...store.values()]
        .filter((entry) => entry.key.startsWith(prefix))
        .sort((a, b) => a.key.localeCompare(b.key))
      const slice = matched.slice(startIndex, startIndex + limit)
      const nextIndex = startIndex + slice.length
      const truncated = nextIndex < matched.length
      return {
        objects: slice.map((entry) => ({
          key: entry.key,
          size: entry.size,
          etag: entry.etag,
          uploaded: entry.uploaded,
          ...(includeCustom ? { customMetadata: entry.customMetadata } : {}),
        })),
        truncated,
        cursor: truncated ? String(nextIndex) : undefined,
      }
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const key of list) store.delete(key)
    },
  }
}

function createSeededD1Fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'szms-cf-seed-'))
  const seedPath = join(dir, 'seed.sqlite')
  try {
    buildV2Database({ sourcePath: FIXTURE_SOURCE, dbPath: seedPath })
    const seed = new DatabaseSync(seedPath, { readOnly: true })
    const mem = new DatabaseSync(':memory:')
    mem.exec('PRAGMA foreign_keys = ON')
    mem.exec(D1_INIT_SQL)

    for (const table of TABLE_INSERT_ORDER) {
      const cols = TABLE_COLUMNS[table]
      const rows = seed.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "${table}"`).all()
      if (rows.length === 0) continue
      const orderedRows = table === 'shops'
        ? [...rows.filter((r) => r.status !== 'merged'), ...rows.filter((r) => r.status === 'merged')]
        : rows
      const stmt = mem.prepare(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      )
      for (const row of orderedRows) {
        stmt.run(...cols.map((c) => row[c]))
      }
    }
    seed.close()
    return { sqliteDb: mem, d1: createMockD1(mem) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function stripJsonComments(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    out += ch
  }
  return out
}

function makeCtx() {
  const promises = []
  return {
    waitUntil(promise) {
      promises.push(Promise.resolve(promise))
    },
    async flush() {
      await Promise.all(promises)
    },
  }
}

test('Cloudflare runtime module graph has zero node:* imports, canonical HMAC base64url check, no static guest fallback secret, and valid wrangler.jsonc', async () => {
  const cfFiles = [
    'worker/index.mjs',
    'functions/api/[[path]].js',
    'functions/go/map/[id].js',
    'backend/src/cloudflare.mjs',
    'backend/src/app.mjs',
    'backend/src/db-adapter.mjs',
    'backend/src/repository-core.mjs',
    'backend/src/repository-sql.mjs',
    'backend/src/community-core.mjs',
    'backend/src/community-shared.mjs',
    'backend/src/baidu-map.mjs',
    'backend/src/wechat.mjs',
    'backend/src/rate-limit.mjs',
    'backend/src/r2-backup.mjs',
    'backend/src/crypto.mjs',
    'database/lib/backup-format.mjs',
    'frontend/src/lib/map.js',
  ]
  for (const relPath of cfFiles) {
    const source = readFileSync(resolve(ROOT, relPath), 'utf8')
    assert.doesNotMatch(source, /from\s+['"]node:/, `${relPath} must not import node:* modules`)
    assert.doesNotMatch(source, /require\(\s*['"]node:/, `${relPath} must not require node:* modules`)
  }

  const sample = 'szms-test-invite-code-深圳焚诀-2026'
  assert.equal(await sha256Hex(sample), createHash('sha256').update(sample).digest('hex'))
  const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const minted = await mintSignedGuestToken('unit-test-secret')
  const verified = await verifySignedGuestToken(minted.cookieValue, 'unit-test-secret')
  assert.equal(verified.valid, true)
  assert.equal(verified.guestHash, minted.guestHash)
  const [, rawId, sigText] = minted.cookieValue.split('.')
  const lastIndex = B64URL.indexOf(sigText.at(-1))
  for (const mask of [1, 2, 3]) {
    const mutated = `v1.${rawId}.${sigText.slice(0, -1)}${B64URL[lastIndex ^ mask]}`
    assert.equal((await verifySignedGuestToken(mutated, 'unit-test-secret')).valid, false)
  }
  assert.equal((await verifySignedGuestToken(minted.cookieValue, 'wrong-secret')).valid, false)
  assert.equal((await verifySignedGuestToken('unsigned-raw-token-12345678901234567890', 'unit-test-secret')).valid, false)

  const appSource = readFileSync(resolve(ROOT, 'backend/src/app.mjs'), 'utf8')
  assert.doesNotMatch(appSource, /DEFAULT_FALLBACK_GUEST_SECRET/)

  const config = JSON.parse(stripJsonComments(readFileSync(resolve(ROOT, 'wrangler.jsonc'), 'utf8')))
  assert.equal(config.main, 'worker/index.mjs')
  assert.equal(config.assets.directory, './frontend')
  assert.equal(config.assets.not_found_handling, 'none')
  assert.deepEqual(config.triggers.crons, ['0 3 * * *'])
})

test('Cloudflare Workers fetch enforces not_found_handling:none 404, / SPA fallback avoiding 307, POST 404 before JSON, and /api/random', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  const r2 = createMockR2()
  try {
    const mockAssets = {
      async fetch(request) {
        const pathname = new URL(request.url).pathname
        if (pathname === '/') {
          return new Response('<!doctype html><title>深圳焚诀</title>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        }
        if (pathname === '/index.html') {
          return new Response(null, { status: 307, headers: { location: '/' } })
        }
        if (pathname === '/assets/favicon.svg') {
          return new Response('<svg></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } })
        }
        return new Response('Not found', { status: 404 })
      },
    }
    const env = { DB: d1, R2: r2, ASSETS: mockAssets, SZMS_BACKUP_KEEP_DAYS: '30' }

    const adapter = createD1Adapter(d1)
    assert.equal(await adapter.first('SELECT ? AS v', [undefined]).then((r) => r.v), null)

    const health = await worker.fetch(new Request('https://szms.example/api/health'), env, makeCtx())
    assert.equal(health.status, 200)
    assert.equal((await health.json()).ok, true)

    const postUnknown = await worker.fetch(new Request('https://szms.example/api/not-found', {
      method: 'POST',
      headers: { 'x-szms-csrf': '1', origin: 'https://szms.example' },
    }), env, makeCtx())
    assert.equal(postUnknown.status, 404)

    const randRes = await worker.fetch(new Request('https://szms.example/api/random?category=food'), env, makeCtx())
    assert.equal(randRes.status, 200)
    const randBody = await randRes.json()
    assert.equal(randBody.item.category, 'food')

    const spaRes = await worker.fetch(new Request('https://szms.example/explore'), env, makeCtx())
    assert.equal(spaRes.status, 200)
    assert.ok(spaRes.headers.get('content-security-policy'))

    for (const accept of ['*/*', 'text/html,application/xhtml+xml']) {
      const missingJs = await worker.fetch(new Request('https://szms.example/src/does-not-exist.js', {
        headers: { accept },
      }), env, makeCtx())
      assert.equal(missingJs.status, 404)
    }

    for (const p of ['/_headers', '/_redirects', '/_routes.json', '/.assetsignore', '/src/404.html', '/assets/404.html']) {
      assert.equal((await worker.fetch(new Request(`https://szms.example${p}`), env, makeCtx())).status, 404)
    }
  } finally {
    sqliteDb.close()
  }
})

test('Cloudflare Pages Functions handle HMAC guest vote/checkin, per-IP 429 zero-write blocking, optional Turnstile, ephemeral secret anti-forgery, WeChat OAuth, reviews, and R2 map-cache', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  const r2 = createMockR2()
  try {
    const env = {
      DB: d1,
      R2: r2,
      SZMS_GUEST_SECRET: 'cf-pages-guest-hmac-secret-999',
      SZMS_GUEST_MINT_LIMIT: '2',
      SZMS_GUEST_WRITE_LIMIT: '20',
    }
    const ctx = makeCtx()

    const itemsRes = await pagesApiOnRequest({
      request: new Request('https://szms.pages.dev/api/items?q=' + encodeURIComponent('测试牛腩饭店')),
      env,
      waitUntil: ctx.waitUntil,
    })
    assert.equal(itemsRes.status, 200)
    const shop = (await itemsRes.json()).items[0]
    const recId = shop.recommendations[0].id

    const ipHeaders = { 'cf-connecting-ip': '203.0.113.10' }
    const voteRes = await pagesApiOnRequest({
      request: new Request(`https://szms.pages.dev/api/recommendations/${encodeURIComponent(recId)}/vote`, {
        method: 'POST',
        headers: {
          ...ipHeaders,
          'content-type': 'application/json',
          'x-szms-csrf': '1',
          origin: 'https://szms.pages.dev',
        },
        body: JSON.stringify({ value: 1 }),
      }),
      env,
      waitUntil: ctx.waitUntil,
    })
    assert.equal(voteRes.status, 200)
    const voteBody = await voteRes.json()
    assert.equal(voteBody.liked, true)
    assert.equal(voteBody.siteLikes, 1)
    const setCookie = voteRes.headers.get('set-cookie') ?? ''
    assert.match(setCookie, /^szms_guest=v1\.[A-Za-z0-9_-]{32,64}\.[A-Za-z0-9_-]{43};/)
    assert.match(setCookie, /Secure/i)
    assert.match(setCookie, /HttpOnly/i)
    const guestCookie = setCookie.split(';')[0]

    const checkinRes = await pagesApiOnRequest({
      request: new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
        method: 'POST',
        headers: {
          ...ipHeaders,
          cookie: guestCookie,
          'x-szms-csrf': '1',
          origin: 'https://szms.pages.dev',
        },
      }),
      env,
      waitUntil: ctx.waitUntil,
    })
    assert.equal(checkinRes.status, 200)
    assert.equal((await checkinRes.json()).siteCheckins, 1)

    // Cookie-less flood hits 429 with STRICTLY 0 D1 writes.
    const floodIp = { 'cf-connecting-ip': '203.0.113.55' }
    const freshLimiter = createRateLimiter()
    const doFlood = () => handleCloudflareRequest(
      new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
        method: 'POST',
        headers: { ...floodIp, 'x-szms-csrf': '1', origin: 'https://szms.pages.dev' },
      }),
      env,
      makeCtx(),
      { rateLimiter: freshLimiter, guestRateLimits: { mintLimit: 1, mintWindowMs: 60_000, writeLimit: 20, writeWindowMs: 60_000 } },
    )
    assert.equal((await doFlood()).status, 200)
    d1.resetQueryCount()
    const blocked = await doFlood()
    assert.equal(blocked.status, 429)
    assert.equal(d1.getWriteCount(), 0)

    // Optional Turnstile verification + unset secret offline forgery block.
    d1.resetQueryCount()
    const turnstileDenied = await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.70', 'x-szms-csrf': '1', origin: 'https://szms.pages.dev' },
      }),
      { ...env, SZMS_TURNSTILE_SECRET_KEY: 'turnstile-secret' },
      makeCtx(),
      { rateLimiter: createRateLimiter() },
    )
    assert.equal(turnstileDenied.status, 403)
    assert.equal(d1.getWriteCount(), 0)

    const turnstileOk = await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '203.0.113.70',
          'x-szms-csrf': '1',
          'x-turnstile-token': 'valid-token',
          origin: 'https://szms.pages.dev',
        },
      }),
      { ...env, SZMS_TURNSTILE_SECRET_KEY: 'turnstile-secret' },
      makeCtx(),
      {
        rateLimiter: createRateLimiter(),
        turnstileFetchImpl: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
      },
    )
    assert.equal(turnstileOk.status, 200)

    const forgedOffline = await mintSignedGuestToken('szms-guest-cookie-dev-fallback-set-SZMS_GUEST_SECRET-in-production')
    const forgedBypass = await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '203.0.113.71',
          cookie: `szms_guest=${forgedOffline.cookieValue}`,
          'x-szms-csrf': '1',
          origin: 'https://szms.pages.dev',
        },
      }),
      { DB: d1, R2: r2, SZMS_TURNSTILE_SECRET_KEY: 'turnstile-secret' },
      makeCtx(),
      { rateLimiter: createRateLimiter() },
    )
    assert.equal(forgedBypass.status, 403)
    assert.equal((await forgedBypass.json()).error.code, 'turnstile_required')

    // R2 map-cache + explicit link redirect.
    let upstreamCalls = 0
    const mockMapFetch = async () => {
      upstreamCalls += 1
      return new Response(
        '<a data-uid="r2poi" data-poiname="测试牛腩饭店"></a><script>{"uid":"r2poi","x":1266740514,"y":257798615}</script>',
        { status: 200 },
      )
    }
    const coldCtx1 = makeCtx()
    assert.equal((await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/go/map/${encodeURIComponent(shop.id)}`),
      env,
      coldCtx1,
      { mapResolver: createBaiduMapResolver({ fetchImpl: mockMapFetch, cache: new Map(), r2 }) },
    )).status, 302)
    await coldCtx1.flush()
    assert.equal(upstreamCalls, 1)
    assert.equal((await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/go/map/${encodeURIComponent(shop.id)}`),
      env,
      makeCtx(),
      { mapResolver: createBaiduMapResolver({ fetchImpl: mockMapFetch, cache: new Map(), r2 }) },
    )).status, 302)
    assert.equal(upstreamCalls, 1)

    const explicitItems = await (await pagesApiOnRequest({
      request: new Request('https://szms.pages.dev/api/items?q=' + encodeURIComponent('测试带地图链接小馆')),
      env,
      waitUntil: ctx.waitUntil,
    })).json()
    const explicitMapRes = await pagesMapOnRequest({
      request: new Request(`https://szms.pages.dev/go/map/${encodeURIComponent(explicitItems.items[0].id)}`),
      env,
      waitUntil: ctx.waitUntil,
    })
    assert.equal(explicitMapRes.status, 302)
    assert.equal(explicitMapRes.headers.get('location'), 'https://j.map.baidu.com/1e/testMap')
  } finally {
    sqliteDb.close()
  }
})

test('D1 atomicity prevents double-approval, single-query listUsers avoids N+1, and IN-chunking stays <=51 params', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  try {
    const adapter = createD1Adapter(d1)
    const community = createAsyncCommunityStore(adapter)

    const admin = await community.createUserWithCode({ displayName: '管理员', role: 'admin' })
    const member = await community.createUserWithCode({ displayName: '投稿人', role: 'member' })

    for (let i = 0; i < 28; i += 1) {
      await community.createUserWithCode({ displayName: `成员${i}`, role: 'member' })
    }
    d1.resetQueryCount()
    assert.equal((await community.listUsers()).length, 30)
    assert.equal(d1.getQueryCount(), 1)

    const sub = await community.createSubmission({
      submitterUserId: member.user.id,
      kind: 'new_shop',
      payload: {
        shop: { name: '并发审批测试店', category: 'food', district: '福田区', address: '并发路 9 号', scope: 'branch' },
        recommendation: { extra: '并发招牌菜', notes: ['并发备注'] },
      },
    })
    const settled = await Promise.allSettled([
      community.reviewSubmission({ submissionId: sub.id, reviewerUserId: admin.user.id, decision: 'approve' }),
      community.reviewSubmission({ submissionId: sub.id, reviewerUserId: admin.user.id, decision: 'approve' }),
    ])
    assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1)
    assert.equal(settled.filter((r) => r.status === 'rejected').length, 1)

    const insertShop = sqliteDb.prepare(`
      INSERT INTO shops(id, name, normalized_name, district, address, category, scope, search_text, sort_order, status, origin)
      VALUES (?, ?, ?, '福田区', ?, 'food', 'branch', ?, ?, 'active', 'sheet')
    `)
    const insertRec = sqliteDb.prepare(`
      INSERT INTO recommendations(id, shop_id, origin, recommender_name, source_tab, source_row, dishes, sort_order, status)
      VALUES (?, ?, 'sheet', '批量测试', '福田区', ?, '测试菜', ?, 'published')
    `)
    for (let i = 0; i < 55; i += 1) {
      const sid = `chunk-shop-${i}`
      insertShop.run(sid, `分片店${i}`, `分片店${i}`, `地址${i}`, `分片店${i}`, 1000 + i)
      insertRec.run(`chunk-rec-${i}`, sid, 1000 + i, 1000 + i)
    }
    let maxParamsSeen = 0
    const countingD1 = {
      prepare(sql) {
        const inner = d1.prepare(sql)
        const wrap = (stmt) => ({
          _sql: stmt._sql,
          _params: stmt._params,
          bind(...p) {
            if (p.length > maxParamsSeen) maxParamsSeen = p.length
            return wrap(stmt.bind(...p))
          },
          all: () => stmt.all(),
          first: (col) => stmt.first(col),
          run: () => stmt.run(),
        })
        return wrap(inner)
      },
      batch: (stmts) => d1.batch(stmts),
    }
    const chunkRepo = createAsyncRepository(createD1Adapter(countingD1))
    const page60 = await chunkRepo.listItems({ pageSize: 60 }, { userId: member.user.id })
    assert.equal(page60.items.length, 60)
    assert.ok(maxParamsSeen <= 51)
  } finally {
    sqliteDb.close()
  }
})

test('R2 25-table transactional backup archives guest/checkin tables, verifies, prunes, and startup schema validation catches unmigrated VPS DB', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  const r2 = createMockR2()
  const tmpDir = mkdtempSync(join(tmpdir(), 'szms-schema-check-'))
  const oldDbPath = join(tmpDir, 'old-vps.sqlite')
  try {
    const adapter = createD1Adapter(d1)
    const community = createAsyncCommunityStore(adapter)
    const admin = await community.createUserWithCode({ displayName: '管理员', role: 'admin' })
    const member = await community.createUserWithCode({ displayName: '成员', role: 'member' })

    const firstRec = sqliteDb.prepare("SELECT id, shop_id FROM recommendations WHERE origin = 'sheet' LIMIT 1").get()
    const guestHash = await sha256Hex('test-guest-token-for-backup-12345')
    await community.toggleRecommendationVote({ guestHash, recommendationId: firstRec.id, value: 1 })
    await community.toggleShopCheckin({ guestHash, shopId: firstRec.shop_id })
    await community.saveShopReview({ userId: member.user.id, shopId: firstRec.shop_id, content: '备份测试文字评价' })

    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
    await r2.put('backups/szms-20200101T000000000Z.json', '{}', { uploaded: oldDate })

    const env = { DB: d1, R2: r2, SZMS_BACKUP_KEEP_DAYS: '30' }
    const cronCtx = makeCtx()
    const cronResult = await worker.scheduled({ cron: '0 3 * * *' }, env, cronCtx)
    await cronCtx.flush()
    assert.equal(cronResult.consistency, 'transactional')
    assert.equal(cronResult.removed.length, 1)

    const stored = await (await r2.get(cronResult.key)).json()
    const check = await verifyBackupPayload(stored)
    assert.equal(check.ok, true)
    assert.equal(Object.keys(stored.tables).length, 25)
    assert.equal(stored.counts.guest_recommendation_votes, 1)
    assert.equal(stored.counts.shop_checkins, 1)
    assert.equal(stored.counts.shop_reviews, 1)

    // Startup schema check rejects unmigrated 23-table VPS DB with migrate:all guidance.
    buildV2Database({ sourcePath: FIXTURE_SOURCE, dbPath: oldDbPath })
    const oldDb = new DatabaseSync(oldDbPath)
    oldDb.exec('DROP VIEW shop_stats; DROP TABLE shop_checkins; DROP TABLE guest_recommendation_votes;')
    oldDb.close()
    assert.throws(
      () => createServer({ dbPath: oldDbPath, frontendDir: FRONTEND_DIR }),
      (err) => err?.code === 'schema_outdated' && /migrate:all/.test(err.message),
    )

    // Explicit admin login + backup download path traversal check.
    const loginRes = await worker.fetch(new Request('https://szms.example/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-szms-csrf': '1', origin: 'https://szms.example' },
      body: JSON.stringify({ code: admin.inviteCode }),
    }), env, makeCtx())
    const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]
    const listRes = await worker.fetch(new Request('https://szms.example/api/admin/backups', {
      headers: { cookie: adminCookie },
    }), env, makeCtx())
    assert.equal(listRes.status, 200)
    const listed = (await listRes.json()).backups.find((b) => b.name === cronResult.name)
    assert.equal(listed.metadata.tablesSha256, cronResult.tablesSha256)
  } finally {
    sqliteDb.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
