/**
 * Shared pure-Web-Standard logical backup format for Cloudflare D1 + R2 and
 * local SQLite offline export/restore (25 v2 operational tables).
 *
 * Zero `node:*` imports — safe to import from Cloudflare Workers, Pages
 * Functions, and Node.js 22.13+/24.
 */

export const BACKUP_FORMAT = 'szms-logical-backup'
export const BACKUP_FORMAT_VERSION = 1
export const SCHEMA_VERSION = 2
export const BACKUP_KEY_PREFIX = 'backups/'

/**
 * All 25 v2 operational tables ordered for foreign-key-safe inserts.
 * Note: `shops` contains a self-referential FK (`merged_into -> shops(id)`).
 * Restorers must insert `merged` shops in two passes (initially `status='hidden',
 * merged_into=NULL`, then UPDATE back to `status='merged', merged_into=...`).
 */
export const TABLE_INSERT_ORDER = Object.freeze([
  'app_meta',
  'categories',
  'districts',
  'source_tabs',
  'tips',
  'actions',
  'likes_entries',
  'about_notes',
  'users',
  'invite_codes',
  'auth_identities',
  'oauth_states',
  'sessions',
  'shops',
  'submissions',
  'recommendations',
  'reports',
  'recommendation_votes',
  'guest_recommendation_votes',
  'legacy_shop_votes',
  'shop_checkins',
  'shop_reviews',
  'source_commenter_accounts',
  'source_reviews',
  'moderation_log',
])

/**
 * Foreign-key-safe deletion order (children before parents, honoring
 * `ON DELETE RESTRICT` on `recommendations` and `reports`).
 * Before deleting `shops`, clear `merged_into` on `status = 'merged'` rows.
 */
export const TABLE_DELETE_ORDER = Object.freeze([
  'moderation_log',
  'source_reviews',
  'source_commenter_accounts',
  'shop_reviews',
  'shop_checkins',
  'legacy_shop_votes',
  'guest_recommendation_votes',
  'recommendation_votes',
  'reports',
  'recommendations',
  'submissions',
  'sessions',
  'oauth_states',
  'auth_identities',
  'invite_codes',
  'shops',
  'users',
  'about_notes',
  'likes_entries',
  'actions',
  'tips',
  'source_tabs',
  'districts',
  'categories',
  'app_meta',
])

/** Deterministic ORDER BY clause per table for reproducible exports and hashes. */
export const TABLE_ORDER_BY = Object.freeze({
  app_meta: 'key ASC',
  categories: 'sort_order ASC, key ASC',
  districts: 'sort_order ASC, name ASC',
  source_tabs: 'id ASC',
  tips: 'source_row ASC, id ASC',
  actions: 'source_row ASC, id ASC',
  likes_entries: 'source_row ASC, id ASC',
  about_notes: 'id ASC',
  users: 'id ASC',
  invite_codes: 'id ASC',
  auth_identities: 'id ASC',
  oauth_states: 'id ASC',
  sessions: 'id ASC',
  shops: 'id ASC',
  submissions: 'id ASC',
  recommendations: 'id ASC',
  reports: 'id ASC',
  recommendation_votes: 'user_id ASC, recommendation_id ASC',
  guest_recommendation_votes: 'guest_hash ASC, recommendation_id ASC',
  legacy_shop_votes: 'user_id ASC, shop_id ASC',
  shop_checkins: 'actor_key ASC, shop_id ASC',
  shop_reviews: 'id ASC',
  source_commenter_accounts: 'normalized_name ASC',
  source_reviews: 'id ASC',
  moderation_log: 'id ASC',
})

