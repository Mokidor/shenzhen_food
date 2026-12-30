/**
 * Move old shop-level votes to recommendation-level voting.
 *
 * Old votes on a shop with exactly one published recommendation move to that
 * recommendation. Old votes that already named a recommendation stay attached
 * to it. Shop votes that cannot be attributed to one dish (multi-recommendation
 * shops) are preserved in legacy_shop_votes and counted only in shop totals.
 *
 * Idempotent and backed up before changing the runtime database.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { backupDatabase } from './backup-db.mjs'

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

CREATE TABLE IF NOT EXISTS legacy_shop_votes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, shop_id)
);

CREATE INDEX IF NOT EXISTS idx_legacy_shop_votes_shop ON legacy_shop_votes(shop_id);
`

function viewDefinition() {
  const schema = readFileSync(SCHEMA_PATH, 'utf8')
  const match = schema.match(/CREATE VIEW shop_stats[\s\S]*?;\n/)
  if (!match) throw new Error('找不到 shop_stats 视图定义')
  return match[0].trimEnd().replace(/;$/, '')
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

export function migrateVotes({ dbPath = DEFAULT_DB, backup = true, backupDir } = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let db = new DatabaseSync(resolved)
  let hasOldVotes = false
  let hasNewTables = false
  let viewUpToDate = false
  try {
    hasOldVotes = tableExists(db, 'votes')
    hasNewTables = tableExists(db, 'recommendation_votes') && tableExists(db, 'legacy_shop_votes')
    const view = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'shop_stats'").get()
    viewUpToDate = Boolean(view?.sql?.includes('recommendation_votes')
      && view.sql.includes('legacy_shop_votes')
      && view.sql.includes('legacy_like_count'))
  } finally {
    db.close()
  }

  if (!hasOldVotes && hasNewTables && viewUpToDate) return { changed: false, backup: null }

  const backupPath = backup ? backupDatabase({ dbPath: resolved, backupDir }).path : null
  db = new DatabaseSync(resolved)
  try {
    db.exec('BEGIN IMMEDIATE')
    db.exec(DDL)
    db.exec('DROP VIEW IF EXISTS shop_stats')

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
      const publishedCount = db.prepare(`
        SELECT COUNT(*) AS count FROM recommendations
        WHERE shop_id = ? AND status = 'published'
      `)
      const solePublished = db.prepare(`
        SELECT id FROM recommendations
        WHERE shop_id = ? AND status = 'published'
      `)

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

    db.exec(viewDefinition())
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
    const result = migrateVotes({ dbPath: process.argv[2] })
    console.log(result.changed ? `推荐级投票迁移完成；备份：${result.backup}` : '投票已是推荐级结构，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
