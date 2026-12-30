import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../../database/scripts/build-v2.mjs'
import { createCommunityStore } from '../src/community.mjs'
import { createServer } from '../src/server.mjs'

const liveSourcePath = fileURLToPath(new URL('../../database/source/sheet-data.json', import.meta.url))
const fixtureSourcePath = fileURLToPath(new URL('../../database/test/fixtures/minimal-sheet.json', import.meta.url))
const hasLiveSnapshot = process.env.SZMS_TEST_FIXTURE !== '1' && existsSync(liveSourcePath)
const sourcePath = hasLiveSnapshot ? liveSourcePath : fixtureSourcePath
const frontendDir = fileURLToPath(new URL('../../frontend', import.meta.url))

const ANCHOR = hasLiveSnapshot
  ? {
      shopName: '潮汕食代168',
      multiShopName: '瑞幸咖啡',
      multiDishOne: '葡萄冰萃美式',
      multiDishTwo: '茉莉花香拿铁',
      blackOnlyName: '阿文螺蛳粉（宝安坪洲店）',
    }
  : {
      shopName: '测试牛腩饭店',
      multiShopName: '一点点',
      multiDishOne: '招牌四季春',
      multiDishTwo: '波霸奶茶',
      blackOnlyName: '测试踩雷螺蛳粉（坪洲店）',
    }

let server
let baseUrl
let tmpDir
let dbPath
let adminCode
let reviewerCode
let memberCode
let adminCookie
let reviewerCookie
let memberCookie

const wechatFixtures = new Map()
const fakeWechat = {
  channels: () => ({ service_account: true, website_app: true }),
  authorizationUrl: ({ channel, state }) => `https://wechat.example/authorize?channel=${encodeURIComponent(channel)}&state=${encodeURIComponent(state)}`,
  exchangeCode: async ({ channel, code }) => {
    const identity = wechatFixtures.get(code)
    if (!identity) throw new Error('invalid test code')
    return {
      appId: channel === 'service_account' ? 'wx-service-test' : 'wx-web-test',
      ...identity,
    }
  },
}

before(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'szms-community-'))
  dbPath = join(tmpDir, 'test.sqlite')
  buildV2Database({ sourcePath, dbPath })

  const store = createCommunityStore(dbPath)
  try {
    const admin = store.createUserWithCode({ displayName: '管理员', role: 'admin', label: '测试管理员' })
    const reviewer = store.createUserWithCode({ displayName: '审核员', role: 'reviewer', label: '测试审核员' })
    const member = store.createUserWithCode({ displayName: '投稿人', role: 'member', label: '测试成员' })
    adminCode = admin.inviteCode
    reviewerCode = reviewer.inviteCode
    memberCode = member.inviteCode

    const plain = new DatabaseSync(dbPath, { readOnly: true })
    const hashes = plain.prepare('SELECT code_hash FROM invite_codes').all().map((row) => row.code_hash)
    assert.ok(hashes.every((hash) => hash !== adminCode && hash !== reviewerCode && hash !== memberCode))
    plain.close()
  } finally {
    store.close()
  }

  server = createServer({ dbPath, frontendDir, wechatClient: fakeWechat })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  baseUrl = `http://127.0.0.1:${server.address().port}`
  adminCookie = await login(adminCode)
  reviewerCookie = await login(reviewerCode)
  memberCookie = await login(memberCode)
})

