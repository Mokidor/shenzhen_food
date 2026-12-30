/**
 * Incrementally import a source snapshot into the running v2 database.
 *
 * Source-derived rows are upserted by their stable ids; source rows that
 * disappear are hidden, never deleted. Shops previously hidden by sync are
 * resurrected to `active` if they reappear in the source snapshot, while
 * `status = 'merged'` (admin-merged or BRAND_ALIASES stubs) is preserved.
 *
 * Community & guest tables (`users`, `invite_codes`, `auth_identities`,
 * `oauth_states`, `sessions`, `submissions`, `recommendation_votes`,
 * `guest_recommendation_votes`, `legacy_shop_votes`, `shop_checkins`,
 * `shop_reviews`, `source_commenter_accounts`, `moderation_log`) and
 * user-origin content are preserved. `source_reviews` is rebuilt from the
 * approved commenter mapping after each source merge.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from './build-v2.mjs'
import { backupDatabase } from './backup-db.mjs'
import { extractSourceFollowups } from './source-reviews.mjs'
import { hasFlag, parseFlag } from '../lib/cli-args.mjs'
import {
  formatShopBaseSearchText,
  formatUserRecommendationSearchText,
  SOURCE_APP_META_KEYS,
} from '../lib/sheet-normalize.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SOURCE = resolve(HERE, '../source/sheet-data.json')
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')

const REPLACE_SOURCE_TABLES = [
  'categories', 'districts', 'source_tabs',
  'tips', 'actions', 'likes_entries', 'about_notes',
]

function nowIso() {
  return new Date().toISOString()
}

function quoted(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`
}

function insertRow(db, table, row) {
  const columns = Object.keys(row)
  const sql = `INSERT INTO ${quoted(table)} (${columns.map(quoted).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
  db.prepare(sql).run(...columns.map((column) => row[column]))
}

function checkMassHideGuard(runtime, shadowRecIds, { force = false, maxHideRatio = 0.2, minHideThreshold = 20 } = {}) {
  if (force) return
  const published = runtime.prepare(
    "SELECT id FROM recommendations WHERE origin = 'sheet' AND status = 'published'",
  ).all()
  if (published.length === 0) return
  let newlyHidden = 0
  for (const row of published) {
    if (!shadowRecIds.has(row.id)) newlyHidden += 1
  }
  if (newlyHidden > minHideThreshold && newlyHidden / published.length > maxHideRatio) {
    throw new Error(
      `大面积隐藏保护已中止同步：本次将隐藏 ${newlyHidden}/${published.length} 条源推荐（超过阈值 ${minHideThreshold} 条且 ${(maxHideRatio * 100).toFixed(0)}%）；请确认快照完整后如确需执行再传 --force。`,
    )
  }
}

function syncSource(runtime, shadow, { sourcePath, force = false, maxHideRatio = 0.2, minHideThreshold = 20 } = {}) {
  const shadowRecs = shadow.prepare('SELECT * FROM recommendations').all()
  const shadowRecIds = new Set(shadowRecs.map((row) => row.id))
  checkMassHideGuard(runtime, shadowRecIds, { force, maxHideRatio, minHideThreshold })

  runtime.exec('BEGIN IMMEDIATE')
  try {
    // Sync source-owned app_meta keys: upsert incoming keys and remove any
    // source-owned key (e.g. cleared summary_note) that disappeared from source,
    // while keeping runtime-only keys (`last_sync_*`, etc.) intact.
    const incomingMeta = shadow.prepare('SELECT key, value FROM app_meta').all()
    const incomingMetaKeys = new Set(incomingMeta.map((row) => row.key))
    const upsertMeta = runtime.prepare('INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)')
    for (const row of incomingMeta) {
      upsertMeta.run(row.key, row.value)
    }
    const deleteMeta = runtime.prepare('DELETE FROM app_meta WHERE key = ?')
    for (const key of SOURCE_APP_META_KEYS) {
      if (!incomingMetaKeys.has(key)) {
        deleteMeta.run(key)
      }
    }

    // Reference tables are a pure projection of the source snapshot.
    for (const table of REPLACE_SOURCE_TABLES) {
      runtime.exec(`DELETE FROM ${quoted(table)}`)
      const rows = shadow.prepare(`SELECT * FROM ${quoted(table)}`).all()
      for (const row of rows) insertRow(runtime, table, row)
    }

    const stats = {
      shops: { inserted: 0, updated: 0, resurrected: 0, hidden: 0 },
      recommendations: { inserted: 0, updated: 0, hidden: 0 },
      reports: { inserted: 0, updated: 0, hidden: 0 },
    }
    const now = nowIso()

    // Canonical source shops: insert/update non-merged shops FIRST, then
    // BRAND_ALIASES `status='merged'` stubs so FK `merged_into -> shops(id)` is
    // always satisfied. Resurrect previously hidden shops back to `excluded.status`
    // (`active`), while NEVER overwriting an existing `status = 'merged'` shop.
    const shadowShops = shadow.prepare('SELECT * FROM shops').all()
    const orderedShadowShops = [
      ...shadowShops.filter((row) => row.status !== 'merged'),
      ...shadowShops.filter((row) => row.status === 'merged'),
    ]
    const shadowShopIds = new Set(shadowShops.map((row) => row.id))
    const selectShop = runtime.prepare('SELECT origin, status, merged_into FROM shops WHERE id = ?')
    const updateShop = runtime.prepare(`
      UPDATE shops SET
        name = ?, normalized_name = ?, district = ?, address = ?, category = ?,
        scope = ?, brand = ?, search_text = ?, sort_order = ?,
        status = CASE WHEN status = 'merged' THEN 'merged' ELSE ? END,
        merged_into = CASE WHEN status = 'merged' THEN merged_into ELSE ? END,
        updated_at = ?
      WHERE id = ?
    `)
    for (const row of orderedShadowShops) {
      const existing = selectShop.get(row.id)
      if (existing && existing.origin !== 'sheet') {
        throw new Error(`源店铺 id 与社区店铺冲突：${row.id}`)
      }
      if (existing) {
        updateShop.run(
          row.name, row.normalized_name, row.district, row.address, row.category,
          row.scope, row.brand, row.search_text, row.sort_order,
          row.status, row.merged_into ?? null, now, row.id,
        )
        stats.shops.updated += 1
        if (existing.status === 'hidden' && row.status === 'active') {
          stats.shops.resurrected += 1
        }
      } else {
        insertRow(runtime, 'shops', row)
        stats.shops.inserted += 1
      }
    }

    // Source recommendations: hide removed rows FIRST so (source_tab, source_row)
    // partial unique index (status = 'published') is freed before inserting new ids.
    const hideRec = runtime.prepare("UPDATE recommendations SET status = 'hidden', updated_at = ? WHERE id = ?")
    for (const row of runtime.prepare("SELECT id FROM recommendations WHERE origin = 'sheet' AND status = 'published'").all()) {
      if (!shadowRecIds.has(row.id)) {
        hideRec.run(now, row.id)
        stats.recommendations.hidden += 1
      }
    }
    const selectRec = runtime.prepare('SELECT origin FROM recommendations WHERE id = ?')
    const updateRec = runtime.prepare(`
      UPDATE recommendations SET
        shop_id = ?, recommender_name = ?, source_tab = ?, source_row = ?,
        item = ?, address = ?, dishes = ?, price = ?, notes = ?, good_notes = ?,
        bad_notes = ?, extra_notes = ?, source_feedback_count = ?, source_praise = ?,
        source_criticism = ?, source_likes_sheet = ?, source_likes_log = ?, source_checkins = ?,
        sort_order = ?, raw = ?, status = 'published', updated_at = ?
      WHERE id = ?
    `)
    for (const row of shadowRecs) {
      const existing = selectRec.get(row.id)
      if (existing && existing.origin !== 'sheet') {
        throw new Error(`源推荐 id 与社区推荐冲突：${row.id}`)
      }
      if (existing) {
        updateRec.run(
          row.shop_id, row.recommender_name, row.source_tab, row.source_row,
          row.item, row.address, row.dishes, row.price, row.notes, row.good_notes,
          row.bad_notes, row.extra_notes, row.source_feedback_count, row.source_praise,
          row.source_criticism, row.source_likes_sheet, row.source_likes_log, row.source_checkins,
          row.sort_order, row.raw, now, row.id,
        )
        stats.recommendations.updated += 1
      } else {
        insertRow(runtime, 'recommendations', row)
        stats.recommendations.inserted += 1
      }
    }

    // Re-apply approved source-commenter follow-up extraction after source text reset.
    const runtimeTables = new Set(
      runtime.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    )
    if (runtimeTables.has('source_commenter_accounts') && runtimeTables.has('source_reviews')) {
      const extraction = extractSourceFollowups(runtime, { sourcePath })
      stats.sourceReviews = { extracted: extraction.reviews }
    } else {
      stats.sourceReviews = { extracted: 0 }
    }

    // Source reports: hide removed rows first, then upsert.
    const shadowReports = shadow.prepare('SELECT * FROM reports').all()
    const shadowReportIds = new Set(shadowReports.map((row) => row.id))
    const hideReport = runtime.prepare("UPDATE reports SET status = 'hidden', updated_at = ? WHERE id = ?")
    for (const row of runtime.prepare("SELECT id FROM reports WHERE origin = 'sheet' AND status = 'published'").all()) {
      if (!shadowReportIds.has(row.id)) {
        hideReport.run(now, row.id)
        stats.reports.hidden += 1
      }
    }
    const selectReport = runtime.prepare('SELECT origin FROM reports WHERE id = ?')
    const updateReport = runtime.prepare(`
      UPDATE reports SET
        target_kind = ?, shop_id = ?, target_label = ?, target_normalized = ?,
        name = ?, normalized_name = ?, address = ?, avoid_dishes = ?,
        reporter_user_id = ?, reporter_name = ?, image = ?, feedback = ?, extra = ?,
        source_tab = ?, source_row = ?, raw = ?, status = 'published', updated_at = ?
      WHERE id = ?
    `)
    for (const row of shadowReports) {
      const existing = selectReport.get(row.id)
      if (existing && existing.origin !== 'sheet') {
        throw new Error(`源避雷 id 与社区避雷冲突：${row.id}`)
      }
      if (existing) {
        updateReport.run(
          row.target_kind, row.shop_id, row.target_label, row.target_normalized,
          row.name, row.normalized_name, row.address, row.avoid_dishes,
          row.reporter_user_id, row.reporter_name, row.image, row.feedback, row.extra,
          row.source_tab, row.source_row, row.raw, now, row.id,
        )
        stats.reports.updated += 1
      } else {
        insertRow(runtime, 'reports', row)
        stats.reports.inserted += 1
      }
    }

    // Hide disappeared source shops that have zero remaining published
    // recommendations and zero remaining published reports.
    const hasPublishedRec = runtime.prepare(
      "SELECT 1 FROM recommendations WHERE shop_id = ? AND status = 'published' LIMIT 1",
    )
    const hasPublishedReport = runtime.prepare(
      "SELECT 1 FROM reports WHERE shop_id = ? AND status = 'published' LIMIT 1",
    )
    const hideShop = runtime.prepare("UPDATE shops SET status = 'hidden', updated_at = ? WHERE id = ?")
    const userRecs = runtime.prepare(`
      SELECT item, dishes, price, recommender_name, notes, good_notes, bad_notes, extra_notes
      FROM recommendations
      WHERE shop_id = ? AND origin = 'user' AND status = 'published'
    `)
    const updateSearch = runtime.prepare('UPDATE shops SET search_text = ? WHERE id = ?')

    for (const shop of runtime.prepare(`
      SELECT id, name, district, address, category
      FROM shops
      WHERE origin = 'sheet' AND status = 'active'
    `).all()) {
      if (shadowShopIds.has(shop.id)) continue
      const stillHasRec = hasPublishedRec.get(shop.id) !== undefined
      const stillHasReport = hasPublishedReport.get(shop.id) !== undefined
      if (!stillHasRec && !stillHasReport) {
        hideShop.run(now, shop.id)
        stats.shops.hidden += 1
      } else if (stillHasRec) {
        const extras = userRecs.all(shop.id)
          .map((rec) => formatUserRecommendationSearchText(rec, shop.category))
          .filter(Boolean)
        const rebuilt = [formatShopBaseSearchText(shop), ...extras].filter(Boolean).join(' | ')
        updateSearch.run(rebuilt, shop.id)
      }
    }

    // Re-append user recommendation search terms using the unified formatter.
    for (const row of shadowShops) {
      const extras = userRecs.all(row.id)
        .map((rec) => formatUserRecommendationSearchText(rec, row.category))
        .filter(Boolean)
      if (extras.length === 0) continue
      const base = row.search_text || ''
      const merged = [base, ...extras].filter(Boolean).join(' | ')
      updateSearch.run(merged, row.id)
    }

    runtime.exec('COMMIT')
    return stats
  } catch (error) {
    try { runtime.exec('ROLLBACK') } catch { /* ignore */ }
    throw error
  }
}

