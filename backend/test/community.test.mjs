import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../../database/scripts/build-v2.mjs'
import { createCommunityStore } from '../src/community.mjs'
import { createServer } from '../src/server.mjs'

const sourcePath = fileURLToPath(new URL('../../database/source/sheet-data.json', import.meta.url))
const frontendDir = fileURLToPath(new URL('../../frontend', import.meta.url))

let server
let baseUrl
let tmpDir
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
  const dbPath = join(tmpDir, 'test.sqlite')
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

async function call(path, { method = 'GET', body, cookie, csrf = method !== 'GET', redirect = 'follow' } = {}) {
  const headers = {}
  if (cookie) headers.cookie = cookie
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (csrf) headers['x-szms-csrf'] = '1'
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect,
  })
  const type = response.headers.get('content-type') ?? ''
  const parsed = type.includes('application/json') ? await response.json() : await response.text()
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

test('invite-code login, me and logout', async () => {
  const anonymous = await call('/api/auth/me')
  assert.equal(anonymous.response.status, 200)
  assert.equal(anonymous.body.user, null)

  const me = await call('/api/auth/me', { cookie: adminCookie })
  assert.equal(me.body.user.displayName, '管理员')
  assert.equal(me.body.user.role, 'admin')

  const bad = await call('/api/auth/login', { method: 'POST', body: { code: 'not-a-code' } })
  assert.equal(bad.response.status, 401)

  const noCsrf = await call('/api/auth/login', { method: 'POST', body: { code: adminCode }, csrf: false })
  assert.equal(noCsrf.response.status, 403)

  const loggedOut = await call('/api/auth/logout', { method: 'POST', cookie: memberCookie })
  assert.equal(loggedOut.response.status, 200)
  const afterLogout = await call('/api/auth/me', { cookie: memberCookie })
  assert.equal(afterLogout.body.user, null)
  memberCookie = await login(memberCode)
})

test('logged-in users can leave one text review per shop, edit it, withdraw it, and admins can hide it', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent('潮汕食代168'), { cookie: memberCookie })
  const shopId = found.body.items[0].id
  const reviewPath = `/api/shops/${encodeURIComponent(shopId)}/review`
  const detailPath = `/api/items/${encodeURIComponent(shopId)}`

  const before = await call(detailPath, { cookie: memberCookie })
  assert.deepEqual(before.body.reviews, [])
  assert.equal(before.body.myReview, null)

  const anonymous = await call(reviewPath, { method: 'POST', body: { content: '匿名评价' } })
  assert.equal(anonymous.response.status, 401)

  const invalid = await call(reviewPath, { method: 'POST', cookie: memberCookie, body: { content: '   ' } })
  assert.equal(invalid.response.status, 400)
  const tooLong = await call(reviewPath, { method: 'POST', cookie: memberCookie, body: { content: '啊'.repeat(1001) } })
  assert.equal(tooLong.response.status, 400)

  const created = await call(reviewPath, { method: 'POST', cookie: memberCookie, body: { content: '锅气很足，值得再来。' } })
  assert.equal(created.response.status, 200)
  assert.equal(created.body.review.content, '锅气很足，值得再来。')
  assert.equal(created.body.review.status, 'visible')
  const reviewId = created.body.review.id

  const publicDetail = await call(detailPath)
  assert.equal(publicDetail.body.reviews.length, 1)
  assert.equal(publicDetail.body.reviews[0].id, reviewId)
  assert.equal(publicDetail.body.reviews[0].userName, '投稿人')
  assert.equal(publicDetail.body.myReview, null)

  const ownDetail = await call(detailPath, { cookie: memberCookie })
  assert.equal(ownDetail.body.myReview.id, reviewId)

  const edited = await call(reviewPath, { method: 'POST', cookie: memberCookie, body: { content: '更新后的评价，还是很好。' } })
  assert.equal(edited.response.status, 200)
  assert.equal(edited.body.review.id, reviewId)
  const afterEdit = await call(detailPath)
  assert.equal(afterEdit.body.reviews.length, 1)
  assert.equal(afterEdit.body.reviews[0].content, '更新后的评价，还是很好。')

  const reviewerList = await call('/api/admin/reviews', { cookie: reviewerCookie })
  assert.equal(reviewerList.response.status, 403)
  const adminList = await call('/api/admin/reviews', { cookie: adminCookie })
  assert.equal(adminList.response.status, 200)
  assert.ok(adminList.body.reviews.some((review) => review.id === reviewId))

  const hide = await call(`/api/admin/reviews/${encodeURIComponent(reviewId)}/visibility`, {
    method: 'POST',
    cookie: adminCookie,
    body: { hidden: true },
  })
  assert.equal(hide.response.status, 200)
  assert.equal(hide.body.review.status, 'hidden')
  const hiddenPublic = await call(detailPath)
  assert.equal(hiddenPublic.body.reviews.length, 0)
  const hiddenOwn = await call(detailPath, { cookie: memberCookie })
  assert.equal(hiddenOwn.body.myReview.status, 'hidden')

  const editedHidden = await call(reviewPath, { method: 'POST', cookie: memberCookie, body: { content: '隐藏状态下的修改。' } })
  assert.equal(editedHidden.response.status, 200)
  assert.equal(editedHidden.body.review.status, 'hidden')

  const unhide = await call(`/api/admin/reviews/${encodeURIComponent(reviewId)}/visibility`, {
    method: 'POST',
    cookie: adminCookie,
    body: { hidden: false },
  })
  assert.equal(unhide.response.status, 200)
  assert.equal(unhide.body.review.status, 'visible')

  const withdrawn = await call(`${reviewPath}/withdraw`, { method: 'POST', cookie: memberCookie, body: {} })
  assert.equal(withdrawn.response.status, 200)
  assert.equal(withdrawn.body.withdrawn, true)
  const afterWithdraw = await call(detailPath)
  assert.equal(afterWithdraw.body.reviews.length, 0)
})

