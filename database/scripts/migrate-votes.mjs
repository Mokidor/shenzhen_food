/**
 * Move old shop-level votes (`votes`, and pre-upstream `guest_votes` if present)
 * to recommendation-level voting (`recommendation_votes`,
 * `guest_recommendation_votes`, `legacy_shop_votes`), ensure `shop_checkins`,
 * covering indexes, status-scoped sheet unique indexes, and latest `shop_stats`.
 *
 * Idempotent and backed up before changing the runtime database.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { backupDatabase } from './backup-db.mjs'
import { hasFlag, parseFlag } from '../lib/cli-args.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')
const SCHEMA_PATH = resolve(HERE, '../schema-v2.sql')

const DDL = `
CREATE TABLE IF NOT EXISTS recommendation_votes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recommendation_id TEXT NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
  value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, recommendation_id)
);

CREATE INDEX IF NOT EXISTS idx_recommendation_votes_recommendation
  ON recommendation_votes(recommendation_id);
CREATE INDEX IF NOT EXISTS idx_recommendation_votes_rec_value
  ON recommendation_votes(recommendation_id, value);

CREATE TABLE IF NOT EXISTS guest_recommendation_votes (
  guest_hash TEXT NOT NULL,
  recommendation_id TEXT NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
  value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (guest_hash, recommendation_id)
);

CREATE INDEX IF NOT EXISTS idx_guest_recommendation_votes_rec
  ON guest_recommendation_votes(recommendation_id, value);

CREATE TABLE IF NOT EXISTS legacy_shop_votes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, shop_id)
);

CREATE INDEX IF NOT EXISTS idx_legacy_shop_votes_shop ON legacy_shop_votes(shop_id);
CREATE INDEX IF NOT EXISTS idx_legacy_shop_votes_shop_value ON legacy_shop_votes(shop_id, value);

CREATE TABLE IF NOT EXISTS shop_checkins (
  actor_key TEXT NOT NULL,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (actor_key, shop_id),
  CHECK ((user_id IS NOT NULL AND actor_key = 'user:' || user_id)
      OR (user_id IS NULL AND SUBSTR(actor_key, 1, 6) = 'guest:' AND LENGTH(actor_key) > 6))
);

CREATE INDEX IF NOT EXISTS idx_shop_checkins_shop ON shop_checkins(shop_id);
CREATE INDEX IF NOT EXISTS idx_shop_checkins_user ON shop_checkins(user_id);
CREATE INDEX IF NOT EXISTS idx_submissions_submitter_status ON submissions(submitter_user_id, status);
`

export function extractShopStatsViewDefinition(schemaPath = SCHEMA_PATH) {
  const schema = readFileSync(schemaPath, 'utf8')
  const match = schema.match(/CREATE VIEW(?:\s+IF\s+NOT\s+EXISTS)?\s+shop_stats[\s\S]*?;(?:\r?\n|$)/)
  if (!match) throw new Error('找不到 shop_stats 视图定义')
  return match[0].trimEnd().replace(/;$/, '')
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

export function migrateVotes({ dbPath = process.env.SZMS_DB_PATH ?? DEFAULT_DB, backup = true, backupDir } = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let db = new DatabaseSync(resolved)
  let hasOldVotes = false
  let hasOldGuestVotes = false
  let hasNewTables = false
  let hasCoveringIndexes = false
  let needsRecIdxUpdate = false
  let needsReportIdxUpdate = false
  let viewUpToDate = false

  try {
    db.exec('PRAGMA busy_timeout = 10000')
    if (!tableExists(db, 'shops') || !tableExists(db, 'recommendations')) {
      throw new Error(`目标数据库缺少 shops/recommendations 表，不是有效的 v2 运行库：${resolved}`)
    }
    hasOldVotes = tableExists(db, 'votes')
    hasOldGuestVotes = tableExists(db, 'guest_votes')
    hasNewTables = tableExists(db, 'recommendation_votes')
      && tableExists(db, 'guest_recommendation_votes')
      && tableExists(db, 'legacy_shop_votes')
      && tableExists(db, 'shop_checkins')

    const indexes = new Map(
      db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index'").all()
        .map((row) => [row.name, row.sql ?? '']),
    )
    hasCoveringIndexes = indexes.has('idx_recommendation_votes_rec_value')
      && indexes.has('idx_guest_recommendation_votes_rec')
      && indexes.has('idx_legacy_shop_votes_shop_value')
      && indexes.has('idx_shop_checkins_shop')
      && indexes.has('idx_submissions_submitter_status')

    const recIdxSql = indexes.get('ux_recommendations_sheet_row') ?? ''
    needsRecIdxUpdate = Boolean(recIdxSql) && !recIdxSql.includes("status = 'published'")
    const reportIdxSql = indexes.get('ux_reports_sheet_row') ?? ''
    needsReportIdxUpdate = Boolean(reportIdxSql) && !reportIdxSql.includes("status = 'published'")

    const view = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'shop_stats'").get()
    const viewSql = view?.sql ?? ''
    viewUpToDate = Boolean(
      viewSql.includes('recommendation_votes')
        && viewSql.includes('guest_recommendation_votes')
        && viewSql.includes('legacy_shop_votes')
        && viewSql.includes('legacy_like_count')
        && viewSql.includes('site_checkin_count'),
    )
  } finally {
    db.close()
  }

  if (
    !hasOldVotes
    && !hasOldGuestVotes
    && hasNewTables
    && hasCoveringIndexes
    && !needsRecIdxUpdate
    && !needsReportIdxUpdate
    && viewUpToDate
  ) {
    return { changed: false, backup: null }
  }

  const backupPath = backup ? backupDatabase({ dbPath: resolved, backupDir }).path : null
  db = new DatabaseSync(resolved)
  let inTransaction = false
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('BEGIN IMMEDIATE')
    inTransaction = true

    db.exec(DDL)
    db.exec('DROP VIEW IF EXISTS shop_stats')

    const publishedCount = db.prepare(`
      SELECT COUNT(*) AS count FROM recommendations
      WHERE shop_id = ? AND status = 'published'
    `)
    const solePublished = db.prepare(`
      SELECT id FROM recommendations
      WHERE shop_id = ? AND status = 'published'
    `)

    if (hasOldVotes) {
      const oldColumns = new Set(db.prepare('PRAGMA table_info(votes)').all().map((column) => column.name))
      const valueExpr = oldColumns.has('value') ? 'value' : '1'
      const recommendationExpr = oldColumns.has('recommendation_id') ? 'recommendation_id' : 'NULL'
      const createdExpr = oldColumns.has('created_at') ? 'created_at' : 'NULL'
      const oldVotes = db.prepare(`
        SELECT user_id, shop_id, ${valueExpr} AS value,
               ${recommendationExpr} AS recommendation_id,
               ${createdExpr} AS created_at
        FROM votes
        ORDER BY user_id ASC, shop_id ASC
      `).all()

      const insertRecommendationVote = db.prepare(`
        INSERT OR IGNORE INTO recommendation_votes(user_id, recommendation_id, value, created_at)
        VALUES (?, ?, ?, ?)
      `)
      const insertLegacyVote = db.prepare(`
        INSERT OR IGNORE INTO legacy_shop_votes(user_id, shop_id, value, created_at)
        VALUES (?, ?, ?, ?)
      `)
      const recommendationById = db.prepare('SELECT id FROM recommendations WHERE id = ?')

      for (const row of oldVotes) {
        const value = Number(row.value) === -1 ? -1 : 1
        const createdAt = row.created_at || new Date().toISOString()
        const tagged = row.recommendation_id && recommendationById.get(row.recommendation_id)
        if (tagged) {
          insertRecommendationVote.run(row.user_id, tagged.id, value, createdAt)
          continue
        }
        const count = publishedCount.get(row.shop_id).count
        if (count === 1) {
          const sole = solePublished.get(row.shop_id)
          insertRecommendationVote.run(row.user_id, sole.id, value, createdAt)
        } else {
          insertLegacyVote.run(row.user_id, row.shop_id, value, createdAt)
        }
      }
      db.exec('DROP TABLE votes')
    }

    if (hasOldGuestVotes) {
      const oldGuestVotes = db.prepare(`
        SELECT guest_hash, shop_id, value, created_at
        FROM guest_votes
        ORDER BY guest_hash ASC, shop_id ASC
      `).all()
      const insertGuestRecVote = db.prepare(`
        INSERT OR IGNORE INTO guest_recommendation_votes(guest_hash, recommendation_id, value, created_at)
        VALUES (?, ?, ?, ?)
      `)
      for (const row of oldGuestVotes) {
        const value = Number(row.value) === -1 ? -1 : 1
        const createdAt = row.created_at || new Date().toISOString()
        if (publishedCount.get(row.shop_id).count === 1) {
          const sole = solePublished.get(row.shop_id)
          insertGuestRecVote.run(row.guest_hash, sole.id, value, createdAt)
        }
      }
      db.exec('DROP TABLE guest_votes')
    }

    if (needsRecIdxUpdate) {
      db.exec('DROP INDEX IF EXISTS ux_recommendations_sheet_row')
      db.exec(`
        CREATE UNIQUE INDEX ux_recommendations_sheet_row
          ON recommendations(source_tab, source_row) WHERE origin = 'sheet' AND status = 'published'
      `)
    }
    if (needsReportIdxUpdate) {
      db.exec('DROP INDEX IF EXISTS ux_reports_sheet_row')
      db.exec(`
        CREATE UNIQUE INDEX ux_reports_sheet_row
          ON reports(source_tab, source_row) WHERE origin = 'sheet' AND status = 'published'
      `)
    }

    db.exec(extractShopStatsViewDefinition())
    db.exec('COMMIT')
    inTransaction = false

    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check
    if (integrity !== 'ok') throw new Error(`迁移后完整性检查失败：${integrity}`)
  } catch (error) {
    if (inTransaction) {
      try { db.exec('ROLLBACK') } catch { /* no active transaction */ }
    }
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
    const result = migrateVotes({
      dbPath,
      backup: !hasFlag(argv, '--no-backup'),
    })
    console.log(result.changed ? `推荐级投票与互动表迁移完成；备份：${result.backup ?? '已跳过'}` : '投票与互动表已是最新结构，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
