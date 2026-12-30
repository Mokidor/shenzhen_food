/**
 * Writable community/auth store for the v2 database.
 *
 * The read repository stays read-only. This module owns accounts, invite-code
 * sessions and the submission/review workflow. Every state-changing operation
 * uses a SQLite transaction and keeps review decisions in moderation_log.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const ROLES = new Set(['member', 'reviewer', 'admin'])
const WECHAT_CHANNELS = new Set(['service_account', 'website_app'])
const CATEGORIES = new Set(['food', 'drink', 'snack', 'entertainment'])
const REPORT_TARGETS = new Set(['shop', 'brand', 'area'])
const SESSION_DAYS = 30

function nowIso() {
  return new Date().toISOString()
}

function hashSecret(value) {
  return createHash('sha256').update(value).digest('hex')
}

function newCode() {
  return `szms-${randomBytes(24).toString('base64url')}`
}

function newToken() {
  return randomBytes(32).toString('base64url')
}

function newId(prefix) {
  return `${prefix}-${randomUUID()}`
}

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

function cleanText(value, max = 4000) {
  const text = String(value ?? '').trim()
  return text ? text.slice(0, max) : null
}

function requiredText(value, message) {
  const text = cleanText(value)
  if (!text) fail(400, 'invalid_payload', message)
  return text
}

function stringList(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => cleanText(entry)).filter(Boolean)
  }
  if (typeof value === 'string') {
    return value.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean)
  }
  return []
}

function fail(status, code, message) {
  const error = new Error(message)
  error.status = status
  error.code = code
  throw error
}

function publicUser(row) {
  if (!row) return null
  return {
    id: row.id,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
  }
}

function parsePayload(row) {
  try {
    return JSON.parse(row.payload)
  } catch {
    return {}
  }
}

function reviewFromRow(row) {
  return {
    id: row.id,
    shopId: row.shop_id,
    userId: row.user_id,
    userName: row.user_name || null,
    content: row.content,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hiddenAt: row.hidden_at || null,
  }
}

function submissionFromRow(row) {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    submitterId: row.submitter_user_id,
    submitterName: row.submitter_name || null,
    targetShopId: row.target_shop_id || null,
    payload: parsePayload(row),
    createdAt: row.created_at,
    reviewerId: row.reviewer_user_id || null,
    reviewerName: row.reviewer_name || null,
    reviewedAt: row.reviewed_at || null,
    decisionNote: row.decision_note || null,
    result: {
      shopId: row.result_shop_id || null,
      recommendationId: row.result_recommendation_id || null,
      reportId: row.result_report_id || null,
    },
  }
}

function normalizeRecommendationInput(input, category) {
  const extra = cleanText(input?.extra ?? input?.item ?? input?.dishes)
  return {
    extra,
    item: category === 'drink' || category === 'snack' ? extra : null,
    dishes: category === 'food' || category === 'entertainment' ? extra : null,
    price: cleanText(input?.price, 120),
    notes: stringList(input?.notes),
    goodNotes: stringList(input?.goodNotes),
    badNotes: stringList(input?.badNotes),
    extraNotes: stringList(input?.extraNotes),
  }
}

function hasRecommendationContent(rec) {
  return Boolean(
    rec.extra
      || rec.notes.length
      || rec.goodNotes.length
      || rec.badNotes.length
      || rec.extraNotes.length,
  )
}

function searchTextForRecommendation(rec) {
  return normalizeText([
    rec.extra,
    rec.price,
    ...rec.notes,
    ...rec.goodNotes,
    ...rec.badNotes,
    ...rec.extraNotes,
  ].filter(Boolean).join(' | '))
}

/**
 * @param {string} dbPath
 */