test('admin-only user and invite-code creation', async () => {
  const anonymous = await call('/api/admin/users', {
    method: 'POST',
    body: { displayName: '无权限', role: 'member' },
  })
  assert.equal(anonymous.response.status, 401)

  const denied = await call('/api/admin/users', {
    method: 'POST',
    cookie: memberCookie,
    body: { displayName: '无权限', role: 'member' },
  })
  assert.equal(denied.response.status, 403)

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
  assert.equal(me.body.user.role, 'reviewer')

  const users = await call('/api/admin/users', { cookie: adminCookie })
  assert.equal(users.response.status, 200)
  assert.ok(users.body.users.some((user) => user.displayName === '管理员'))
  assert.ok(users.body.users.every((user) => !('code' in user)))

  const targetId = created.body.user.id
  const resetPath = `/api/admin/users/${encodeURIComponent(targetId)}/login-code`
  const anonymousReset = await call(resetPath, { method: 'POST', body: {} })
  assert.equal(anonymousReset.response.status, 401)
  const deniedReset = await call(resetPath, { method: 'POST', cookie: memberCookie, body: {} })
  assert.equal(deniedReset.response.status, 403)
  const reset = await call(resetPath, { method: 'POST', cookie: adminCookie, body: {} })
  assert.equal(reset.response.status, 200)
  assert.equal(reset.body.user.id, targetId)
  assert.ok(reset.body.inviteCode)
  assert.notEqual(reset.body.inviteCode, created.body.inviteCode)

  const oldCodeLogin = await call('/api/auth/login', { method: 'POST', body: { code: created.body.inviteCode } })
  assert.equal(oldCodeLogin.response.status, 401)
  const resetCookie = await login(reset.body.inviteCode)
  const afterReset = await call('/api/auth/me', { cookie: resetCookie })
  assert.equal(afterReset.body.user.displayName, '新审核员')
  const originalSession = await call('/api/auth/me', { cookie: newCookie })
  assert.equal(originalSession.body.user.displayName, '新审核员')

  const refreshed = await call('/api/admin/users', { cookie: adminCookie })
  const resetUser = refreshed.body.users.find((user) => user.id === targetId)
  assert.equal(resetUser.invite.label, '管理员重置登录码')
  assert.equal(resetUser.invite.active, true)
})

