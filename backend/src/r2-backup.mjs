/**
 * Logical JSON backup and retention manager for Cloudflare D1 + R2 (also works
 * with Node SQLite via the shared DbAdapter).
 *
 * Uses a single transactional `adapter.batch()` snapshot read across all 25 v2
 * tables when every table has <= 2000 rows (consistent point-in-time snapshot
 * in 25 D1 statements), falling back to paginated reads only for oversized
 * individual tables.
 */
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BACKUP_KEY_PREFIX,
  SCHEMA_VERSION,
  TABLE_COLUMNS,
  TABLE_INSERT_ORDER,
  TABLE_ORDER_BY,
  buildBackupPayload,
  formatBackupKey,
  isBackupKey,
  verifyBackupPayload,
} from '../../database/lib/backup-format.mjs'

const SNAPSHOT_BATCH_ROW_CAP = 2000
const PAGE_SIZE = 500
const BACKUP_STAMP_RE = /^backups\/szms-([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{0,3})Z(?:-[0-9]+)?\.json$/

function parseBackupTimestampMs(key, uploaded) {
  if (uploaded instanceof Date && Number.isFinite(uploaded.getTime())) {
    return uploaded.getTime()
  }
  if (typeof uploaded === 'string') {
    const parsed = Date.parse(uploaded)
    if (Number.isFinite(parsed)) return parsed
  }
  const match = String(key ?? '').match(BACKUP_STAMP_RE)
  if (!match) return null
  const [, y, mo, d, h, mi, s, msRaw] = match
  const ms = (msRaw || '000').padEnd(3, '0')
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z`
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : null
}

function quoted(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`
}

function tableSelectSql(table) {
  const columns = TABLE_COLUMNS[table]
  const selectList = columns ? columns.map(quoted).join(', ') : '*'
  const orderBy = TABLE_ORDER_BY[table] || 'rowid ASC'
  return `SELECT ${selectList} FROM ${quoted(table)} ORDER BY ${orderBy}`
}

async function readRemainingRows(adapter, table, initialRows) {
  const rows = [...initialRows]
  const baseSql = tableSelectSql(table)
  let offset = rows.length
  for (;;) {
    const page = await adapter.all(`${baseSql} LIMIT ? OFFSET ?`, [PAGE_SIZE, offset])
    rows.push(...page)
    if (page.length < PAGE_SIZE) break
    offset += page.length
  }
  return rows
}

/**
 * Export all 25 v2 operational tables into the canonical logical JSON backup payload.
 * Uses one atomic `adapter.batch()` read for point-in-time consistency whenever all
 * tables are within SNAPSHOT_BATCH_ROW_CAP (2000 rows).
 */
export async function exportLogicalBackup(adapter, { source = 'd1', now = new Date() } = {}) {
  const probeStatements = TABLE_INSERT_ORDER.map((table) => ({
    sql: `${tableSelectSql(table)} LIMIT ?`,
    params: [SNAPSHOT_BATCH_ROW_CAP + 1],
    mode: 'all',
  }))

  const batchResults = await adapter.batch(probeStatements)
  const tables = {}
  let consistency = 'transactional'

  for (let i = 0; i < TABLE_INSERT_ORDER.length; i += 1) {
    const table = TABLE_INSERT_ORDER[i]
    const rows = batchResults[i]?.results ?? []
    if (rows.length <= SNAPSHOT_BATCH_ROW_CAP) {
      tables[table] = rows
    } else {
      consistency = 'paginated'
      tables[table] = await readRemainingRows(adapter, table, rows.slice(0, SNAPSHOT_BATCH_ROW_CAP))
    }
  }

  const payload = await buildBackupPayload({
    tables,
    source,
    createdAt: now.toISOString(),
  })
  const check = await verifyBackupPayload(payload)
  if (!check.ok) {
    throw new Error(`逻辑备份自检失败：${check.errors.join('；')}`)
  }
  return { payload, consistency }
}

async function listAllR2Objects(r2, prefix = BACKUP_KEY_PREFIX, include = null) {
  const objects = []
  let cursor
  for (;;) {
    const listOptions = { prefix }
    if (cursor) listOptions.cursor = cursor
    if (Array.isArray(include) && include.length > 0) listOptions.include = include
    const page = await r2.list(listOptions)
    if (Array.isArray(page?.objects)) {
      objects.push(...page.objects)
    }
    if (!page?.truncated || !page?.cursor) break
    cursor = page.cursor
  }
  return objects
}

async function resolveUniqueBackupKey(r2, now) {
  const baseKey = formatBackupKey(now)
  if (typeof r2.head !== 'function') return baseKey
  const exists = await r2.head(baseKey)
  if (!exists) return baseKey
  const stem = baseKey.slice(0, -'.json'.length)
  for (let i = 1; i < 100; i += 1) {
    const candidate = `${stem}-${i}.json`
    if (!(await r2.head(candidate))) return candidate
  }
  throw new Error('无法生成唯一的 R2 备份键名')
}

export async function pruneR2Backups(r2, {
  keepDays = 30,
  keepKey = null,
  prefix = BACKUP_KEY_PREFIX,
  nowMs = Date.now(),
} = {}) {
  if (!Number.isFinite(keepDays) || keepDays <= 0) return []
  const cutoff = nowMs - keepDays * 24 * 60 * 60 * 1000
  const objects = await listAllR2Objects(r2, prefix)
  const expiredKeys = []
  for (const obj of objects) {
    if (!isBackupKey(obj.key)) continue
    if (keepKey && obj.key === keepKey) continue
    const ts = parseBackupTimestampMs(obj.key, obj.uploaded)
    if (ts !== null && ts < cutoff) {
      expiredKeys.push(obj.key)
    }
  }
  if (expiredKeys.length === 0) return []

  for (let i = 0; i < expiredKeys.length; i += 500) {
    const slice = expiredKeys.slice(i, i + 500)
    await r2.delete(slice.length === 1 ? slice[0] : slice)
  }
  return expiredKeys
}

export async function createR2Backup(adapter, r2, {
  keepDays = 30,
  source = adapter?.dialect === 'sqlite' ? 'sqlite' : 'd1',
  now = new Date(),
} = {}) {
  if (!r2 || typeof r2.put !== 'function' || typeof r2.list !== 'function' || typeof r2.delete !== 'function') {
    throw new Error('未配置有效的 R2 存储绑定')
  }

  const { payload, consistency } = await exportLogicalBackup(adapter, { source, now })
  const body = JSON.stringify(payload)
  const bytes = new TextEncoder().encode(body).byteLength
  const totalRows = Object.values(payload.counts).reduce((sum, count) => sum + count, 0)
  const key = await resolveUniqueBackupKey(r2, now)

  await r2.put(key, body, {
    httpMetadata: {
      contentType: 'application/json; charset=utf-8',
      cacheControl: 'no-store',
    },
    customMetadata: {
      format: BACKUP_FORMAT,
      formatVersion: String(BACKUP_FORMAT_VERSION),
      schemaVersion: String(SCHEMA_VERSION),
      createdAt: payload.createdAt,
      tablesSha256: payload.integrity.tablesSha256,
      totalRows: String(totalRows),
      consistency,
      source,
    },
  })

  const removed = await pruneR2Backups(r2, {
    keepDays,
    keepKey: key,
    nowMs: now.getTime(),
  })

  return {
    key,
    name: key.slice(BACKUP_KEY_PREFIX.length),
    bytes,
    createdAt: payload.createdAt,
    counts: payload.counts,
    totalRows,
    consistency,
    tablesSha256: payload.integrity.tablesSha256,
    removed,
  }
}

export async function listR2Backups(r2, { limit = 50 } = {}) {
  if (!r2 || typeof r2.list !== 'function') return []
  const maxItems = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50))
  const objects = await listAllR2Objects(r2, BACKUP_KEY_PREFIX, ['customMetadata'])
  const managed = objects
    .filter((obj) => isBackupKey(obj.key))
    .map((obj) => ({
      key: obj.key,
      name: obj.key.slice(BACKUP_KEY_PREFIX.length),
      size: Number(obj.size ?? 0),
      uploaded: obj.uploaded instanceof Date ? obj.uploaded.toISOString() : (obj.uploaded || null),
      etag: obj.etag || null,
      metadata: obj.customMetadata ?? {},
    }))
    .sort((a, b) => b.name.localeCompare(a.name))
  return managed.slice(0, maxItems)
}

export async function getR2Backup(r2, name) {
  if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\')) {
    return { invalid: true, backup: null }
  }
  const key = `${BACKUP_KEY_PREFIX}${name}`
  if (!isBackupKey(key)) {
    return { invalid: true, backup: null }
  }
  if (!r2 || typeof r2.get !== 'function') {
    return { invalid: false, backup: null }
  }
  const obj = await r2.get(key)
  if (!obj) return { invalid: false, backup: null }
  const body = await obj.text()
  return {
    invalid: false,
    backup: {
      key,
      name,
      body,
      size: Number(obj.size ?? new TextEncoder().encode(body).byteLength),
      uploaded: obj.uploaded instanceof Date ? obj.uploaded.toISOString() : (obj.uploaded || null),
      metadata: obj.customMetadata ?? {},
    },
  }
}
