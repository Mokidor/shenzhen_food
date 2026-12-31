/**
 * Shared validation, normalization, SQL templates, and row mappers for both
 * the async D1/Node community store and the legacy sync Node community store
 * on the 23-table v2 schema.
 *
 * Zero node:* imports — safe for Cloudflare Workers and Pages Functions.
 */

export const ROLES = new Set(['member', 'reviewer', 'admin'])
export const WECHAT_CHANNELS = new Set(['service_account', 'website_app'])
export const CATEGORIES = new Set(['food', 'drink', 'snack', 'entertainment'])
export const CATEGORY_LABELS = Object.freeze({
  food: '美食',
  drink: '饮品 甜品',
  snack: '零食饮料',
  entertainment: '休闲娱乐',
})
export const REPORT_TARGETS = new Set(['shop', 'brand', 'area'])
export const SESSION_DAYS = 30

export function nowIso() {
  return new Date().toISOString()
}

export function matchKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·•.,，。;；:：'"“”‘’()（）[\]【】\-_—/\\]/g, '')
}

export function searchKey(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

export function normalizeText(value) {
  return searchKey(value)
}

export function fail(status, code, message) {
  const error = new Error(message)
  error.status = status
  error.code = code
  error.expose = true
  return error
}

export function throwFail(status, code, message) {
  throw fail(status, code, message)
}

/**
 * Accept only strings or finite numbers so objects/arrays/booleans never become "[object Object]".
 */
export function cleanText(value, max = 4000) {
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) {
    return null
  }
  const text = String(value).trim()
  return text ? text.slice(0, max) : null
}

export function requiredText(value, message, max = 4000) {
  const text = cleanText(value, max)
  if (!text) throwFail(400, 'invalid_payload', message)
  return text
}

export function stringList(value, maxItems = 50, maxLength = 4000) {
  if (Array.isArray(value)) {
    return value
      .map((entry) => cleanText(entry, maxLength))
      .filter(Boolean)
      .slice(0, maxItems)
  }
  if (typeof value === 'string') {
    return value
      .split(/\r?\n/)
      .map((entry) => cleanText(entry, maxLength))
      .filter(Boolean)
      .slice(0, maxItems)
  }
  return []
}

export function isNotExpired(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return true
  const ms = Date.parse(expiresAt)
  return Number.isFinite(ms) && ms > nowMs
}

export function isSessionActive(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return false
  const ms = Date.parse(expiresAt)
  return Number.isFinite(ms) && ms > nowMs
}

export function parseVoteValue(value) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return NaN
  if (typeof value !== 'number' && typeof value !== 'string') return NaN
  const numeric = Number(value)
  return numeric === 1 || numeric === -1 ? numeric : NaN
}

export function validateReviewContent(value) {
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) {
    throwFail(400, 'invalid_review', '评价内容不能为空')
  }
  const text = String(value).replace(/\r\n?/g, '\n').trim()
  if (!text) throwFail(400, 'invalid_review', '评价内容不能为空')
  if (text.length > 1000) throwFail(400, 'invalid_review', '评价最多 1000 个字符')
  return text
}

export function publicUser(row) {
  if (!row) return null
  return {
    id: row.id,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
  }
}

export function userWithInviteFromJoinedRow(row, nowMs = Date.now()) {
  return {
    ...publicUser(row),
    createdAt: row.created_at,
    invite: row.invite_id
      ? {
          id: row.invite_id,
          label: row.invite_label ?? '',
          expiresAt: row.invite_expires_at || null,
          lastUsedAt: row.invite_last_used_at || null,
          createdAt: row.invite_created_at,
          active: !row.invite_revoked_at && isNotExpired(row.invite_expires_at, nowMs),
        }
      : null,
  }
}

