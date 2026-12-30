/**
 * D1-safe SQL formatting helpers (zero `node:*` imports).
 *
 * Cloudflare D1 limits:
 * - Maximum SQL statement length: 100,000 bytes (100 KB). We enforce a
 *   conservative ceiling of 80,000 bytes per statement.
 * - Multi-line string literals can confuse line-based SQL file splitters; any
 *   string containing CR, LF, or NUL is emitted as `CAST(X'...' AS TEXT)` so
 *   every emitted SQL statement stays strictly single-line while preserving
 *   exact UTF-8 bytes.
 */

export const D1_MAX_STATEMENT_BYTES = 80_000

const encoder = new TextEncoder()

export function quotedIdent(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`
}

export function utf8ByteLength(text) {
  return encoder.encode(String(text)).length
}

function bytesToHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

/**
 * Format a JavaScript primitive into a single-line SQLite/D1 SQL literal.
 * @param {string | number | boolean | null | undefined} value
 */
export function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'NULL'
    return String(value)
  }
  const text = String(value)
  if (/[\r\n\0]/.test(text)) {
    const hex = bytesToHex(encoder.encode(text))
    return `CAST(X'${hex}' AS TEXT)`
  }
  return `'${text.replace(/'/g, "''")}'`
}

/**
 * Verify a SQL statement satisfies Cloudflare D1 size and transaction restrictions.
 * @param {string} sql
 * @param {number} [maxBytes]
 */
export function assertD1StatementSafe(sql, maxBytes = D1_MAX_STATEMENT_BYTES) {
  const bytes = utf8ByteLength(sql)
  if (bytes > maxBytes) {
    throw new Error(`单条 D1 SQL 语句超出安全上限（${bytes} > ${maxBytes} 字节）`)
  }
  if (/^\s*(?:BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/i.test(sql)) {
    throw new Error(`D1 SQL 文件禁止包含事务或 PRAGMA 语句：${sql.slice(0, 60)}`)
  }
  return sql
}