test('shop options only contain normal recommendation shops', async () => {
  const options = await call('/api/shop-options')
  assert.equal(options.response.status, 200)
  assert.equal(options.body.shops.length, 262)
  assert.ok(options.body.shops.some((shop) => shop.name === '潮汕食代168'))
  assert.ok(!options.body.shops.some((shop) => shop.name === '阿文螺蛳粉（宝安坪洲店）'))
})

test('member new shop submission stays private until reviewer approves', async () => {
  const name = `测试新店${Date.now()}`
  const submitted = await createSubmission(memberCookie, 'new_shop', {
    shop: { name, category: 'food', district: '福田区', address: '测试路 1 号', scope: 'branch' },
    recommendation: { extra: '测试牛肉饭', notes: ['测试推荐备注'] },
  })
  assert.equal(submitted.response.status, 201)
  assert.equal(submitted.body.submission.status, 'pending')

  const before = await call('/api/items?q=' + encodeURIComponent(name))
  assert.equal(before.body.total, 0)

  const approved = await review(reviewerCookie, submitted.body.submission.id)
  assert.equal(approved.response.status, 200)
  assert.equal(approved.body.submission.status, 'approved')
  assert.ok(approved.body.result.shopId)
  assert.ok(approved.body.result.recommendationId)

  const after = await call('/api/items?q=' + encodeURIComponent(name))
  assert.equal(after.body.total, 1)
  assert.equal(after.body.items[0].name, name)
  assert.equal(after.body.items[0].recommendationCount, 1)
})

test('reviewers and admins can review their own submissions', async () => {
  const reviewerName = `审核员自投${Date.now()}`
  const reviewerSubmitted = await createSubmission(reviewerCookie, 'new_shop', {
    shop: { name: reviewerName, category: 'food', district: '南山区', address: '审核员路 1 号', scope: 'branch' },
    recommendation: { extra: '审核员测试菜', notes: ['自审测试'] },
  })
  assert.equal(reviewerSubmitted.response.status, 201)
  const approvedByReviewer = await review(reviewerCookie, reviewerSubmitted.body.submission.id)
  assert.equal(approvedByReviewer.response.status, 200)
  assert.equal(approvedByReviewer.body.submission.status, 'approved')

  const adminName = `管理员自投${Date.now()}`
  const adminSubmitted = await createSubmission(adminCookie, 'new_shop', {
    shop: { name: adminName, category: 'food', district: '南山区', address: '管理员路 1 号', scope: 'branch' },
    recommendation: { extra: '管理员测试菜', notes: ['自审测试'] },
  })
  assert.equal(adminSubmitted.response.status, 201)
  const approved = await review(adminCookie, adminSubmitted.body.submission.id)
  assert.equal(approved.response.status, 200)
  assert.equal(approved.body.submission.status, 'approved')
})

test('recommendation and report submissions join the right canonical shop', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent('潮汕食代168'))
  const shopId = found.body.items[0].id
  const before = await call(`/api/items/${encodeURIComponent(shopId)}`)

  const recSubmitted = await createSubmission(memberCookie, 'recommendation', {
    shopId,
    extra: '测试新推荐菜',
    notes: ['这是一条测试的新推荐'],
  })
  assert.equal(recSubmitted.response.status, 201)
  const recApproved = await review(reviewerCookie, recSubmitted.body.submission.id)
  assert.equal(recApproved.response.status, 200)
  assert.ok(recApproved.body.result.recommendationId)

  const after = await call(`/api/items/${encodeURIComponent(shopId)}`)
  assert.equal(after.body.recommendations.length, before.body.recommendations.length + 1)
  assert.ok(after.body.recommendations.some((rec) => rec.recommender === '投稿人'))

  const reportPayload = {
    targetKind: 'shop',
    shopId,
    avoidDishes: '测试避雷菜',
    feedback: `这是一条测试避雷说明${Date.now()}`,
  }
  const reportSubmitted = await createSubmission(memberCookie, 'report', reportPayload)
  assert.equal(reportSubmitted.response.status, 201)
  const reportApproved = await review(reviewerCookie, reportSubmitted.body.submission.id)
  assert.equal(reportApproved.response.status, 200)
  assert.ok(reportApproved.body.result.reportId)

  const warnings = await call('/api/warnings?q=' + encodeURIComponent('这是一条测试避雷说明'))
  assert.equal(warnings.response.status, 200)
  assert.equal(warnings.body.totalReports, 1)
  assert.equal(warnings.body.groups[0].shopId, shopId)
})