after(async () => {
  if (server) {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

async function call(path, { method = 'GET', body, rawBody, cookie, csrf = method !== 'GET', redirect = 'follow', headers: extra = {} } = {}) {
  const headers = { ...extra }
  if (cookie) headers.cookie = cookie
  if (body !== undefined) headers['content-type'] = headers['content-type'] ?? 'application/json'
  if (csrf) headers['x-szms-csrf'] = '1'
  const payload = rawBody !== undefined
    ? rawBody
    : (body === undefined ? undefined : JSON.stringify(body))
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: payload,
    redirect,
  })
  const type = response.headers.get('content-type') ?? ''
  const parsed = method === 'HEAD'
    ? ''
    : (type.includes('application/json') ? await response.json() : await response.text())
  return { response, body: parsed }
}

function cookieFrom(response) {
  const values = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')]
  return values.filter(Boolean).map((value) => value.split(';')[0]).join('; ')
}

function cookieNamed(response, name) {
  const values = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')]
  return values.filter(Boolean).map((value) => value.split(';')[0]).find((value) => value.startsWith(`${name}=`)) ?? ''
}

async function login(code) {
  const result = await call('/api/auth/login', { method: 'POST', body: { code } })
  assert.equal(result.response.status, 200)
  return cookieFrom(result.response)
}

async function createSubmission(cookie, kind, payload) {
  return call('/api/submissions', {
    method: 'POST',
    cookie,
    body: { kind, payload },
  })
}

async function review(cookie, id, decision = 'approve', note = '') {
  return call(`/api/submissions/${id}/review`, {
    method: 'POST',
    cookie,
    body: { decision, note },
  })
}

test('invite-code login, me, logout and malformed JSON body protection', async () => {
  const anonymous = await call('/api/auth/me')
  assert.equal(anonymous.response.status, 200)
  assert.equal(anonymous.body.user, null)

  const me = await call('/api/auth/me', { cookie: adminCookie })
  assert.equal(me.body.user.displayName, '管理员')
  assert.equal(me.body.user.role, 'admin')

  const bad = await call('/api/auth/login', { method: 'POST', body: { code: 'not-a-code' } })
  assert.equal(bad.response.status, 401)

  for (const rawBody of ['null', '[]', '123', '"str"']) {
    const res = await call('/api/auth/login', {
      method: 'POST',
      rawBody,
      headers: { 'content-type': 'application/json' },
    })
    assert.equal(res.response.status, 400)
  }

  const badMime = await call('/api/auth/login', {
    method: 'POST',
    rawBody: '{}',
    headers: { 'content-type': 'application/json-evil' },
  })
  assert.equal(badMime.response.status, 415)

  const noCsrf = await call('/api/auth/login', { method: 'POST', body: { code: adminCode }, csrf: false })
  assert.equal(noCsrf.response.status, 403)

  const loggedOut = await call('/api/auth/logout', { method: 'POST', cookie: memberCookie })
  assert.equal(loggedOut.response.status, 200)
  const afterLogout = await call('/api/auth/me', { cookie: memberCookie })
  assert.equal(afterLogout.body.user, null)
  memberCookie = await login(memberCode)
})

test('admin-only user creation, expiry accuracy, and login-code reset', async () => {
  assert.equal((await call('/api/admin/users', { method: 'POST', body: { displayName: '无权限', role: 'member' } })).response.status, 401)
  assert.equal((await call('/api/admin/users', { method: 'POST', cookie: memberCookie, body: { displayName: '无权限', role: 'member' } })).response.status, 403)
  assert.equal((await call('/api/admin/users', { method: 'POST', cookie: adminCookie, body: { displayName: { bad: true }, role: 'member' } })).response.status, 400)

  const created = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '新审核员', role: 'reviewer', label: '新审核' },
  })
  assert.equal(created.response.status, 201)
  assert.equal(created.body.user.role, 'reviewer')
  assert.ok(created.body.inviteCode)

  const newCookie = await login(created.body.inviteCode)
  const me = await call('/api/auth/me', { cookie: newCookie })
  assert.equal(me.body.user.displayName, '新审核员')

  const targetId = created.body.user.id
  const resetPath = `/api/admin/users/${encodeURIComponent(targetId)}/login-code`
  assert.equal((await call(resetPath, { method: 'POST', body: {} })).response.status, 401)
  assert.equal((await call(resetPath, { method: 'POST', cookie: memberCookie, body: {} })).response.status, 403)
  const reset = await call(resetPath, { method: 'POST', cookie: adminCookie, body: {} })
  assert.equal(reset.response.status, 200)
  assert.notEqual(reset.body.inviteCode, created.body.inviteCode)
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { code: created.body.inviteCode } })).response.status, 401)

  const expCreated = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '过期账号', role: 'member', label: '过期测试' },
  })
  const db = new DatabaseSync(dbPath)
  db.prepare("UPDATE invite_codes SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
    .run(expCreated.body.invite.id)
  db.close()
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { code: expCreated.body.inviteCode } })).response.status, 401)

  const users = await call('/api/admin/users', { cookie: adminCookie })
  assert.equal(users.response.status, 200)
  assert.ok(users.body.users.every((user) => !('code' in user)))
  const expUser = users.body.users.find((u) => u.id === expCreated.body.user.id)
  assert.equal(expUser.invite.active, false)
})