/** Canonical column lists for each of the 25 v2 tables. */
export const TABLE_COLUMNS = Object.freeze({
  app_meta: Object.freeze(['key', 'value']),
  categories: Object.freeze(['key', 'label', 'description', 'sort_order']),
  districts: Object.freeze(['name', 'sort_order', 'kind']),
  source_tabs: Object.freeze(['id', 'name', 'kind', 'cells', 'rows']),
  tips: Object.freeze(['id', 'source_row', 'method', 'name', 'icon', 'example', 'description', 'raw']),
  actions: Object.freeze(['id', 'store', 'action', 'district', 'source_row', 'matched_place_id', 'raw']),
  likes_entries: Object.freeze(['id', 'name', 'normalized_name', 'district', 'likes', 'source_row']),
  about_notes: Object.freeze(['id', 'kind', 'position', 'payload']),
  users: Object.freeze(['id', 'display_name', 'role', 'status', 'created_at', 'updated_at']),
  invite_codes: Object.freeze([
    'id', 'user_id', 'code_hash', 'label', 'expires_at', 'revoked_at',
    'created_by_user_id', 'created_at', 'last_used_at',
  ]),
  auth_identities: Object.freeze([
    'id', 'user_id', 'provider', 'channel', 'app_id', 'openid', 'unionid',
    'nickname', 'avatar_url', 'created_at', 'updated_at', 'last_login_at',
  ]),
  oauth_states: Object.freeze([
    'id', 'provider', 'channel', 'mode', 'user_id', 'invite_id',
    'expires_at', 'consumed_at', 'created_at',
  ]),
  sessions: Object.freeze([
    'id', 'token_hash', 'user_id', 'created_at', 'expires_at', 'last_seen_at', 'revoked_at',
  ]),
  shops: Object.freeze([
    'id', 'name', 'normalized_name', 'district', 'address', 'category',
    'scope', 'brand', 'search_text', 'sort_order', 'status', 'merged_into',
    'origin', 'created_by_user_id', 'created_at', 'updated_at',
  ]),
  submissions: Object.freeze([
    'id', 'kind', 'submitter_user_id', 'target_shop_id', 'payload', 'status',
    'reviewer_user_id', 'reviewed_at', 'decision_note', 'result_shop_id',
    'result_recommendation_id', 'result_report_id', 'created_at',
  ]),
  recommendations: Object.freeze([
    'id', 'shop_id', 'origin', 'user_id', 'recommender_name', 'source_tab',
    'source_row', 'item', 'address', 'dishes', 'price', 'notes', 'good_notes',
    'bad_notes', 'extra_notes', 'source_feedback_count', 'source_praise',
    'source_criticism', 'source_likes_sheet', 'source_likes_log',
    'source_checkins', 'sort_order', 'raw', 'status', 'created_at',
    'updated_at', 'published_at',
  ]),
  reports: Object.freeze([
    'id', 'origin', 'target_kind', 'shop_id', 'target_label', 'target_normalized',
    'name', 'normalized_name', 'address', 'avoid_dishes', 'reporter_user_id',
    'reporter_name', 'image', 'feedback', 'extra', 'source_tab', 'source_row',
    'raw', 'status', 'created_at', 'updated_at', 'published_at',
  ]),
  recommendation_votes: Object.freeze(['user_id', 'recommendation_id', 'value', 'created_at']),
  guest_recommendation_votes: Object.freeze(['guest_hash', 'recommendation_id', 'value', 'created_at']),
  legacy_shop_votes: Object.freeze(['user_id', 'shop_id', 'value', 'created_at']),
  shop_checkins: Object.freeze(['actor_key', 'shop_id', 'user_id', 'created_at']),
  shop_reviews: Object.freeze([
    'id', 'shop_id', 'user_id', 'content', 'status', 'hidden_at',
    'hidden_by_user_id', 'created_at', 'updated_at',
  ]),
  source_commenter_accounts: Object.freeze(['normalized_name', 'author_name', 'user_id', 'created_at']),
  source_reviews: Object.freeze([
    'id', 'user_id', 'shop_id', 'recommendation_id', 'author_name',
    'content', 'source_tab', 'source_row', 'created_at',
  ]),
  moderation_log: Object.freeze([
    'id', 'actor_user_id', 'action', 'target_type', 'target_id',
    'submission_id', 'detail', 'created_at',
  ]),
})

const encoder = new TextEncoder()

function toHex(buffer) {
  const bytes = new Uint8Array(buffer)
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

function normalizeRow(table, row) {
  const columns = TABLE_COLUMNS[table]
  if (!columns) return { ...row }
  const normalized = {}
  for (const col of columns) {
    normalized[col] = row && Object.prototype.hasOwnProperty.call(row, col) ? row[col] : null
  }
  return normalized
}

/**
 * Format an R2 object key for a logical JSON backup.
 * Example: `backups/szms-20261230T063000123Z.json`
 * @param {Date|string} [date]
 */
export function formatBackupKey(date = new Date()) {
  const iso = (date instanceof Date ? date : new Date(date)).toISOString()
  const stamp = iso.replace(/[-:.]/g, '')
  return `${BACKUP_KEY_PREFIX}szms-${stamp}.json`
}

/** Check whether an R2 key or filename matches a managed logical backup object. */
export function isBackupKey(key) {
  const text = String(key ?? '')
  return /^backups\/szms-[0-9]{8}T[0-9]{6,9}Z(?:-[0-9]+)?\.json$/.test(text)
}

/** Build a normalized `tables` object with keys inserted strictly in `tableOrder`. */
export function normalizeTables(tables, tableOrder = TABLE_INSERT_ORDER) {
  const ordered = {}
  for (const table of tableOrder) {
    const rows = Array.isArray(tables?.[table]) ? tables[table] : []
    ordered[table] = rows.map((row) => normalizeRow(table, row))
  }
  return ordered
}

/** Compute lowercase hex SHA-256 over canonical `JSON.stringify(orderedTables)`. */
export async function computeTablesSha256(tables, tableOrder = TABLE_INSERT_ORDER) {
  const ordered = {}
  for (const table of tableOrder) {
    ordered[table] = Array.isArray(tables?.[table]) ? tables[table] : []
  }
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    encoder.encode(JSON.stringify(ordered)),
  )
  return toHex(digest)
}