/**
 * @param {{
 *   sourcePath?: string,
 *   dbPath?: string,
 *   backup?: boolean,
 *   backupDir?: string,
 *   keepDays?: number,
 *   ifChanged?: boolean,
 *   force?: boolean,
 *   maxHideRatio?: number,
 *   minHideThreshold?: number,
 *   allowMissingTabs?: boolean,
 * }} options
 */
export function importSourceDatabase(options = {}) {
  const sourcePath = resolve(options.sourcePath ?? DEFAULT_SOURCE)
  const dbPath = resolve(options.dbPath ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB)
  const ifChanged = Boolean(options.ifChanged)
  if (!existsSync(sourcePath)) {
    throw new Error(`源快照不存在：${sourcePath}。请先运行 pnpm fetch:sheet。`)
  }
  if (!existsSync(dbPath)) {
    throw new Error(`数据库不存在：${dbPath}。首次部署请先运行 pnpm build:db。`)
  }

  const workDir = mkdtempSync(join(tmpdir(), 'szms-import-'))
  const shadowPath = join(workDir, 'shadow.sqlite')
  let shadow = null
  let runtime = null
  try {
    const built = buildV2Database({
      sourcePath,
      dbPath: shadowPath,
      allowMissingTabs: options.allowMissingTabs,
    })
    const contentHash = built.contentHash

    // Read existing runtime content hash read-only before deciding whether to
    // take a backup or open a write transaction.
    let previousHash = null
    const reader = new DatabaseSync(dbPath, { readOnly: true })
    try {
      reader.exec('PRAGMA busy_timeout = 10000')
      previousHash = reader.prepare("SELECT value FROM app_meta WHERE key = 'source_content_hash'").get()?.value ?? null
    } finally {
      reader.close()
    }

    if (ifChanged && previousHash && previousHash === contentHash) {
      return {
        changed: false,
        skipped: true,
        contentHash,
        shops: { inserted: 0, updated: 0, resurrected: 0, hidden: 0 },
        recommendations: { inserted: 0, updated: 0, hidden: 0 },
        reports: { inserted: 0, updated: 0, hidden: 0 },
        sourceReviews: { extracted: 0 },
        backup: null,
      }
    }

    // Run mass-hide guard read-only BEFORE taking a backup so an aborted run
    // never wastes disk or prunes older backups.
    shadow = new DatabaseSync(shadowPath, { readOnly: true })
    const shadowRecIds = new Set(shadow.prepare('SELECT id FROM recommendations').all().map((row) => row.id))
    const guardReader = new DatabaseSync(dbPath, { readOnly: true })
    try {
      guardReader.exec('PRAGMA busy_timeout = 10000')
      checkMassHideGuard(guardReader, shadowRecIds, {
        force: Boolean(options.force),
        maxHideRatio: options.maxHideRatio ?? 0.2,
        minHideThreshold: options.minHideThreshold ?? 20,
      })
    } finally {
      guardReader.close()
    }

    let backup = null
    if (options.backup !== false) {
      backup = backupDatabase({
        dbPath,
        backupDir: options.backupDir,
        keepDays: options.keepDays,
      })
    }

    runtime = new DatabaseSync(dbPath)
    runtime.exec('PRAGMA busy_timeout = 10000')
    runtime.exec('PRAGMA journal_mode = WAL')
    runtime.exec('PRAGMA foreign_keys = ON')
    const stats = syncSource(runtime, shadow, {
      sourcePath,
      force: Boolean(options.force),
      maxHideRatio: options.maxHideRatio ?? 0.2,
      minHideThreshold: options.minHideThreshold ?? 20,
    })
    return {
      changed: previousHash !== contentHash,
      skipped: false,
      contentHash,
      ...stats,
      backup: backup?.path ?? null,
    }
  } finally {
    try { runtime?.close() } catch { /* ignore */ }
    try { shadow?.close() } catch { /* ignore */ }
    rmSync(workDir, { recursive: true, force: true })
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const argv = process.argv.slice(2)
  const result = importSourceDatabase({
    sourcePath: parseFlag(argv, '--source', process.env.SZMS_SOURCE_PATH ?? DEFAULT_SOURCE),
    dbPath: parseFlag(argv, '--db', process.env.SZMS_DB_PATH ?? DEFAULT_DB),
    backup: !hasFlag(argv, '--no-backup'),
    ifChanged: hasFlag(argv, '--if-changed'),
    force: hasFlag(argv, '--force'),
  })
  if (result.skipped) {
    console.log(`源数据未变化（source_content_hash=${result.contentHash}），已跳过备份与写库`)
  } else {
    console.log('源数据增量同步完成（社区/用户/游客数据保留）')
    console.log(`  contentHash=${result.contentHash}`)
    console.log(`  店铺：新增 ${result.shops.inserted} / 更新 ${result.shops.updated} / 复活 ${result.shops.resurrected} / 隐藏 ${result.shops.hidden}`)
    console.log(`  推荐：新增 ${result.recommendations.inserted} / 更新 ${result.recommendations.updated} / 隐藏 ${result.recommendations.hidden}`)
    console.log(`  避雷：新增 ${result.reports.inserted} / 更新 ${result.reports.updated} / 隐藏 ${result.reports.hidden}`)
    console.log(`  原表追评：提取 ${result.sourceReviews?.extracted ?? 0} 条`)
    if (result.backup) console.log(`  导入前备份：${result.backup}`)
  }
}