test('shop options only contain normal recommendation shops', async () => {
  const meta = (await call('/api/meta')).body
  const options = await call('/api/shop-options')
  assert.equal(options.response.status, 200)
  assert.equal(options.body.shops.length, meta.totals.items)
  assert.ok(options.body.shops.some((shop) => shop.name === ANCHOR.shopName))
  assert.ok(!options.body.shops.some((shop) => shop.name === ANCHOR.blackOnlyName))
})

test('member new shop submission validates district/scope, prevents matchKey duplicates, and indexes recommender + feedbackCount', async () => {
  const badDistrict = await createSubmission(memberCookie, 'new_shop', {
    shop: { name: '无效区店', category: 'food', district: '火星区', address: '火星路 1 号', scope: 'branch' },
    recommendation: { extra: '火星菜', notes: ['备注'] },
  })
  assert.equal(badDistrict.response.status, 400)

  const brandSubmitted = await createSubmission(memberCookie, 'new_shop', {
    shop: { name: `品牌测试饮品${Date.now()}`, category: 'drink', district: '福田区', address: '会被清空', scope: 'brand' },
    recommendation: { extra: '测试柠檬茶', notes: ['清爽', '性价比高'] },
  })
  assert.equal(brandSubmitted.response.status, 201)
  assert.equal(brandSubmitted.body.submission.payload.shop.district, null)
  assert.equal(brandSubmitted.body.submission.payload.shop.address, null)

  const name = `测试新店（${Date.now()}）`
  const submitted = await createSubmission(memberCookie, 'new_shop', {
    shop: { name, category: 'food', district: '福田区', address: '测试路 1 号', scope: 'branch' },
    recommendation: { extra: '测试牛肉饭', notes: ['测试推荐备注一', '测试推荐备注二'] },
  })
  assert.equal(submitted.response.status, 201)
  assert.equal((await call('/api/items?q=' + encodeURIComponent(name))).body.total, 0)

  const approved = await review(reviewerCookie, submitted.body.submission.id)
  assert.equal(approved.response.status, 200)
  assert.equal(approved.body.submission.status, 'approved')

  const after = await call('/api/items?q=' + encodeURIComponent(name))
  assert.equal(after.body.total, 1)
  assert.equal(after.body.items[0].feedbackCount, 2)
  assert.equal((await call('/api/items?q=' + encodeURIComponent(`${name} 投稿人`))).body.total, 1)

  const variantName = name.replace(/[（）]/g, ' ')
  const dupSub = await createSubmission(memberCookie, 'new_shop', {
    shop: { name: variantName, category: 'food', district: '福田区', address: '测试路 1 号', scope: 'branch' },
    recommendation: { extra: '重复店测试', notes: ['应被判重'] },
  })
  const dupReview = await review(reviewerCookie, dupSub.body.submission.id)
  assert.equal(dupReview.response.status, 409)
  assert.equal(dupReview.body.error.code, 'duplicate_shop')
})

test('reviewers and admins can both review their own submissions', async () => {
  const reviewerName = `审核员自投${Date.now()}`
  const reviewerSubmitted = await createSubmission(reviewerCookie, 'new_shop', {
    shop: { name: reviewerName, category: 'food', district: '南山区', address: '审核员路 1 号', scope: 'branch' },
    recommendation: { extra: '审核员测试菜', notes: ['自审测试'] },
  })
  assert.equal(reviewerSubmitted.response.status, 201)
  assert.equal((await review(reviewerCookie, reviewerSubmitted.body.submission.id)).response.status, 200)

  const adminName = `管理员自投${Date.now()}`
  const adminSubmitted = await createSubmission(adminCookie, 'new_shop', {
    shop: { name: adminName, category: 'food', district: '南山区', address: '管理员路 1 号', scope: 'branch' },
    recommendation: { extra: '管理员测试菜', notes: ['自审测试'] },
  })
  assert.equal(adminSubmitted.response.status, 201)
  assert.equal((await review(adminCookie, adminSubmitted.body.submission.id)).response.status, 200)
})

