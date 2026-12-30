/**
 * Add the source-commenter mapping and extracted source-review tables.
 * Idempotent; backed up before changing the runtime database.
 */
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { backupDatabase } from './backup-db.mjs'
import { hasFlag, parseFlag } from '../lib/cli-args.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')

const DDL = `
CREATE TABLE IF NOT EXISTS source_commenter_accounts (
  normalized_name TEXT PRIMARY KEY,
  author_name TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_source_commenter_accounts_user
  ON source_commenter_accounts(user_id);

CREATE TABLE IF NOT EXISTS source_reviews (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  recommendation_id TEXT REFERENCES recommendations(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  content TEXT NOT NULL,
  source_tab TEXT,
  source_row INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_source_reviews_shop ON source_reviews(shop_id);
CREATE INDEX IF NOT EXISTS idx_source_reviews_recommendation ON source_reviews(recommendation_id);
CREATE INDEX IF NOT EXISTS idx_source_reviews_user ON source_reviews(user_id);
`

export function migrateSourceReviews({ dbPath = process.env.SZMS_DB_PATH ?? DEFAULT_DB, backup = true, backupDir } = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let db = new DatabaseSync(resolved)
  let exists = false
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
    exists = tables.has('source_commenter_accounts') && tables.has('source_reviews')
  } finally {
    db.close()
  }
  if (exists) return { changed: false, backup: null }

  const backupPath = backup ? backupDatabase({ dbPath: resolved, backupDir }).path : null
  db = new DatabaseSync(resolved)
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('BEGIN IMMEDIATE')
    db.exec(DDL)
    db.exec('COMMIT')
    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check
    if (integrity !== 'ok') throw new Error(`迁移后完整性检查失败：${integrity}`)
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* no active transaction */ }
    throw error
  } finally {
    db.close()
  }
  return { changed: true, backup: backupPath }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    const argv = process.argv.slice(2)
    const flagDb = parseFlag(argv, '--db', undefined)
    const positionalDb = argv.find((token) => !token.startsWith('--'))
    const dbPath = flagDb ?? positionalDb ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB
    const result = migrateSourceReviews({ dbPath, backup: !hasFlag(argv, '--no-backup') })
    console.log(result.changed ? `source_reviews 迁移完成；备份：${result.backup ?? '已跳过'}` : 'source_reviews 已存在，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