test('member submissions are listed for the owner, and review needs a reviewer', async () => {
  const submitted = await createSubmission(memberCookie, 'new_shop', {
    shop: { name: `待审列表店${Date.now()}`, category: 'food', district: '福田区', address: '列表路 1 号', scope: 'branch' },
    recommendation: { extra: '列表菜', notes: ['列表测试'] },
  })
  assert.equal(submitted.response.status, 201)

  const mine = await call('/api/submissions', { cookie: memberCookie })
  assert.equal(mine.response.status, 200)
  assert.ok(mine.body.submissions.some((row) => row.id === submitted.body.submission.id))

  const denied = await review(memberCookie, submitted.body.submission.id)
  assert.equal(denied.response.status, 403)

  const reviewerList = await call('/api/submissions?status=pending', { cookie: reviewerCookie })
  assert.equal(reviewerList.response.status, 200)
  assert.ok(reviewerList.body.submissions.some((row) => row.id === submitted.body.submission.id))
})

test('logged-in users rate one recommendation 夯 or 拉, switch and cancel', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent('潮汕食代168'), { cookie: memberCookie })
  const shopId = found.body.items[0].id
  const before = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: memberCookie })
  assert.ok(before.body.recommendations.length >= 1)
  const recId = before.body.recommendations[0].id
  assert.equal(before.body.recommendations[0].myVote, 0)
  assert.equal(before.body.item.siteLikes, 0)
  assert.equal(before.body.item.siteDislikes, 0)
  const statsBefore = await call('/api/stats')
  const vote = (value, cookie = memberCookie) => call(`/api/recommendations/${encodeURIComponent(recId)}/vote`, {
    method: 'POST',
    cookie,
    body: { value },
  })

  const anonymous = await vote(1, null)
  assert.equal(anonymous.response.status, 401)

  const positive = await vote(1)
  assert.equal(positive.response.status, 200)
  assert.equal(positive.body.recommendationId, recId)
  assert.equal(positive.body.value, 1)
  assert.equal(positive.body.liked, true)
  assert.equal(positive.body.disliked, false)
  assert.equal(positive.body.siteLikes, 1)
  assert.equal(positive.body.siteDislikes, 0)
  assert.equal(positive.body.shopSiteLikes, 1)
  const statsAfter = await call('/api/stats')
  assert.equal(statsAfter.body.totals.siteLikes, statsBefore.body.totals.siteLikes + 1)

  const detail = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: memberCookie })
  assert.equal(detail.body.recommendations[0].myVote, 1)
  assert.equal(detail.body.recommendations[0].siteLikes, 1)
  assert.equal(detail.body.item.siteLikes, 1)

  const anonymousDetail = await call(`/api/items/${encodeURIComponent(shopId)}`)
  assert.equal(anonymousDetail.body.recommendations[0].myVote, 0)
  assert.equal(anonymousDetail.body.recommendations[0].siteLikes, 1)

  const negative = await vote(-1)
  assert.equal(negative.response.status, 200)
  assert.equal(negative.body.value, -1)
  assert.equal(negative.body.liked, false)
  assert.equal(negative.body.disliked, true)
  assert.equal(negative.body.siteLikes, 0)
  assert.equal(negative.body.siteDislikes, 1)

  const cancelled = await vote(-1)
  assert.equal(cancelled.response.status, 200)
  assert.equal(cancelled.body.value, 0)
  assert.equal(cancelled.body.liked, false)
  assert.equal(cancelled.body.disliked, false)
  assert.equal(cancelled.body.siteLikes, 0)
  assert.equal(cancelled.body.siteDislikes, 0)

  const invalid = await vote(0)
  assert.equal(invalid.response.status, 400)
  const missing = await call('/api/recommendations/not-a-real-recommendation/vote', {
    method: 'POST',
    cookie: memberCookie,
    body: { value: 1 },
  })
  assert.equal(missing.response.status, 404)
  const oldShopEndpoint = await call(`/api/shops/${encodeURIComponent(shopId)}/vote`, {
    method: 'POST',
    cookie: memberCookie,
    body: { value: 1 },
  })
  assert.equal(oldShopEndpoint.response.status, 404)
})

