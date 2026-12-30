/**
 * Add external login identity and OAuth state tables to an existing v2 DB.
 * Additive and idempotent; a backup is made before the first change.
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
CREATE TABLE IF NOT EXISTS auth_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'wechat' CHECK (provider IN ('wechat')),
  channel TEXT NOT NULL CHECK (channel IN ('service_account', 'website_app')),
  app_id TEXT NOT NULL,
  openid TEXT NOT NULL,
  unionid TEXT,
  nickname TEXT,
  avatar_url TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_login_at TEXT,
  UNIQUE (provider, app_id, openid),
  UNIQUE (user_id, channel)
);
CREATE INDEX IF NOT EXISTS idx_auth_identities_user ON auth_identities(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_identities_unionid ON auth_identities(provider, unionid);

CREATE TABLE IF NOT EXISTS oauth_states (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'wechat' CHECK (provider IN ('wechat')),
  channel TEXT NOT NULL CHECK (channel IN ('service_account', 'website_app')),
  mode TEXT NOT NULL CHECK (mode IN ('login', 'bind')),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  invite_id TEXT REFERENCES invite_codes(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON oauth_states(expires_at);
`

export function migrateWechat({ dbPath = process.env.SZMS_DB_PATH ?? DEFAULT_DB, backup = true, backupDir } = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let db = new DatabaseSync(resolved)
  let complete = false
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
    complete = tables.has('auth_identities') && tables.has('oauth_states')
  } finally {
    db.close()
  }
  if (complete) return { changed: false, backup: null }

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
    const result = migrateWechat({ dbPath, backup: !hasFlag(argv, '--no-backup') })
    console.log(result.changed ? `微信身份表迁移完成；备份：${result.backup ?? '已跳过'}` : '微信身份表已存在，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
