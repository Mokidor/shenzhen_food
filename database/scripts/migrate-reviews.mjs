/**
 * Add the user text-review table and indexes to an existing v2 database.
 * Idempotent and backed up before changing the runtime database.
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
CREATE TABLE IF NOT EXISTS shop_reviews (
  id TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 1000),
  status TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'hidden')),
  hidden_at TEXT,
  hidden_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, shop_id)
);
CREATE INDEX IF NOT EXISTS idx_shop_reviews_shop ON shop_reviews(shop_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_shop_reviews_user ON shop_reviews(user_id);
`

export function migrateReviews({ dbPath = process.env.SZMS_DB_PATH ?? DEFAULT_DB, backup = true, backupDir } = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let db = new DatabaseSync(resolved)
  let exists = false
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    exists = Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'shop_reviews'").get())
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
    const result = migrateReviews({ dbPath, backup: !hasFlag(argv, '--no-backup') })
    console.log(result.changed ? `shop_reviews 迁移完成；备份：${result.backup ?? '已跳过'}` : 'shop_reviews 已存在，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