export function createCommunityStore(dbPath) {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')

  const statementCache = new Map()
  const MAX_CACHED_STATEMENTS = 256
  const prepare = (sql) => {
    const cached = statementCache.get(sql)
    if (cached) return cached
    const statement = db.prepare(sql)
    if (statementCache.size >= MAX_CACHED_STATEMENTS) {
      statementCache.delete(statementCache.keys().next().value)
    }
    statementCache.set(sql, statement)
    return statement
  }

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      db.exec('COMMIT')
      return value
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  function userRow(id) {
    return prepare(`
      SELECT id, display_name, role, status FROM users WHERE id = ?
    `).get(id)
  }

  function issueSession(userId, now = nowIso()) {
    const token = newToken()
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString()
    prepare(`
      INSERT INTO sessions(id, token_hash, user_id, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(newId('session'), hashSecret(token), userId, now, expiresAt)
    return { token, expiresAt }
  }

  function wechatChannelsForUser(userId) {
    return prepare(`
      SELECT channel FROM auth_identities
      WHERE user_id = ? AND provider = 'wechat'
      ORDER BY channel
    `).all(userId).map((row) => row.channel)
  }

  function hasActiveLoginCode(userId) {
    const rows = prepare(`
      SELECT expires_at FROM invite_codes
      WHERE user_id = ? AND revoked_at IS NULL
    `).all(userId)
    return rows.some((row) => !row.expires_at || Date.parse(row.expires_at) > Date.now())
  }

  function sessionUser(row) {
    return {
      ...publicUser(row),
      wechatChannels: wechatChannelsForUser(row.id),
      hasLoginCode: hasActiveLoginCode(row.id),
    }
  }

  function activeInviteByCode(codeInput) {
    const code = String(codeInput ?? '').trim()
    if (!code) return null
    const row = prepare(`
      SELECT ic.id AS invite_id, ic.expires_at AS invite_expires_at, ic.revoked_at AS invite_revoked_at,
             ic.user_id, u.display_name, u.role, u.status
      FROM invite_codes ic
      JOIN users u ON u.id = ic.user_id
      WHERE ic.code_hash = ? AND ic.revoked_at IS NULL
      LIMIT 1
    `).get(hashSecret(code))
    if (!row) return null
    if (row.invite_expires_at && Date.parse(row.invite_expires_at) <= Date.now()) return null
    if (row.status !== 'active') return null
    return row
  }

  function activeInviteById(inviteId) {
    return prepare(`
      SELECT ic.id AS invite_id, ic.expires_at AS invite_expires_at, ic.revoked_at AS invite_revoked_at,
             ic.user_id, u.display_name, u.role, u.status
      FROM invite_codes ic
      JOIN users u ON u.id = ic.user_id
      WHERE ic.id = ? AND ic.revoked_at IS NULL
      LIMIT 1
    `).get(inviteId) ?? null
  }

  function userWithInviteRow(id) {
    const row = prepare(`
      SELECT id, display_name, role, status, created_at FROM users WHERE id = ?
    `).get(id)
    if (!row) return null
    const invite = prepare(`
      SELECT id, label, expires_at, revoked_at, last_used_at, created_at
      FROM invite_codes
      WHERE user_id = ? AND revoked_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1
    `).get(id)
    return {
      ...publicUser(row),
      createdAt: row.created_at,
      invite: invite
        ? {
            id: invite.id,
            label: invite.label,
            expiresAt: invite.expires_at || null,
            lastUsedAt: invite.last_used_at || null,
            createdAt: invite.created_at,
            active: !invite.revoked_at,
          }
        : null,
    }
  }

  function createUserWithCode({
    displayName,
    role = 'member',
    label = '',
    expiresAt = null,
    createdByUserId = null,
  }) {
    const name = requiredText(displayName, '请填写显示名称')
    if (!ROLES.has(role)) fail(400, 'invalid_role', '角色只能是 member、reviewer 或 admin')
    if (expiresAt) {
      const parsed = Date.parse(expiresAt)
      if (Number.isNaN(parsed)) fail(400, 'invalid_expiry', '邀请码过期时间格式无效')
      if (parsed <= Date.now()) fail(400, 'invalid_expiry', '邀请码过期时间必须晚于现在')
    }

    const userId = newId('user')
    const userIdForLog = createdByUserId
    const inviteId = newId('invite')
    const code = newCode()
    const codeHash = hashSecret(code)
    const createdAt = nowIso()
    const expiry = expiresAt ? new Date(expiresAt).toISOString() : null

    transaction(() => {
      prepare(`
        INSERT INTO users(id, display_name, role, status, created_at, updated_at)
        VALUES (?, ?, ?, 'active', ?, ?)
      `).run(userId, name, role, createdAt, createdAt)
      prepare(`
        INSERT INTO invite_codes(
          id, user_id, code_hash, label, expires_at, created_by_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(inviteId, userId, codeHash, cleanText(label, 200) || '', expiry, userIdForLog, createdAt)
      if (userIdForLog) {
        prepare(`
          INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, detail)
          VALUES (?, 'create_user', 'user', ?, ?)
        `).run(userIdForLog, userId, JSON.stringify({ role, label: cleanText(label, 200) || '' }))
      }
    })

    return {
      user: publicUser(userRow(userId)),
      inviteCode: code,
      invite: { id: inviteId, label: cleanText(label, 200) || '', expiresAt: expiry, createdAt },
    }
  }

  function loginWithCode(codeInput) {
    const invite = activeInviteByCode(codeInput)
    if (!invite) return null
    return transaction(() => {
      const now = nowIso()
      prepare('UPDATE invite_codes SET last_used_at = ? WHERE id = ?').run(now, invite.invite_id)
      const session = issueSession(invite.user_id, now)
      const user = sessionUser({
        id: invite.user_id,
        display_name: invite.display_name,
        role: invite.role,
        status: invite.status,
      })
      return { user, token: session.token, expiresAt: session.expiresAt }
    })
  }

  function getSessionUser(tokenInput) {
    const token = String(tokenInput ?? '').trim()
    if (!token) return null
    const row = prepare(`
      SELECT u.id, u.display_name, u.role, u.status, s.expires_at, s.revoked_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
      LIMIT 1
    `).get(hashSecret(token))
    if (!row || row.revoked_at || row.status !== 'active') return null
    if (Date.parse(row.expires_at) <= Date.now()) return null
    return sessionUser(row)
  }

  function revokeSession(tokenInput) {
    const token = String(tokenInput ?? '').trim()
    if (!token) return
    prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
      .run(nowIso(), hashSecret(token))
  }

  function listUsers() {
    const rows = prepare(`
      SELECT id, display_name, role, status, created_at
      FROM users
      ORDER BY created_at ASC, id ASC
    `).all()
    return rows.map((row) => ({
      ...publicUser(row),
      createdAt: row.created_at,
      invite: userWithInviteRow(row.id)?.invite ?? null,
    }))
  }

  function requireActiveUser(userId) {
    const row = userRow(userId)
    if (!row || row.status !== 'active') fail(401, 'unauthenticated', '登录状态已失效，请重新登录')
    return row
  }

  function validateRecommendationPayload(payload, category) {
    const rec = normalizeRecommendationInput(payload, category)
    if (!hasRecommendationContent(rec)) {
      fail(400, 'invalid_payload', '推荐内容至少要填写推荐菜/品名或一条备注')
    }
    return rec
  }

  function validateNewShopPayload(payload) {
    const shopInput = payload?.shop
    if (!shopInput || typeof shopInput !== 'object') fail(400, 'invalid_payload', '缺少店铺信息')
    const name = requiredText(shopInput.name, '请填写店铺名称')
    const category = shopInput.category
    if (!CATEGORIES.has(category)) fail(400, 'invalid_payload', '请选择有效的分类')
    const scope = shopInput.scope === 'brand' ? 'brand' : 'branch'
    if (scope === 'brand' && category !== 'drink' && category !== 'snack') {
      fail(400, 'invalid_payload', '品牌级店铺只适用于饮品或零食')
    }
    const address = scope === 'brand' ? null : cleanText(shopInput.address, 300)
    const rec = validateRecommendationPayload(payload.recommendation, category)
    const shop = {
      name,
      category,
      district: cleanText(shopInput.district, 80),
      address,
      scope,
      brand: scope === 'brand' ? name : cleanText(shopInput.brand, 120),
    }
    return { shop, recommendation: rec }
  }

  function validateRecommendationSubmission(payload) {
    const shopId = requiredText(payload?.shopId, '请选择要补充推荐的店铺')
    const shop = prepare(`
      SELECT s.id, s.name, s.category, s.address, s.normalized_name,
             (SELECT COUNT(*) FROM recommendations r
              WHERE r.shop_id = s.id AND r.status = 'published') AS recommendation_count
      FROM shops s
      WHERE s.id = ? AND s.status = 'active'
    `).get(shopId)
    if (!shop) fail(404, 'shop_not_found', '找不到这家店铺')
    if (shop.recommendation_count <= 0) {
      fail(400, 'invalid_target', '黑榜-only 店铺不能在普通推荐里补充，请从黑榜处理')
    }
    const rec = validateRecommendationPayload(payload, shop.category)
    return { shopId: shop.id, shopName: shop.name, ...rec }
  }

  function validateReportPayload(payload) {
    const targetKind = REPORT_TARGETS.has(payload?.targetKind) ? payload.targetKind : 'shop'
    const avoidDishes = cleanText(payload?.avoidDishes, 1000)
    const feedback = cleanText(payload?.feedback, 4000)
    const extra = cleanText(payload?.extra, 2000)
    const image = cleanText(payload?.image, 800)
    if (!avoidDishes && !feedback && !extra) {
      fail(400, 'invalid_payload', '避雷内容至少要填写避雷菜或一条反馈')
    }

    if (targetKind === 'shop') {
      const shopId = requiredText(payload?.shopId, '请选择被避雷的店铺')
      const shop = prepare(`
        SELECT id, name, normalized_name, address FROM shops
        WHERE id = ? AND status = 'active'
      `).get(shopId)
      if (!shop) fail(404, 'shop_not_found', '找不到这家店铺')
      return {
        targetKind,
        shopId: shop.id,
        targetLabel: shop.name,
        address: shop.address || null,
        avoidDishes,
        feedback,
        extra,
        image,
      }
    }

    const targetLabel = requiredText(payload?.targetLabel, '请填写品牌或范围名称')
    return {
      targetKind,
      shopId: null,
      targetLabel,
      address: cleanText(payload?.address, 300),
      avoidDishes,
      feedback,
      extra,
      image,
    }
  }

  function createSubmission({ submitterUserId, kind, payload }) {
    requireActiveUser(submitterUserId)
    if (!['new_shop', 'recommendation', 'report'].includes(kind)) {
      fail(400, 'invalid_kind', '未知的投稿类型')
    }

    let normalized
    let targetShopId = null
    if (kind === 'new_shop') {
      normalized = validateNewShopPayload(payload)
    } else if (kind === 'recommendation') {
      normalized = validateRecommendationSubmission(payload)
      targetShopId = normalized.shopId
    } else {
      normalized = validateReportPayload(payload)
      targetShopId = normalized.shopId || null
    }

    const id = newId('submission')
    prepare(`
      INSERT INTO submissions(
        id, kind, submitter_user_id, target_shop_id, payload, status, created_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, kind, submitterUserId, targetShopId, JSON.stringify(normalized), nowIso())

    return getSubmissionForUser(id, submitterUserId)
  }

  function submissionQuery(where = '') {
    return `
      SELECT s.*, su.display_name AS submitter_name, ru.display_name AS reviewer_name
      FROM submissions s
      JOIN users su ON su.id = s.submitter_user_id
      LEFT JOIN users ru ON ru.id = s.reviewer_user_id
      ${where}
    `
  }

  function getSubmissionForUser(id, viewerId) {
    const viewer = userRow(viewerId)
    if (!viewer || viewer.status !== 'active') fail(401, 'unauthenticated', '请先登录')
    const row = prepare(`${submissionQuery('WHERE s.id = ?')}`).get(id)
    if (!row) fail(404, 'submission_not_found', '找不到这条投稿')
    if (viewer.role === 'member' && row.submitter_user_id !== viewer.id) {
      fail(403, 'forbidden', '没有权限查看这条投稿')
    }
    return submissionFromRow(row)
  }

  function getSubmission(id, viewerId) {
    return getSubmissionForUser(id, viewerId)
  }

  function listSubmissions({ viewerId, status }) {
    const viewer = requireActiveUser(viewerId)
    if (viewer.role !== 'member' && viewer.role !== 'reviewer' && viewer.role !== 'admin') {
      fail(403, 'forbidden', '没有权限')
    }
    const conditions = []
    const values = []
    if (viewer.role === 'member') {
      conditions.push('s.submitter_user_id = ?')
      values.push(viewer.id)
    }
    if (status) {
      if (!['pending', 'approved', 'rejected', 'withdrawn'].includes(status)) {
        fail(400, 'invalid_status', '状态参数无效')
      }
      conditions.push('s.status = ?')
      values.push(status)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = prepare(`
      ${submissionQuery(where)}
      ORDER BY CASE s.status WHEN 'pending' THEN 0 ELSE 1 END, s.created_at DESC, s.id DESC
      LIMIT 200
    `).all(...values)
    return rows.map(submissionFromRow)
  }

  function insertRecommendation({ shop, rec, submitter, sortOrder }) {
    const id = newId('rec')
    const now = nowIso()
    prepare(`
      INSERT INTO recommendations(
        id, shop_id, origin, user_id, recommender_name, source_tab, source_row,
        item, address, dishes, price, notes, good_notes, bad_notes, extra_notes,
        sort_order, raw, status, created_at, updated_at, published_at
      ) VALUES (
        ?, ?, 'user', ?, ?, NULL, NULL,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, 'null', 'published', ?, ?, ?
      )
    `).run(
      id, shop.id, submitter.id, submitter.display_name,
      rec.item, shop.address || null, rec.dishes, rec.price,
      JSON.stringify(rec.notes), JSON.stringify(rec.goodNotes),
      JSON.stringify(rec.badNotes), JSON.stringify(rec.extraNotes),
      sortOrder, now, now, now,
    )
    return id
  }

  function nextSortOrder(table) {
    return prepare(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM ${table}`).get().n
  }

  function applyApprovedSubmission(row, payload, reviewerId) {
    const submitter = userRow(row.submitter_user_id)
    if (!submitter) fail(409, 'submitter_missing', '投稿人已不存在')
    const now = nowIso()
    const result = { shopId: null, recommendationId: null, reportId: null }

    if (row.kind === 'new_shop') {
      const shop = payload.shop
      const duplicate = prepare(`
        SELECT id FROM shops
        WHERE status = 'active' AND normalized_name = ? AND category = ?
          AND COALESCE(address, '') = ?
        LIMIT 1
      `).get(normalizeText(shop.name), shop.category, shop.address || '')
      if (duplicate) {
        fail(409, 'duplicate_shop', '已有同名同地址的店铺，请改为补充推荐')
      }
      const shopId = newId('shop')
      const rec = payload.recommendation
      const searchText = normalizeText([
        shop.name, shop.district, shop.address, rec.extra, rec.price,
        ...rec.notes, ...rec.goodNotes, ...rec.badNotes, ...rec.extraNotes,
      ].filter(Boolean).join(' | '))
      prepare(`
        INSERT INTO shops(
          id, name, normalized_name, district, address, category, scope, brand,
          search_text, sort_order, status, origin, created_by_user_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'user', ?, ?, ?)
      `).run(
        shopId, shop.name, normalizeText(shop.name), shop.district || null,
        shop.address || null, shop.category, shop.scope,
        shop.brand || null, searchText, nextSortOrder('shops'),
        submitter.id, now, now,
      )
      const recommendationId = insertRecommendation({
        shop: { id: shopId, address: shop.address || null },
        rec,
        submitter,
        sortOrder: nextSortOrder('recommendations'),
      })
      result.shopId = shopId
      result.recommendationId = recommendationId
    } else if (row.kind === 'recommendation') {
      const shop = prepare(`
        SELECT s.id, s.name, s.category, s.address, s.normalized_name,
               (SELECT COUNT(*) FROM recommendations r
                WHERE r.shop_id = s.id AND r.status = 'published') AS recommendation_count
        FROM shops s
        WHERE s.id = ? AND s.status = 'active'
      `).get(payload.shopId)
      if (!shop) fail(404, 'shop_not_found', '找不到这家店铺')
      if (shop.recommendation_count <= 0) {
        fail(400, 'invalid_target', '黑榜-only 店铺不能在普通推荐里补充')
      }
      const rec = normalizeRecommendationInput(payload, shop.category)
      if (!hasRecommendationContent(rec)) fail(400, 'invalid_payload', '推荐内容为空')
      result.recommendationId = insertRecommendation({
        shop,
        rec,
        submitter,
        sortOrder: nextSortOrder('recommendations'),
      })
      const extraSearch = searchTextForRecommendation(rec)
      prepare(`
        UPDATE shops
        SET search_text = CASE
            WHEN search_text = '' THEN ?
            ELSE search_text || ' | ' || ?
          END,
          updated_at = ?
        WHERE id = ?
      `).run(extraSearch, extraSearch, now, shop.id)
    } else if (row.kind === 'report') {
      const reportId = newId('report')
      const target = payload
      const label = target.targetKind === 'shop'
        ? (() => {
            const shop = prepare(`
              SELECT id, name, normalized_name, address FROM shops
              WHERE id = ? AND status = 'active'
            `).get(target.shopId)
            if (!shop) fail(404, 'shop_not_found', '找不到这家店铺')
            return shop
          })()
        : { id: null, name: target.targetLabel, normalized_name: normalizeText(target.targetLabel), address: target.address || null }
      prepare(`
        INSERT INTO reports(
          id, origin, target_kind, shop_id, target_label, target_normalized,
          name, normalized_name, address, avoid_dishes, reporter_user_id,
          reporter_name, image, feedback, extra, raw, status, created_at,
          updated_at, published_at
        ) VALUES (
          ?, 'user', ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, 'null', 'published', ?, ?, ?
        )
      `).run(
        reportId, target.targetKind, target.targetKind === 'shop' ? label.id : null,
        label.name, normalizeText(label.name),
        label.name, normalizeText(label.name), target.address || label.address || null,
        target.avoidDishes || null, submitter.id, submitter.display_name,
        target.image || null, target.feedback || null, target.extra || null,
        now, now, now,
      )
      result.reportId = reportId
    } else {
      fail(400, 'invalid_kind', '未知的投稿类型')
    }

    prepare(`
      UPDATE submissions
      SET status = 'approved', reviewer_user_id = ?, reviewed_at = ?,
          decision_note = ?, result_shop_id = ?,
          result_recommendation_id = ?, result_report_id = ?
      WHERE id = ?
    `).run(
      reviewerId, now, row.decision_note || null,
      result.shopId, result.recommendationId, result.reportId, row.id,
    )
    prepare(`
      INSERT INTO moderation_log(
        actor_user_id, action, target_type, target_id, submission_id, detail
      ) VALUES (?, 'approve_submission', ?, ?, ?, ?)
    `).run(
      reviewerId, row.kind,
      result.shopId || result.recommendationId || result.reportId,
      row.id, JSON.stringify(result),
    )
    return result
  }

  function reviewSubmission({ submissionId, reviewerUserId, decision, note = '' }) {
    const reviewer = requireActiveUser(reviewerUserId)
    if (reviewer.role !== 'reviewer' && reviewer.role !== 'admin') {
      fail(403, 'forbidden', '只有审核员或管理员可以审核')
    }
    if (!['approve', 'reject'].includes(decision)) {
      fail(400, 'invalid_decision', '审核结论只能是 approve 或 reject')
    }

    return transaction(() => {
      const row = prepare('SELECT * FROM submissions WHERE id = ?').get(submissionId)
      if (!row) fail(404, 'submission_not_found', '找不到这条投稿')
      if (row.status !== 'pending') fail(409, 'already_reviewed', '这条投稿已经审核过')
      const noteText = cleanText(note, 1000)
      let result = { shopId: null, recommendationId: null, reportId: null }

      if (decision === 'reject') {
        prepare(`
          UPDATE submissions
          SET status = 'rejected', reviewer_user_id = ?, reviewed_at = ?,
              decision_note = ?
          WHERE id = ?
        `).run(reviewer.id, nowIso(), noteText, row.id)
        prepare(`
          INSERT INTO moderation_log(
            actor_user_id, action, target_type, target_id, submission_id, detail
          ) VALUES (?, 'reject_submission', ?, ?, ?, ?)
        `).run(reviewer.id, row.kind, row.id, row.id, JSON.stringify({ note: noteText }))
      } else {
        row.decision_note = noteText
        result = applyApprovedSubmission(row, parsePayload(row), reviewer.id)
      }

      const updated = prepare(`
        ${submissionQuery('WHERE s.id = ?')}
      `).get(row.id)
      return { submission: submissionFromRow(updated), result }
    })
  }


  function validateReviewContent(value) {
    const text = String(value ?? '').replace(/\r\n?/g, '\n').trim()
    if (!text) fail(400, 'invalid_review', '评价内容不能为空')
    if (text.length > 1000) fail(400, 'invalid_review', '评价最多 1000 个字符')
    return text
  }

  function findReviewWithUser(reviewId) {
    const row = prepare(`
      SELECT r.*, u.display_name AS user_name
      FROM shop_reviews r
      JOIN users u ON u.id = r.user_id
      WHERE r.id = ?
    `).get(reviewId)
    return row ? reviewFromRow(row) : null
  }

  function saveShopReview({ userId, shopId, content }) {
    requireActiveUser(userId)
    const text = validateReviewContent(content)
    const shop = prepare("SELECT id FROM shops WHERE id = ? AND status = 'active'").get(shopId)
    if (!shop) fail(404, 'not_found', '找不到这家店铺，或这家店铺没有评价入口')

    return transaction(() => {
      const existing = prepare('SELECT id FROM shop_reviews WHERE user_id = ? AND shop_id = ?')
        .get(userId, shopId)
      const now = nowIso()
      let reviewId
      if (existing) {
        reviewId = existing.id
        prepare('UPDATE shop_reviews SET content = ?, updated_at = ? WHERE id = ?')
          .run(text, now, reviewId)
      } else {
        reviewId = newId('review')
        prepare(`
          INSERT INTO shop_reviews(id, shop_id, user_id, content, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'visible', ?, ?)
        `).run(reviewId, shopId, userId, text, now, now)
      }
      return findReviewWithUser(reviewId)
    })
  }

  function withdrawShopReview({ userId, shopId }) {
    requireActiveUser(userId)
    return transaction(() => {
      const result = prepare('DELETE FROM shop_reviews WHERE user_id = ? AND shop_id = ?')
        .run(userId, shopId)
      return { withdrawn: result.changes > 0 }
    })
  }

  function listAdminReviews() {
    return prepare(`
      SELECT r.*, s.name AS shop_name, u.display_name AS user_name
      FROM shop_reviews r
      JOIN shops s ON s.id = r.shop_id
      JOIN users u ON u.id = r.user_id
      ORDER BY r.updated_at DESC, r.id DESC
    `).all().map((row) => ({
      ...reviewFromRow(row),
      shopName: row.shop_name,
    }))
  }

  function setReviewVisibility({ actorUserId, reviewId, hidden }) {
    if (typeof hidden !== 'boolean') fail(400, 'invalid_review', 'hidden 必须是布尔值')
    requireActiveUser(actorUserId)
    const before = prepare('SELECT id, shop_id, status FROM shop_reviews WHERE id = ?').get(reviewId)
    if (!before) fail(404, 'not_found', '找不到这条评价')

    const nextStatus = hidden ? 'hidden' : 'visible'
    if (before.status !== nextStatus) {
      transaction(() => {
        prepare(`
          UPDATE shop_reviews
          SET status = ?, hidden_at = ?, hidden_by_user_id = ?
          WHERE id = ?
        `).run(hidden ? 'hidden' : 'visible', hidden ? nowIso() : null, hidden ? actorUserId : null, reviewId)
        prepare(`
          INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, detail)
          VALUES (?, ?, 'shop_review', ?, ?)
        `).run(
          actorUserId,
          hidden ? 'hide_shop_review' : 'unhide_shop_review',
          reviewId,
          JSON.stringify({ shopId: before.shop_id, previousStatus: before.status, status: nextStatus }),
        )
      })
    }
    return findReviewWithUser(reviewId)
  }

  function insertWechatIdentity({ userId, channel, appId, openid, unionid, nickname, avatarUrl, now }) {
    prepare(`
      INSERT INTO auth_identities(
        id, user_id, provider, channel, app_id, openid, unionid, nickname, avatar_url,
        created_at, updated_at, last_login_at
      ) VALUES (?, ?, 'wechat', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(newId('wechat'), userId, channel, appId, openid, unionid || null, nickname || null, avatarUrl || null, now, now, now)
  }

  function resolveInviteCode(codeInput) {
    const invite = activeInviteByCode(codeInput)
    return invite ? { inviteId: invite.invite_id, userId: invite.user_id } : null
  }

  function createOAuthState({ channel, mode, userId = null, inviteId = null, ttlSeconds = 600 }) {
    if (!WECHAT_CHANNELS.has(channel)) fail(400, 'invalid_channel', '不支持的微信登录通道')
    if (mode !== 'login' && mode !== 'bind') fail(400, 'invalid_mode', '不支持的登录模式')
    if (mode === 'bind' && !userId) fail(400, 'invalid_user', '绑定微信需要先登录')
    if (ttlSeconds <= 0 || ttlSeconds > 3600) fail(400, 'invalid_ttl', '登录状态有效期无效')
    const state = newToken()
    const now = nowIso()
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString()
    transaction(() => {
      prepare('DELETE FROM oauth_states WHERE consumed_at IS NOT NULL OR expires_at <= ?').run(now)
      prepare(`
        INSERT INTO oauth_states(id, provider, channel, mode, user_id, invite_id, expires_at, created_at)
        VALUES (?, 'wechat', ?, ?, ?, ?, ?, ?)
      `).run(hashSecret(state), channel, mode, userId, inviteId, expiresAt, now)
    })
    return { state, expiresAt }
  }

  function consumeOAuthState(stateInput) {
    const state = String(stateInput ?? '').trim()
    if (!state) return null
    const id = hashSecret(state)
    const row = prepare('SELECT * FROM oauth_states WHERE id = ? LIMIT 1').get(id)
    if (!row || row.consumed_at || Date.parse(row.expires_at) <= Date.now()) return null
    prepare('UPDATE oauth_states SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(nowIso(), id)
    return {
      channel: row.channel,
      mode: row.mode,
      userId: row.user_id || null,
      inviteId: row.invite_id || null,
    }
  }

  function loginWithWechat({ channel, appId, openid, unionid, nickname, avatarUrl, inviteId = null }) {
    if (!WECHAT_CHANNELS.has(channel)) fail(400, 'invalid_channel', '不支持的微信登录通道')
    const cleanAppId = String(appId ?? '').trim()
    const cleanOpenid = String(openid ?? '').trim()
    if (!cleanAppId || !cleanOpenid) fail(400, 'invalid_identity', '微信身份信息不完整')
    const cleanUnionid = String(unionid ?? '').trim() || null
    const displayNickname = cleanText(nickname, 80)
    const avatar = cleanText(avatarUrl, 500)

    return transaction(() => {
      const now = nowIso()
      const exact = prepare(`
        SELECT ai.id AS identity_id, u.id, u.display_name, u.role, u.status
        FROM auth_identities ai
        JOIN users u ON u.id = ai.user_id
        WHERE ai.provider = 'wechat' AND ai.app_id = ? AND ai.openid = ?
        LIMIT 1
      `).get(cleanAppId, cleanOpenid)

      let user = null
      let linkedIdentity = null
      if (exact) {
        if (exact.status !== 'active') fail(403, 'account_inactive', '账号已停用')
        prepare(`
          UPDATE auth_identities SET
            unionid = COALESCE(?, unionid),
            nickname = COALESCE(?, nickname),
            avatar_url = COALESCE(?, avatar_url),
            last_login_at = ?,
            updated_at = ?
          WHERE id = ?
        `).run(cleanUnionid, displayNickname, avatar, now, now, exact.identity_id)
        user = exact
        linkedIdentity = exact.identity_id
      }

      if (!user && cleanUnionid) {
        const matches = prepare(`
          SELECT u.id, u.display_name, u.role, u.status
          FROM auth_identities ai
          JOIN users u ON u.id = ai.user_id
          WHERE ai.provider = 'wechat' AND ai.unionid = ?
          GROUP BY u.id
          LIMIT 2
        `).all(cleanUnionid)
        if (matches.length > 1) fail(409, 'wechat_identity_conflict', '该微信关联了多个账号，请联系管理员')
        if (matches.length === 1) {
          user = matches[0]
          if (user.status !== 'active') fail(403, 'account_inactive', '账号已停用')
          const sameChannel = prepare('SELECT id FROM auth_identities WHERE user_id = ? AND channel = ? LIMIT 1')
            .get(user.id, channel)
          if (sameChannel) fail(409, 'wechat_identity_conflict', '该账号已绑定另一个微信身份')
          insertWechatIdentity({
            userId: user.id,
            channel,
            appId: cleanAppId,
            openid: cleanOpenid,
            unionid: cleanUnionid,
            nickname: displayNickname,
            avatarUrl: avatar,
            now,
          })
        }
      }

      if (!user && inviteId) {
        const invite = activeInviteById(inviteId)
        if (!invite) fail(401, 'invalid_invite', '邀请码无效或已失效')
        if (invite.status !== 'active') fail(403, 'account_inactive', '账号已停用')
        const bound = prepare('SELECT id FROM auth_identities WHERE user_id = ? LIMIT 1').get(invite.user_id)
        if (bound) fail(409, 'wechat_already_bound', '该账号已绑定微信；请先用登录码登录后再绑定')
        insertWechatIdentity({
          userId: invite.user_id,
          channel,
          appId: cleanAppId,
          openid: cleanOpenid,
          unionid: cleanUnionid,
          nickname: displayNickname,
          avatarUrl: avatar,
          now,
        })
        prepare('UPDATE invite_codes SET last_used_at = ? WHERE id = ?').run(now, invite.invite_id)
        user = {
          id: invite.user_id,
          display_name: invite.display_name,
          role: invite.role,
          status: invite.status,
        }
      }

      if (!user) {
        const userId = newId('user')
        const displayName = displayNickname || '微信用户'
        prepare(`
          INSERT INTO users(id, display_name, role, status, created_at, updated_at)
          VALUES (?, ?, 'member', 'active', ?, ?)
        `).run(userId, displayName, now, now)
        insertWechatIdentity({
          userId,
          channel,
          appId: cleanAppId,
          openid: cleanOpenid,
          unionid: cleanUnionid,
          nickname: displayNickname,
          avatarUrl: avatar,
          now,
        })
        user = { id: userId, display_name: displayName, role: 'member', status: 'active' }
      }

      const session = issueSession(user.id, now)
      return { user: sessionUser(user), token: session.token, expiresAt: session.expiresAt }
    })
  }

  function bindWechatIdentity({ userId, channel, appId, openid, unionid, nickname, avatarUrl }) {
    if (!WECHAT_CHANNELS.has(channel)) fail(400, 'invalid_channel', '不支持的微信登录通道')
    const cleanAppId = String(appId ?? '').trim()
    const cleanOpenid = String(openid ?? '').trim()
    if (!cleanAppId || !cleanOpenid) fail(400, 'invalid_identity', '微信身份信息不完整')
    const cleanUnionid = String(unionid ?? '').trim() || null
    const displayNickname = cleanText(nickname, 80)
    const avatar = cleanText(avatarUrl, 500)
    requireActiveUser(userId)

    return transaction(() => {
      const now = nowIso()
      const exact = prepare(`
        SELECT id, user_id FROM auth_identities
        WHERE provider = 'wechat' AND app_id = ? AND openid = ?
        LIMIT 1
      `).get(cleanAppId, cleanOpenid)
      if (exact) {
        if (exact.user_id !== userId) fail(409, 'wechat_account_in_use', '这个微信已绑定其他账号')
        prepare(`
          UPDATE auth_identities SET
            unionid = COALESCE(?, unionid),
            nickname = COALESCE(?, nickname),
            avatar_url = COALESCE(?, avatar_url),
            last_login_at = ?,
            updated_at = ?
          WHERE id = ?
        `).run(cleanUnionid, displayNickname, avatar, now, now, exact.id)
        return sessionUser(userRow(userId))
      }
      if (cleanUnionid) {
        const conflict = prepare(`
          SELECT 1 FROM auth_identities
          WHERE provider = 'wechat' AND unionid = ? AND user_id <> ?
          LIMIT 1
        `).get(cleanUnionid, userId)
        if (conflict) fail(409, 'wechat_unionid_in_use', '这个微信已关联其他账号')
      }
      const sameChannel = prepare('SELECT id FROM auth_identities WHERE user_id = ? AND channel = ? LIMIT 1')
        .get(userId, channel)
      if (sameChannel) fail(409, 'wechat_already_bound', '该账号已绑定此微信登录通道')
      insertWechatIdentity({
        userId,
        channel,
        appId: cleanAppId,
        openid: cleanOpenid,
        unionid: cleanUnionid,
        nickname: displayNickname,
        avatarUrl: avatar,
        now,
      })
      return sessionUser(userRow(userId))
    })
  }

  function rotateLoginCodeForUser({ userId, generatedByUserId = null, label = '备用登录码', expiresAt = null }) {
    const user = userRow(userId)
    if (!user) fail(404, 'not_found', '找不到用户')
    if (user.status !== 'active') fail(400, 'account_inactive', '账号已停用')
    if (expiresAt) {
      const parsed = Date.parse(expiresAt)
      if (Number.isNaN(parsed)) fail(400, 'invalid_expiry', '登录码过期时间格式无效')
      if (parsed <= Date.now()) fail(400, 'invalid_expiry', '登录码过期时间必须晚于现在')
    }
    const code = newCode()
    const inviteId = newId('invite')
    const now = nowIso()
    const expiry = expiresAt ? new Date(expiresAt).toISOString() : null
    const cleanLabel = cleanText(label, 200) || '备用登录码'

    return transaction(() => {
      prepare('UPDATE invite_codes SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId)
      prepare(`
        INSERT INTO invite_codes(
          id, user_id, code_hash, label, expires_at, created_by_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(inviteId, userId, hashSecret(code), cleanLabel, expiry, generatedByUserId, now)
      if (generatedByUserId) {
        prepare(`
          INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, detail)
          VALUES (?, 'rotate_login_code', 'user', ?, ?)
        `).run(generatedByUserId, userId, JSON.stringify({ label: cleanLabel }))
      }
      return {
        user: publicUser(userRow(userId)),
        inviteCode: code,
        invite: { id: inviteId, label: cleanLabel, expiresAt: expiry, createdAt: now },
      }
    })
  }

  function updateUserRole({ actorUserId, userId, role }) {
    const actor = requireActiveUser(actorUserId)
    if (actor.role !== 'admin') fail(403, 'forbidden', '只有管理员可以修改角色')
    if (!ROLES.has(role)) fail(400, 'invalid_role', '角色只能是 member、reviewer 或 admin')
    const target = userRow(userId)
    if (!target) fail(404, 'not_found', '找不到用户')
    if (target.role === role) return publicUser(target)

    return transaction(() => {
      if (target.role === 'admin' && role !== 'admin') {
        const admins = prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND status = 'active'").get().count
        if (admins <= 1) fail(409, 'last_admin', '至少保留一名管理员')
      }
      prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?').run(role, nowIso(), userId)
      prepare(`
        INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, detail)
        VALUES (?, 'change_user_role', 'user', ?, ?)
      `).run(actorUserId, userId, JSON.stringify({ from: target.role, to: role }))
      return publicUser(userRow(userId))
    })
  }

  function toggleRecommendationVote({ userId, recommendationId, value }) {
    requireActiveUser(userId)
    const vote = Number(value)
    if (vote !== 1 && vote !== -1) fail(400, 'bad_request', '评价只能是夯或拉')

    const target = prepare(`
      SELECT r.id, r.shop_id
      FROM recommendations r
      JOIN shops s ON s.id = r.shop_id
      WHERE r.id = ? AND r.status = 'published' AND s.status = 'active'
    `).get(String(recommendationId ?? ''))
    if (!target) fail(404, 'not_found', '找不到这条推荐，或它已下架')

    return transaction(() => {
      const existing = prepare(`
        SELECT value FROM recommendation_votes WHERE user_id = ? AND recommendation_id = ?
      `).get(userId, target.id)
      let nextValue = vote
      if (existing?.value === vote) {
        prepare('DELETE FROM recommendation_votes WHERE user_id = ? AND recommendation_id = ?')
          .run(userId, target.id)
        nextValue = 0
      } else if (existing) {
        prepare(`
          UPDATE recommendation_votes SET value = ?, created_at = ?
          WHERE user_id = ? AND recommendation_id = ?
        `).run(vote, nowIso(), userId, target.id)
      } else {
        prepare(`
          INSERT INTO recommendation_votes(user_id, recommendation_id, value, created_at)
          VALUES (?, ?, ?, ?)
        `).run(userId, target.id, vote, nowIso())
      }
      const recCounts = prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN value = 1 THEN 1 ELSE 0 END), 0) AS likes,
          COALESCE(SUM(CASE WHEN value = -1 THEN 1 ELSE 0 END), 0) AS dislikes
        FROM recommendation_votes
        WHERE recommendation_id = ?
      `).get(target.id)
      const shopCounts = prepare(`
        SELECT st.site_like_count, st.site_dislike_count
        FROM shops s
        JOIN shop_stats st ON st.shop_id = s.id
        WHERE s.id = ?
      `).get(target.shop_id)
      return {
        recommendationId: target.id,
        shopId: target.shop_id,
        value: nextValue,
        liked: nextValue === 1,
        disliked: nextValue === -1,
        siteLikes: recCounts.likes,
        siteDislikes: recCounts.dislikes,
        shopSiteLikes: shopCounts.site_like_count,
        shopSiteDislikes: shopCounts.site_dislike_count,
      }
    })
  }

  function close() {
    db.close()
  }

  return {
    close,
    createUserWithCode,
    loginWithCode,
    getSessionUser,
    revokeSession,
    listUsers,
    createSubmission,
    getSubmission,
    listSubmissions,
    reviewSubmission,
    toggleRecommendationVote,
    saveShopReview,
    withdrawShopReview,
    listAdminReviews,
    setReviewVisibility,
    resolveInviteCode,
    createOAuthState,
    consumeOAuthState,
    loginWithWechat,
    bindWechatIdentity,
    rotateLoginCodeForUser,
    updateUserRole,
  }
}