test('one user can rate several recommendations in the same shop independently', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent('葡萄冰萃美式'), { cookie: memberCookie })
  const shop = found.body.items.find((item) => item.name === '瑞幸咖啡')
  assert.ok(shop)
  const initial = await call(`/api/items/${encodeURIComponent(shop.id)}`, { cookie: memberCookie })
  const grape = initial.body.recommendations.find((row) => row.item === '葡萄冰萃美式')
  const latte = initial.body.recommendations.find((row) => row.item === '茉莉花香拿铁')
  const butter = initial.body.recommendations.find((row) => row.item === '小黄油美式')
  assert.ok(grape && latte && butter)
  assert.equal(initial.body.item.siteLikes, 0)
  assert.equal(initial.body.item.siteDislikes, 0)
  assert.ok(initial.body.recommendations.every((row) => row.myVote === 0 && row.siteLikes === 0 && row.siteDislikes === 0))

  const vote = (recommendationId, value) => call(`/api/recommendations/${encodeURIComponent(recommendationId)}/vote`, {
    method: 'POST',
    cookie: memberCookie,
    body: { value },
  })

  const grapeVote = await vote(grape.id, -1)
  assert.equal(grapeVote.response.status, 200)
  assert.equal(grapeVote.body.recommendationId, grape.id)
  assert.equal(grapeVote.body.value, -1)
  assert.equal(grapeVote.body.siteDislikes, 1)
  assert.equal(grapeVote.body.shopSiteLikes, 0)
  assert.equal(grapeVote.body.shopSiteDislikes, 1)

  const latteVote = await vote(latte.id, 1)
  assert.equal(latteVote.response.status, 200)
  assert.equal(latteVote.body.recommendationId, latte.id)
  assert.equal(latteVote.body.value, 1)
  assert.equal(latteVote.body.siteLikes, 1)
  assert.equal(latteVote.body.shopSiteLikes, 1)
  assert.equal(latteVote.body.shopSiteDislikes, 1)

  const detail = await call(`/api/items/${encodeURIComponent(shop.id)}`, { cookie: memberCookie })
  const afterDetail = detail.body.recommendations
  assert.equal(afterDetail.find((row) => row.id === grape.id).myVote, -1)
  assert.equal(afterDetail.find((row) => row.id === latte.id).myVote, 1)
  assert.equal(afterDetail.find((row) => row.id === butter.id).myVote, 0)
  assert.equal(afterDetail.find((row) => row.id === grape.id).siteDislikes, 1)
  assert.equal(afterDetail.find((row) => row.id === latte.id).siteLikes, 1)
  assert.equal(detail.body.item.siteLikes, 1)
  assert.equal(detail.body.item.siteDislikes, 1)

  const listed = await call('/api/items?q=' + encodeURIComponent('葡萄冰萃美式'), { cookie: memberCookie })
  const listedShop = listed.body.items.find((item) => item.id === shop.id)
  assert.equal(listedShop.recommendations.find((row) => row.id === grape.id).siteDislikes, 1)
  assert.equal(listedShop.recommendations.find((row) => row.id === latte.id).siteLikes, 1)

  // Switching a dish's vote keeps the other dish's vote untouched.
  const switched = await vote(grape.id, 1)
  assert.equal(switched.response.status, 200)
  assert.equal(switched.body.value, 1)
  assert.equal(switched.body.siteLikes, 1)
  assert.equal(switched.body.siteDislikes, 0)
  assert.equal(switched.body.shopSiteLikes, 2)

  const cancelled = await vote(latte.id, 1)
  assert.equal(cancelled.response.status, 200)
  assert.equal(cancelled.body.value, 0)
  assert.equal(cancelled.body.siteLikes, 0)
  assert.equal(cancelled.body.shopSiteLikes, 1)
  assert.equal(cancelled.body.shopSiteDislikes, 0)

  const finalDetail = await call(`/api/items/${encodeURIComponent(shop.id)}`, { cookie: memberCookie })
  assert.equal(finalDetail.body.recommendations.find((row) => row.id === grape.id).myVote, 1)
  assert.equal(finalDetail.body.recommendations.find((row) => row.id === latte.id).myVote, 0)
  assert.equal(finalDetail.body.item.siteLikes, 1)
  assert.equal(finalDetail.body.item.siteDislikes, 0)
})

