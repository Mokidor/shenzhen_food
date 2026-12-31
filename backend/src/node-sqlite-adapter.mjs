/**
 * Node-only async database adapter wrapping node:sqlite DatabaseSync so local
 * Node servers share the exact same async repository/community/app core as
 * Cloudflare Workers + D1, while retaining prepared statement caching and
 * PRAGMA data_version read-cache invalidation.
 */
import { DatabaseSync } from 'node:sqlite'

const READ_STATEMENT = /^\s*(SELECT|WITH|PRAGMA|EXPLAIN)\b/i
const RETURNING_CLAUSE = /\bRETURNING\b/i
const MAX_CACHED_STATEMENTS = 256

function shouldReadRows(item) {
  if (item.mode === 'all') return true
  if (item.mode === 'run') return false
  return READ_STATEMENT.test(item.sql) || RETURNING_CLAUSE.test(item.sql)
}

function toPlainRows(rows) {
  return rows.map((row) => ({ ...row }))
}

function normalizeParams(params = []) {
  return params.map((value) => (value === undefined ? null : value))
}

/**
 * @param {string} dbPath
 * @param {{ readOnly?: boolean, busyTimeoutMs?: number, wal?: boolean, foreignKeys?: boolean }} options
 */
export function createNodeSqliteAdapter(dbPath, options = {}) {
  const readOnly = Boolean(options.readOnly)
  const busyTimeoutMs = Number.isFinite(options.busyTimeoutMs) ? Math.max(0, Math.trunc(options.busyTimeoutMs)) : 5000
  const wal = options.wal ?? !readOnly
  const foreignKeys = options.foreignKeys ?? !readOnly

  const db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath)
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
  if (!readOnly) {
    if (wal) db.exec('PRAGMA journal_mode = WAL')
    if (foreignKeys) db.exec('PRAGMA foreign_keys = ON')
  }

  const statementCache = new Map()
  function prepare(sql) {
    const cached = statementCache.get(sql)
    if (cached) return cached
    const stmt = db.prepare(sql)
    if (statementCache.size >= MAX_CACHED_STATEMENTS) {
      statementCache.delete(statementCache.keys().next().value)
    }
    statementCache.set(sql, stmt)
    return stmt
  }

  const dataVersionStmt = db.prepare('PRAGMA data_version')

  function execStatement(item) {
    const params = normalizeParams(item.params)
    const stmt = prepare(item.sql)
    if (shouldReadRows(item)) {
      const results = toPlainRows(stmt.all(...params))
      return { results, changes: 0, lastRowId: null }
    }
    const info = stmt.run(...params)
    return {
      results: [],
      changes: Number(info?.changes ?? 0),
      lastRowId: info?.lastInsertRowid ?? null,
    }
  }

  return {
    dialect: 'sqlite',
    rawDb: db,
    dataVersion() {
      return dataVersionStmt.get()?.data_version ?? null
    },
    async all(sql, params = []) {
      return toPlainRows(prepare(sql).all(...normalizeParams(params)))
    },
    async first(sql, params = []) {
      const row = prepare(sql).get(...normalizeParams(params))
      return row === undefined ? null : { ...row }
    },
    async run(sql, params = []) {
      const info = prepare(sql).run(...normalizeParams(params))
      return {
        changes: Number(info?.changes ?? 0),
        lastRowId: info?.lastInsertRowid ?? null,
      }
    },
    async batch(statements) {
      if (!Array.isArray(statements) || statements.length === 0) return []
      if (readOnly) {
        return statements.map((item) => execStatement(item))
      }
      db.exec('BEGIN IMMEDIATE')
      try {
        const results = statements.map((item) => execStatement(item))
        db.exec('COMMIT')
        return results
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore rollback errors */ }
        throw error
      }
    },
    close() {
      statementCache.clear()
      db.close()
    },
  }
}