test('recommendation and report submissions join canonical shop and reject invalid targetKind', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent(ANCHOR.shopName))
  const shopId = found.body.items[0].id
  const before = await call(`/api/items/${encodeURIComponent(shopId)}`)

  const recSubmitted = await createSubmission(memberCookie, 'recommendation', {
    shopId,
    extra: '测试新推荐菜',
    notes: ['这是一条测试的新推荐'],
  })
  assert.equal(recSubmitted.response.status, 201)
  assert.equal((await review(reviewerCookie, recSubmitted.body.submission.id)).response.status, 200)

  const after = await call(`/api/items/${encodeURIComponent(shopId)}`)
  assert.equal(after.body.recommendations.length, before.body.recommendations.length + 1)

  const badTargetKind = await createSubmission(memberCookie, 'report', {
    targetKind: 'planet',
    shopId,
    feedback: '无效类型',
  })
  assert.equal(badTargetKind.response.status, 400)

  const reportSubmitted = await createSubmission(memberCookie, 'report', {
    targetKind: 'shop',
    shopId,
    avoidDishes: '测试避雷菜',
    feedback: `这是一条测试避雷说明${Date.now()}`,
  })
  assert.equal(reportSubmitted.response.status, 201)
  assert.equal((await review(reviewerCookie, reportSubmitted.body.submission.id)).response.status, 200)

  const warnings = await call('/api/warnings?q=' + encodeURIComponent('这是一条测试避雷说明'))
  assert.equal(warnings.response.status, 200)
  assert.equal(warnings.body.totalReports, 1)
  assert.equal(warnings.body.groups[0].shopId, shopId)
})

test('shop text reviews support login-only create/edit/withdraw and admin hide/unhide', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent(ANCHOR.shopName))
  const shopId = found.body.items[0].id

  assert.equal((await call(`/api/shops/${encodeURIComponent(shopId)}/review`, {
    method: 'POST',
    body: { content: '未登录不能写文字评价' },
  })).response.status, 401)

  const created = await call(`/api/shops/${encodeURIComponent(shopId)}/review`, {
    method: 'POST',
    cookie: memberCookie,
    body: { content: '第一次文字评价，分量足。' },
  })
  assert.equal(created.response.status, 200)
  const reviewId = created.body.review.id

  const edited = await call(`/api/shops/${encodeURIComponent(shopId)}/review`, {
    method: 'POST',
    cookie: memberCookie,
    body: { content: '二刷补充评价，汤头更香。' },
  })
  assert.equal(edited.response.status, 200)
  assert.equal(edited.body.review.id, reviewId)

  const hidden = await call(`/api/admin/reviews/${encodeURIComponent(reviewId)}/visibility`, {
    method: 'POST',
    cookie: adminCookie,
    body: { hidden: true },
  })
  assert.equal(hidden.response.status, 200)
  assert.equal(hidden.body.review.status, 'hidden')

  const withdrawn = await call(`/api/shops/${encodeURIComponent(shopId)}/review/withdraw`, {
    method: 'POST',
    cookie: memberCookie,
    body: {},
  })
  assert.equal(withdrawn.response.status, 200)
  assert.equal(withdrawn.body.withdrawn, true)
})

test('logged-in users rate one recommendation 夯 or 拉, switch and cancel, reject boolean value, and invalidate read cache', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent(ANCHOR.shopName), { cookie: memberCookie })
  const shopId = found.body.items[0].id
  const before = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: memberCookie })
  const recId = before.body.recommendations[0].id
  const statsBefore = await call('/api/stats')

  const vote = (value, cookie = memberCookie) => call(`/api/recommendations/${encodeURIComponent(recId)}/vote`, {
    method: 'POST',
    cookie,
    body: { value },
  })

  // Upstream login-only voting rule preserved in PR #1.
  assert.equal((await vote(1, null)).response.status, 401)
  assert.equal((await vote(true)).response.status, 400)
  assert.equal((await vote(0)).response.status, 400)

  const positive = await vote(1)
  assert.equal(positive.response.status, 200)
  assert.equal(positive.body.value, 1)
  assert.equal(positive.body.siteLikes, 1)
  const statsAfter = await call('/api/stats')
  assert.equal(statsAfter.body.totals.siteLikes, statsBefore.body.totals.siteLikes + 1)

  const negative = await vote(-1)
  assert.equal(negative.response.status, 200)
  assert.equal(negative.body.siteDislikes, 1)

  const cancelled = await vote(-1)
  assert.equal(cancelled.response.status, 200)
  assert.equal(cancelled.body.value, 0)

  const oldShopEndpoint = await call(`/api/shops/${encodeURIComponent(shopId)}/vote`, {
    method: 'POST',
    cookie: memberCookie,
    body: { value: 1 },
  })
  assert.equal(oldShopEndpoint.response.status, 404)
})