test('wechat oauth supports both channels, auto-registers members, claims pre-created roles, binds accounts, and only issues backup codes on request', async () => {
  const providers = await call('/api/auth/providers')
  assert.equal(providers.response.status, 200)
  assert.deepEqual(providers.body.wechat, { service_account: true, website_app: true })

  wechatFixtures.set('service-a', { openid: 'openid-a', unionid: 'unionid-a', nickname: '微信甲', avatarUrl: null })
  const startA = await call('/api/auth/wechat/start', { method: 'POST', body: { channel: 'service_account' } })
  assert.equal(startA.response.status, 200)
  assert.ok(startA.body.url.startsWith('https://wechat.example/authorize?'))
  const stateA = new URL(startA.body.url).searchParams.get('state')
  const stateCookieA = cookieNamed(startA.response, 'szms_oauth_state')
  assert.ok(stateA)
  assert.ok(stateCookieA)

  const callbackA = await call(`/api/auth/wechat/callback?code=service-a&state=${encodeURIComponent(stateA)}`, {
    cookie: stateCookieA,
    redirect: 'manual',
  })
  assert.equal(callbackA.response.status, 302)
  assert.equal(callbackA.response.headers.get('location'), '/workspace')
  const sessionA = cookieNamed(callbackA.response, 'szms_session')
  const meA = await call('/api/auth/me', { cookie: sessionA })
  assert.equal(meA.body.user.displayName, '微信甲')
  assert.equal(meA.body.user.role, 'member')
  assert.deepEqual(meA.body.user.wechatChannels, ['service_account'])
  assert.equal(meA.body.user.hasLoginCode, false)
  const wechatMemberId = meA.body.user.id

  wechatFixtures.set('website-a', { openid: 'openid-a-web', unionid: 'unionid-a', nickname: '微信甲', avatarUrl: null })
  const startB = await call('/api/auth/wechat/start', { method: 'POST', body: { channel: 'website_app' } })
  const stateB = new URL(startB.body.url).searchParams.get('state')
  const callbackB = await call(`/api/auth/wechat/callback?code=website-a&state=${encodeURIComponent(stateB)}`, {
    cookie: cookieNamed(startB.response, 'szms_oauth_state'),
    redirect: 'manual',
  })
  assert.equal(callbackB.response.status, 302)
  const sessionB = cookieNamed(callbackB.response, 'szms_session')
  const meB = await call('/api/auth/me', { cookie: sessionB })
  assert.equal(meB.body.user.id, wechatMemberId)
  assert.deepEqual(meB.body.user.wechatChannels.sort(), ['service_account', 'website_app'])

  const generated = await call('/api/auth/login-code', { method: 'POST', cookie: sessionA, body: {} })
  assert.equal(generated.response.status, 200)
  assert.ok(generated.body.inviteCode)
  const codeLogin = await call('/api/auth/login', { method: 'POST', body: { code: generated.body.inviteCode } })
  assert.equal(codeLogin.response.status, 200)
  assert.equal(codeLogin.body.user.id, wechatMemberId)
  const meAfterCode = await call('/api/auth/me', { cookie: codeLogin.response.headers.getSetCookie?.().length ? cookieNamed(codeLogin.response, 'szms_session') : sessionA })
  assert.equal(meAfterCode.body.user.hasLoginCode, true)

  wechatFixtures.set('service-b', { openid: 'openid-b', unionid: 'unionid-b', nickname: '微信乙', avatarUrl: null })
  const precreated = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '预建审核员', role: 'reviewer', label: '微信角色测试' },
  })
  assert.equal(precreated.response.status, 201)
  const startC = await call('/api/auth/wechat/start', {
    method: 'POST',
    body: { channel: 'service_account', inviteCode: precreated.body.inviteCode },
  })
  assert.equal(startC.response.status, 200)
  const stateC = new URL(startC.body.url).searchParams.get('state')
  const callbackC = await call(`/api/auth/wechat/callback?code=service-b&state=${encodeURIComponent(stateC)}`, {
    cookie: cookieNamed(startC.response, 'szms_oauth_state'),
    redirect: 'manual',
  })
  assert.equal(callbackC.response.status, 302)
  const sessionC = cookieNamed(callbackC.response, 'szms_session')
  const meC = await call('/api/auth/me', { cookie: sessionC })
  assert.equal(meC.body.user.id, precreated.body.user.id)
  assert.equal(meC.body.user.role, 'reviewer')
  const codeStillWorks = await call('/api/auth/login', { method: 'POST', body: { code: precreated.body.inviteCode } })
  assert.equal(codeStillWorks.response.status, 200)
  assert.equal(codeStillWorks.body.user.id, precreated.body.user.id)

  const invalidInvite = await call('/api/auth/wechat/start', {
    method: 'POST',
    body: { channel: 'service_account', inviteCode: 'not-a-real-invite' },
  })
  assert.equal(invalidInvite.response.status, 400)

  wechatFixtures.set('service-bind', { openid: 'openid-bind', unionid: 'unionid-bind', nickname: '绑定用户', avatarUrl: null })
  const bindUser = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '待绑定账号', role: 'member' },
  })
  const bindCodeLogin = await call('/api/auth/login', { method: 'POST', body: { code: bindUser.body.inviteCode } })
  const bindSession = cookieNamed(bindCodeLogin.response, 'szms_session')
  const bindStart = await call('/api/auth/wechat/start', {
    method: 'POST',
    cookie: bindSession,
    body: { channel: 'service_account', mode: 'bind' },
  })
  assert.equal(bindStart.response.status, 200)
  const bindState = new URL(bindStart.body.url).searchParams.get('state')
  const bindCallback = await call(`/api/auth/wechat/callback?code=service-bind&state=${encodeURIComponent(bindState)}`, {
    cookie: `${bindSession}; ${cookieNamed(bindStart.response, 'szms_oauth_state')}`,
    redirect: 'manual',
  })
  assert.equal(bindCallback.response.status, 302)
  const boundMe = await call('/api/auth/me', { cookie: bindSession })
  assert.equal(boundMe.body.user.id, bindUser.body.user.id)
  assert.deepEqual(boundMe.body.user.wechatChannels, ['service_account'])
})