export function reviewFromRow(row) {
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

export function parsePayload(row) {
  try {
    return JSON.parse(row.payload)
  } catch {
    return {}
  }
}

export function submissionFromRow(row) {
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

export function normalizeRecommendationInput(input, category) {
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

export function hasRecommendationContent(rec) {
  return Boolean(
    rec.extra
      || rec.notes.length
      || rec.goodNotes.length
      || rec.badNotes.length
      || rec.extraNotes.length,
  )
}

export function feedbackCountForRecommendation(rec) {
  return rec.notes.length + rec.goodNotes.length + rec.badNotes.length + rec.extraNotes.length
}

export function searchTextForRecommendation(rec, { recommenderName = '', category = '' } = {}) {
  const dishTerms = []
  for (const term of [rec.extra, rec.item, rec.dishes]) {
    const t = String(term ?? '').trim()
    if (t && !dishTerms.includes(t)) dishTerms.push(t)
  }
  const categoryLabel = category ? (CATEGORY_LABELS[category] ?? '') : ''
  return searchKey([
    ...dishTerms,
    rec.price,
    recommenderName,
    categoryLabel,
    ...rec.notes,
    ...rec.goodNotes,
    ...rec.badNotes,
    ...rec.extraNotes,
  ].filter(Boolean).join(' | '))
}

export function searchTextForNewShop(shop, rec, { recommenderName = '' } = {}) {
  const categoryLabel = shop.category ? (CATEGORY_LABELS[shop.category] ?? '') : ''
  const base = searchKey([
    shop.name,
    shop.district,
    shop.address,
    categoryLabel,
  ].filter(Boolean).join(' | '))
  const extra = searchTextForRecommendation(rec, { recommenderName, category: shop.category })
  return [base, extra].filter(Boolean).join(' | ')
}

export function validateRecommendationPayload(payload, category) {
  const rec = normalizeRecommendationInput(payload, category)
  if (!hasRecommendationContent(rec)) {
    throwFail(400, 'invalid_payload', '推荐内容至少要填写推荐菜/品名或一条备注')
  }
  return rec
}

export function validateNewShopPayload(payload, validDistricts = null) {
  const shopInput = payload?.shop
  if (!shopInput || typeof shopInput !== 'object' || Array.isArray(shopInput)) {
    throwFail(400, 'invalid_payload', '缺少店铺信息')
  }
  const name = requiredText(shopInput.name, '请填写店铺名称', 120)
  const category = shopInput.category
  if (!CATEGORIES.has(category)) throwFail(400, 'invalid_payload', '请选择有效的分类')

  const rawScope = shopInput.scope
  let scope = 'branch'
  if (rawScope !== undefined && rawScope !== null && rawScope !== '') {
    if (rawScope !== 'branch' && rawScope !== 'brand') {
      throwFail(400, 'invalid_payload', '店铺范围只能是 branch 或 brand')
    }
    scope = rawScope
  }
  if (scope === 'brand' && category !== 'drink' && category !== 'snack') {
    throwFail(400, 'invalid_payload', '品牌级店铺只适用于饮品或零食')
  }

  const address = scope === 'brand' ? null : cleanText(shopInput.address, 300)
  const district = scope === 'brand' ? null : cleanText(shopInput.district, 80)
  if (district && validDistricts && validDistricts.size > 0 && !validDistricts.has(district)) {
    throwFail(400, 'invalid_district', '请选择有效的区域')
  }

  const rec = validateRecommendationPayload(payload.recommendation, category)
  const shop = {
    name,
    category,
    district,
    address,
    scope,
    brand: scope === 'brand' ? name : cleanText(shopInput.brand, 120),
  }
  return { shop, recommendation: rec }
}

export function validateReportTargetKind(raw) {
  if (raw === undefined || raw === null || raw === '') return 'shop'
  if (REPORT_TARGETS.has(raw)) return raw
  throwFail(400, 'invalid_payload', '避雷类型只能是 shop、brand 或 area')
}

export function validateExpiryInput(expiresAt, label = '邀请码') {
  if (expiresAt === undefined || expiresAt === null || expiresAt === '') return null
  if (typeof expiresAt !== 'string') throwFail(400, 'invalid_expiry', `${label}过期时间格式无效`)
  const parsed = Date.parse(expiresAt)
  if (!Number.isFinite(parsed)) throwFail(400, 'invalid_expiry', `${label}过期时间格式无效`)
  if (parsed <= Date.now()) throwFail(400, 'invalid_expiry', `${label}过期时间必须晚于现在`)
  return new Date(parsed).toISOString()
}

export function validateUserCreateInput({ displayName, role = 'member', label = '', expiresAt = null }) {
  const name = requiredText(displayName, '请填写显示名称', 120)
  if (!ROLES.has(role)) throwFail(400, 'invalid_role', '角色只能是 member、reviewer 或 admin')
  const expiry = validateExpiryInput(expiresAt, '邀请码')
  return {
    name,
    role,
    labelText: cleanText(label, 200) || '',
    expiry,
  }
}

export const LIST_USERS_SQL = `
  SELECT u.id, u.display_name, u.role, u.status, u.created_at,
         ic.id AS invite_id, ic.label AS invite_label,
         ic.expires_at AS invite_expires_at, ic.revoked_at AS invite_revoked_at,
         ic.last_used_at AS invite_last_used_at, ic.created_at AS invite_created_at
  FROM users u
  LEFT JOIN invite_codes ic
    ON ic.user_id = u.id AND ic.revoked_at IS NULL
  ORDER BY u.created_at ASC, u.id ASC
`

export function submissionQuery(where = '') {
  return `
    SELECT s.*, su.display_name AS submitter_name, ru.display_name AS reviewer_name
    FROM submissions s
    JOIN users su ON su.id = s.submitter_user_id
    LEFT JOIN users ru ON ru.id = s.reviewer_user_id
    ${where}
  `
}

export const SHOP_STATS_FOR_FEEDBACK_SQL = `
  SELECT s.id, st.source_like_count, st.praise_count, st.criticism_count,
         st.site_like_count, st.site_dislike_count, st.site_checkin_count
  FROM shops s
  JOIN shop_stats st ON st.shop_id = s.id
  WHERE s.id = ?
`
