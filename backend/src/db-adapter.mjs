/**
 * Minimal async database adapter interface shared between Cloudflare D1 and
 * local Node SQLite (node-sqlite-adapter.mjs).
 *
 * Zero node:* imports — safe for Cloudflare Workers and Pages Functions.
 */

function bindStatement(d1, sql, params = []) {
  const stmt = d1.prepare(sql)
  if (params.length === 0) return stmt
  const normalized = params.map((value) => (value === undefined ? null : value))
  return stmt.bind(...normalized)
}

/**
 * Wrap a Cloudflare D1Database binding into the unified async DbAdapter interface.
 *
 * @param {{ prepare: Function, batch: Function }} d1
 */
export function createD1Adapter(d1) {
  if (!d1 || typeof d1.prepare !== 'function' || typeof d1.batch !== 'function') {
    throw new Error('无效的 Cloudflare D1 绑定：缺少 prepare/batch 方法')
  }

  return {
    dialect: 'd1',
    dataVersion: null,
    async all(sql, params = []) {
      const response = await bindStatement(d1, sql, params).all()
      return Array.isArray(response?.results) ? response.results : []
    },
    async first(sql, params = []) {
      const row = await bindStatement(d1, sql, params).first()
      return row === undefined ? null : row
    },
    async run(sql, params = []) {
      const response = await bindStatement(d1, sql, params).run()
      return {
        changes: Number(response?.meta?.changes ?? 0),
        lastRowId: response?.meta?.last_row_id ?? null,
      }
    },
    async batch(statements) {
      if (!Array.isArray(statements) || statements.length === 0) return []
      const prepared = statements.map((item) => bindStatement(d1, item.sql, item.params ?? []))
      const responses = await d1.batch(prepared)
      return responses.map((response) => ({
        results: Array.isArray(response?.results) ? response.results : [],
        changes: Number(response?.meta?.changes ?? 0),
        lastRowId: response?.meta?.last_row_id ?? null,
      }))
    },
    close() {
      // D1 binding lifecycle is managed by the Cloudflare runtime.
    },
  }
}