test('admins can change user roles, the last admin is protected, and backup login codes rotate explicitly', async () => {
  const created = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '角色测试', role: 'member' },
  })
  assert.equal(created.response.status, 201)
  const userId = created.body.user.id
  const oldCode = created.body.inviteCode

  const changed = await call(`/api/admin/users/${encodeURIComponent(userId)}/role`, {
    method: 'POST',
    cookie: adminCookie,
    body: { role: 'reviewer' },
  })
  assert.equal(changed.response.status, 200)
  assert.equal(changed.body.user.role, 'reviewer')

  const denied = await call(`/api/admin/users/${encodeURIComponent(userId)}/role`, {
    method: 'POST',
    cookie: reviewerCookie,
    body: { role: 'admin' },
  })
  assert.equal(denied.response.status, 403)

  const adminMe = await call('/api/auth/me', { cookie: adminCookie })
  const lastAdmin = await call(`/api/admin/users/${encodeURIComponent(adminMe.body.user.id)}/role`, {
    method: 'POST',
    cookie: adminCookie,
    body: { role: 'member' },
  })
  assert.equal(lastAdmin.response.status, 409)

  const codeLogin = await call('/api/auth/login', { method: 'POST', body: { code: oldCode } })
  const userSession = cookieNamed(codeLogin.response, 'szms_session')
  const me = await call('/api/auth/me', { cookie: userSession })
  assert.equal(me.body.user.role, 'reviewer')
  assert.equal(me.body.user.hasLoginCode, true)

  const rotated = await call('/api/auth/login-code', { method: 'POST', cookie: userSession, body: {} })
  assert.equal(rotated.response.status, 200)
  assert.ok(rotated.body.inviteCode)
  const oldLogin = await call('/api/auth/login', { method: 'POST', body: { code: oldCode } })
  assert.equal(oldLogin.response.status, 401)
  const newLogin = await call('/api/auth/login', { method: 'POST', body: { code: rotated.body.inviteCode } })
  assert.equal(newLogin.response.status, 200)
  assert.equal(newLogin.body.user.id, userId)
})