/**
 * Build a complete versioned logical backup payload with SHA-256 integrity metadata.
 * @param {{ tables: Record<string, object[]>, source?: 'd1'|'sqlite', createdAt?: string, tableOrder?: readonly string[] }} input
 */
export async function buildBackupPayload({
  tables,
  source = 'd1',
  createdAt = new Date().toISOString(),
  tableOrder = TABLE_INSERT_ORDER,
}) {
  const order = [...tableOrder]
  const normalizedTables = normalizeTables(tables, order)
  const counts = {}
  for (const table of order) {
    counts[table] = normalizedTables[table].length
  }
  const tablesSha256 = await computeTablesSha256(normalizedTables, order)
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    schemaVersion: SCHEMA_VERSION,
    createdAt,
    source,
    tableOrder: order,
    counts,
    tables: normalizedTables,
    integrity: {
      algorithm: 'sha256',
      tablesSha256,
    },
  }
}

/**
 * Verify backup payload structure, table completeness, row counts, and SHA-256 digest.
 * @param {any} payload
 * @returns {Promise<{ ok: boolean, errors: string[], counts: Record<string, number>, tablesSha256: string | null }>}
 */
export async function verifyBackupPayload(payload) {
  const errors = []
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errors: ['备份内容必须是 JSON 对象'], counts: {}, tablesSha256: null }
  }
  if (payload.format !== BACKUP_FORMAT) {
    errors.push(`不支持的备份格式：${String(payload.format)}`)
  }
  if (payload.formatVersion !== BACKUP_FORMAT_VERSION) {
    errors.push(`不支持的备份版本：${String(payload.formatVersion)}`)
  }
  if (payload.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`不支持的 schema 版本：${String(payload.schemaVersion)}`)
  }
  if (!Array.isArray(payload.tableOrder) || payload.tableOrder.length !== TABLE_INSERT_ORDER.length) {
    errors.push(`tableOrder 缺失或长度与 v2 ${TABLE_INSERT_ORDER.length} 张表不一致`)
  } else {
    const missing = TABLE_INSERT_ORDER.filter((table) => !payload.tableOrder.includes(table))
    if (missing.length > 0) errors.push(`tableOrder 缺少表：${missing.join(', ')}`)
  }
  if (!payload.tables || typeof payload.tables !== 'object' || Array.isArray(payload.tables)) {
    errors.push('tables 字段缺失或格式无效')
    return { ok: false, errors, counts: {}, tablesSha256: null }
  }

  const order = Array.isArray(payload.tableOrder) && payload.tableOrder.length > 0
    ? payload.tableOrder
    : TABLE_INSERT_ORDER
  const actualCounts = {}
  for (const table of TABLE_INSERT_ORDER) {
    const rows = payload.tables[table]
    if (!Array.isArray(rows)) {
      errors.push(`表 ${table} 缺失或不是数组`)
      continue
    }
    actualCounts[table] = rows.length
    if (payload.counts && payload.counts[table] !== rows.length) {
      errors.push(`表 ${table} 行数校验不匹配：声明 ${payload.counts[table]}，实际 ${rows.length}`)
    }
  }

  let computed = null
  if (errors.length === 0) {
    computed = await computeTablesSha256(payload.tables, order)
    if (payload.integrity?.algorithm !== 'sha256') {
      errors.push(`不支持的校验算法：${String(payload.integrity?.algorithm)}`)
    } else if (payload.integrity?.tablesSha256 !== computed) {
      errors.push('tablesSha256 校验和不匹配，备份可能已损坏或被篡改')
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    counts: actualCounts,
    tablesSha256: computed,
  }
}