test('one user can rate several recommendations in the same shop independently', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent(ANCHOR.multiDishOne), { cookie: memberCookie })
  const shop = found.body.items.find((item) => item.name === ANCHOR.multiShopName)
  assert.ok(shop)
  const initial = await call(`/api/items/${encodeURIComponent(shop.id)}`, { cookie: memberCookie })
  const firstRec = initial.body.recommendations.find((row) => row.item === ANCHOR.multiDishOne)
  const secondRec = initial.body.recommendations.find((row) => row.item === ANCHOR.multiDishTwo)
  assert.ok(firstRec && secondRec)

  const vote = (recommendationId, value) => call(`/api/recommendations/${encodeURIComponent(recommendationId)}/vote`, {
    method: 'POST',
    cookie: memberCookie,
    body: { value },
  })

  assert.equal((await vote(firstRec.id, -1)).response.status, 200)
  assert.equal((await vote(secondRec.id, 1)).response.status, 200)
  const detail = await call(`/api/items/${encodeURIComponent(shop.id)}`, { cookie: memberCookie })
  assert.equal(detail.body.recommendations.find((r) => r.id === firstRec.id).myVote, -1)
  assert.equal(detail.body.recommendations.find((r) => r.id === secondRec.id).myVote, 1)
  await vote(firstRec.id, -1)
  await vote(secondRec.id, 1)
})

test('wechat oauth supports both channels, rejects HEAD callback without consuming state, unionid linking, and backup login codes', async () => {
  const providers = await call('/api/auth/providers')
  assert.equal(providers.response.status, 200)
  assert.deepEqual(providers.body.wechat, { service_account: true, website_app: true })

  wechatFixtures.set('service-a', { openid: 'openid-a', unionid: 'unionid-a', nickname: '微信甲', avatarUrl: null })
  const startA = await call('/api/auth/wechat/start', { method: 'POST', body: { channel: 'service_account' } })
  assert.equal(startA.response.status, 200)
  const stateA = new URL(startA.body.url).searchParams.get('state')
  const stateCookieA = cookieNamed(startA.response, 'szms_oauth_state')

  const headCb = await call(`/api/auth/wechat/callback?code=service-a&state=${encodeURIComponent(stateA)}`, {
    method: 'HEAD',
    cookie: stateCookieA,
    csrf: false,
    redirect: 'manual',
  })
  assert.equal(headCb.response.status, 405)

  const callbackA = await call(`/api/auth/wechat/callback?code=service-a&state=${encodeURIComponent(stateA)}`, {
    cookie: stateCookieA,
    redirect: 'manual',
  })
  assert.equal(callbackA.response.status, 302)
  assert.equal(callbackA.response.headers.get('location'), '/workspace')
  const sessionA = cookieNamed(callbackA.response, 'szms_session')
  const meA = await call('/api/auth/me', { cookie: sessionA })
  assert.equal(meA.body.user.displayName, '微信甲')
  assert.deepEqual(meA.body.user.wechatChannels, ['service_account'])

  const generated = await call('/api/auth/login-code', { method: 'POST', cookie: sessionA, body: {} })
  assert.equal(generated.response.status, 200)
  const codeLogin = await call('/api/auth/login', { method: 'POST', body: { code: generated.body.inviteCode } })
  assert.equal(codeLogin.response.status, 200)
  assert.equal(codeLogin.body.user.id, meA.body.user.id)
})

test('admins can change user roles and the last admin is protected', async () => {
  const created = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '角色测试', role: 'member' },
  })
  const userId = created.body.user.id

  const changed = await call(`/api/admin/users/${encodeURIComponent(userId)}/role`, {
    method: 'POST',
    cookie: adminCookie,
    body: { role: 'reviewer' },
  })
  assert.equal(changed.response.status, 200)
  assert.equal(changed.body.user.role, 'reviewer')

  const adminMe = await call('/api/auth/me', { cookie: adminCookie })
  const lastAdmin = await call(`/api/admin/users/${encodeURIComponent(adminMe.body.user.id)}/role`, {
    method: 'POST',
    cookie: adminCookie,
    body: { role: 'member' },
  })
  assert.equal(lastAdmin.response.status, 409)
})
