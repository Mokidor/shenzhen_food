/**
 * Export idempotent Cloudflare D1 initialization & incremental source-sync SQL
 * from either the Tencent Docs JSON snapshot (`--source`) or an existing local
 * v2 SQLite database (`--db`).
 *
 * Guarantees D1 compatibility:
 * - Zero BEGIN / COMMIT / ROLLBACK / PRAGMA / sqlite_sequence statements
 * - Every statement strictly single-line and < 80,000 bytes (D1 limit: 100 KB)
 * - Upserts source-derived content (`origin = 'sheet'`) and deletes source-owned
 *   `app_meta` keys that disappeared from the snapshot (e.g. cleared `summary_note`)
 * - Emits non-merged shops BEFORE BRAND_ALIASES `status='merged'` stubs so
 *   D1 always-on FK `merged_into -> shops(id)` is always satisfied
 * - Resurrects previously hidden source shops back to `active` when they
 *   reappear in the source snapshot while NEVER overwriting `status = 'merged'`
 * - Preserves all community/review/auth/vote tables and user-origin rows
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from './build-v2.mjs'
import { hasFlag, parseFlag } from '../lib/cli-args.mjs'
import { TABLE_COLUMNS, TABLE_ORDER_BY } from '../lib/backup-format.mjs'
import { assertD1StatementSafe, quotedIdent, sqlLiteral } from '../lib/sql-format.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SOURCE = resolve(HERE, '../source/sheet-data.json')
const DEFAULT_OUT = resolve(HERE, '../data/d1-sync.sql')

const REPLACE_SOURCE_TABLES = [
  'categories', 'districts', 'source_tabs',
  'tips', 'actions', 'likes_entries', 'about_notes',
]

const SOURCE_APP_META_KEYS = [
  'title',
  'doc_id',
  'doc_url',
  'exported_at',
  'imported_at',
  'source_file',
  'schema_version',
  'summary_note',
  'quality_json',
]

function compareCodePoints(a, b) {
  const x = String(a ?? '')
  const y = String(b ?? '')
  return x < y ? -1 : x > y ? 1 : 0
}

function buildInsertStatement(table, columns, row) {
  const colsSql = columns.map(quotedIdent).join(', ')
  const valsSql = columns.map((col) => sqlLiteral(row[col])).join(', ')
  return assertD1StatementSafe(`INSERT INTO ${quotedIdent(table)} (${colsSql}) VALUES (${valsSql});`)
}

function userRecTermsSubquery() {
  const categoryExpr = 'CASE "shops"."category" WHEN \'food\' THEN \'美食\' WHEN \'drink\' THEN \'饮品 甜品\' WHEN \'snack\' THEN \'零食饮料\' WHEN \'entertainment\' THEN \'休闲娱乐\' ELSE \'\' END'
  const notesPart = (col) => `CASE WHEN json_valid(r.${quotedIdent(col)}) THEN COALESCE((SELECT GROUP_CONCAT(value, ' | ') FROM json_each(r.${quotedIdent(col)}) WHERE typeof(value) = 'text' AND TRIM(value) <> ''), '') ELSE '' END`
  const appendNonEmpty = (expr) => `CASE WHEN TRIM(COALESCE(${expr}, '')) <> '' THEN ' | ' || TRIM(${expr}) ELSE '' END`
  const dishPart = `CASE WHEN TRIM(COALESCE(r."item", '')) <> '' AND TRIM(COALESCE(r."dishes", '')) <> '' AND TRIM(r."item") <> TRIM(r."dishes") THEN ' | ' || TRIM(r."item") || ' | ' || TRIM(r."dishes") ELSE ${appendNonEmpty('COALESCE(NULLIF(TRIM(r."item"), \'\'), NULLIF(TRIM(r."dishes"), \'\'), \'\')')} END`
  return [
    "SELECT ' | ' || GROUP_CONCAT(term, ' | ') FROM (",
    'SELECT SUBSTR(',
    `${dishPart} || `,
    `${appendNonEmpty('r."price"')} || `,
    `${appendNonEmpty('r."recommender_name"')} || `,
    `${appendNonEmpty(categoryExpr)} || `,
    `${appendNonEmpty(notesPart('notes'))} || `,
    `${appendNonEmpty(notesPart('good_notes'))} || `,
    `${appendNonEmpty(notesPart('bad_notes'))} || `,
    `${appendNonEmpty(notesPart('extra_notes'))}`,
    ', 4) AS term ',
    'FROM "recommendations" r ',
    'WHERE r."shop_id" = "shops"."id" AND r."origin" = \'user\' AND r."status" = \'published\'',
    ") WHERE term <> ''",
  ].join('')
}

function generateSyncStatementsFromDb(db, syncTs) {
  const statements = []
  const push = (sql) => statements.push(assertD1StatementSafe(sql))

  // 1. Sync source-owned app_meta keys (upsert present, delete absent source keys).
  const metaRows = db.prepare(`SELECT key, value FROM app_meta ORDER BY ${TABLE_ORDER_BY.app_meta}`).all()
  const metaMap = new Map(metaRows.map((row) => [row.key, row.value]))
  for (const [key, value] of [...metaMap.entries()].sort((a, b) => compareCodePoints(a[0], b[0]))) {
    push(
      `INSERT INTO "app_meta" ("key", "value") VALUES (${sqlLiteral(key)}, ${sqlLiteral(value)}) `
      + 'ON CONFLICT("key") DO UPDATE SET "value" = excluded."value";',
    )
  }
  for (const key of SOURCE_APP_META_KEYS) {
    if (!metaMap.has(key)) {
      push(`DELETE FROM "app_meta" WHERE "key" = ${sqlLiteral(key)};`)
    }
  }

  // 2. Replace pure reference/source-only tables (none are referenced by FKs).
  for (const table of REPLACE_SOURCE_TABLES) {
    const columns = TABLE_COLUMNS[table]
    push(`DELETE FROM ${quotedIdent(table)};`)
    const rows = db.prepare(`SELECT ${columns.map(quotedIdent).join(', ')} FROM ${quotedIdent(table)} ORDER BY ${TABLE_ORDER_BY[table]}`).all()
    for (const row of rows) {
      statements.push(buildInsertStatement(table, columns, row))
    }
  }

  // 3. Upsert source shops (`origin = 'sheet'`): emit non-merged shops FIRST,
  //    then BRAND_ALIASES `status='merged'` stubs so FK `merged_into` is satisfied.
  const shopCols = TABLE_COLUMNS.shops
  const sourceShops = db.prepare(
    `SELECT ${shopCols.map(quotedIdent).join(', ')} FROM shops WHERE origin = 'sheet' ORDER BY ${TABLE_ORDER_BY.shops}`,
  ).all()
  const orderedSourceShops = [
    ...sourceShops.filter((row) => row.status !== 'merged'),
    ...sourceShops.filter((row) => row.status === 'merged'),
  ]
  for (const row of orderedSourceShops) {
    const stamped = { ...row, created_at: row.created_at || syncTs, updated_at: syncTs }
    const colsSql = shopCols.map(quotedIdent).join(', ')
    const valsSql = shopCols.map((col) => sqlLiteral(stamped[col])).join(', ')
    push(
      `INSERT INTO "shops" (${colsSql}) VALUES (${valsSql}) `
      + 'ON CONFLICT("id") DO UPDATE SET '
      + '"name" = excluded."name", "normalized_name" = excluded."normalized_name", '
      + '"district" = excluded."district", "address" = excluded."address", '
      + '"category" = excluded."category", "scope" = excluded."scope", '
      + '"brand" = excluded."brand", "search_text" = excluded."search_text", '
      + '"sort_order" = excluded."sort_order", '
      + '"status" = CASE WHEN "shops"."status" = \'merged\' THEN \'merged\' ELSE excluded."status" END, '
      + '"merged_into" = CASE WHEN "shops"."status" = \'merged\' THEN "shops"."merged_into" ELSE excluded."merged_into" END, '
      + '"updated_at" = excluded."updated_at" '
      + 'WHERE "shops"."origin" = \'sheet\';',
    )
  }

  // 4. Source recommendations: hide existing published sheet rows first, then upsert.
  push(
    `UPDATE "recommendations" SET "status" = 'hidden', "updated_at" = ${sqlLiteral(syncTs)} `
    + 'WHERE "origin" = \'sheet\' AND "status" = \'published\';',
  )
  const recCols = TABLE_COLUMNS.recommendations
  const sourceRecs = db.prepare(
    `SELECT ${recCols.map(quotedIdent).join(', ')} FROM recommendations WHERE origin = 'sheet' AND status = 'published' ORDER BY ${TABLE_ORDER_BY.recommendations}`,
  ).all()
  for (const row of sourceRecs) {
    const stamped = { ...row, status: 'published', created_at: row.created_at || syncTs, updated_at: syncTs }
    const colsSql = recCols.map(quotedIdent).join(', ')
    const valsSql = recCols.map((col) => sqlLiteral(stamped[col])).join(', ')
    push(
      `INSERT INTO "recommendations" (${colsSql}) VALUES (${valsSql}) `
      + 'ON CONFLICT("id") DO UPDATE SET '
      + '"shop_id" = excluded."shop_id", "recommender_name" = excluded."recommender_name", '
      + '"source_tab" = excluded."source_tab", "source_row" = excluded."source_row", '
      + '"item" = excluded."item", "address" = excluded."address", '
      + '"dishes" = excluded."dishes", "price" = excluded."price", '
      + '"notes" = excluded."notes", "good_notes" = excluded."good_notes", '
      + '"bad_notes" = excluded."bad_notes", "extra_notes" = excluded."extra_notes", '
      + '"source_feedback_count" = excluded."source_feedback_count", '
      + '"source_praise" = excluded."source_praise", "source_criticism" = excluded."source_criticism", '
      + '"source_likes_sheet" = excluded."source_likes_sheet", "source_likes_log" = excluded."source_likes_log", '
      + '"source_checkins" = excluded."source_checkins", "sort_order" = excluded."sort_order", '
      + '"raw" = excluded."raw", "status" = \'published\', "updated_at" = excluded."updated_at" '
      + 'WHERE "recommendations"."origin" = \'sheet\';',
    )
  }

  // 5. Source reports: hide first, then upsert active rows back to `'published'`.
  push(
    `UPDATE "reports" SET "status" = 'hidden', "updated_at" = ${sqlLiteral(syncTs)} `
    + 'WHERE "origin" = \'sheet\' AND "status" = \'published\';',
  )
  const reportCols = TABLE_COLUMNS.reports
  const sourceReports = db.prepare(
    `SELECT ${reportCols.map(quotedIdent).join(', ')} FROM reports WHERE origin = 'sheet' AND status = 'published' ORDER BY ${TABLE_ORDER_BY.reports}`,
  ).all()
  for (const row of sourceReports) {
    const stamped = { ...row, status: 'published', created_at: row.created_at || syncTs, updated_at: syncTs }
    const colsSql = reportCols.map(quotedIdent).join(', ')
    const valsSql = reportCols.map((col) => sqlLiteral(stamped[col])).join(', ')
    push(
      `INSERT INTO "reports" (${colsSql}) VALUES (${valsSql}) `
      + 'ON CONFLICT("id") DO UPDATE SET '
      + '"target_kind" = excluded."target_kind", "shop_id" = excluded."shop_id", '
      + '"target_label" = excluded."target_label", "target_normalized" = excluded."target_normalized", '
      + '"name" = excluded."name", "normalized_name" = excluded."normalized_name", '
      + '"address" = excluded."address", "avoid_dishes" = excluded."avoid_dishes", '
      + '"reporter_user_id" = excluded."reporter_user_id", "reporter_name" = excluded."reporter_name", '
      + '"image" = excluded."image", "feedback" = excluded."feedback", "extra" = excluded."extra", '
      + '"source_tab" = excluded."source_tab", "source_row" = excluded."source_row", '
      + '"raw" = excluded."raw", "status" = \'published\', "updated_at" = excluded."updated_at" '
      + 'WHERE "reports"."origin" = \'sheet\';',
    )
  }

  // 6. Hide disappeared source shops with zero remaining published recs/reports.
  push(
    `UPDATE "shops" SET "status" = 'hidden', "updated_at" = ${sqlLiteral(syncTs)} `
    + `WHERE "origin" = 'sheet' AND "status" = 'active' AND "updated_at" <> ${sqlLiteral(syncTs)} `
    + 'AND NOT EXISTS (SELECT 1 FROM "recommendations" r WHERE r."shop_id" = "shops"."id" AND r."status" = \'published\') '
    + 'AND NOT EXISTS (SELECT 1 FROM "reports" rp WHERE rp."shop_id" = "shops"."id" AND rp."status" = \'published\');',
  )

  // 7. Rebuild search_text for disappeared source shops kept alive by user recs.
  const userTerms = userRecTermsSubquery()
  push(
    'UPDATE "shops" SET "search_text" = LOWER(TRIM('
    + 'COALESCE("name", \'\') '
    + '|| CASE WHEN COALESCE("district", \'\') <> \'\' THEN \' | \' || "district" ELSE \'\' END '
    + '|| CASE WHEN COALESCE("address", \'\') <> \'\' THEN \' | \' || "address" ELSE \'\' END '
    + '|| CASE "category" WHEN \'food\' THEN \' | 美食\' WHEN \'drink\' THEN \' | 饮品 甜品\' WHEN \'snack\' THEN \' | 零食饮料\' WHEN \'entertainment\' THEN \' | 休闲娱乐\' ELSE \'\' END '
    + `|| COALESCE((${userTerms}), '')`
    + ')) '
    + `WHERE "origin" = 'sheet' AND "status" = 'active' AND "updated_at" <> ${sqlLiteral(syncTs)} `
    + 'AND EXISTS (SELECT 1 FROM "recommendations" r WHERE r."shop_id" = "shops"."id" AND r."origin" = \'user\' AND r."status" = \'published\');',
  )

  // 8. Re-append published user recommendation search terms onto synced source shops.
  push(
    `UPDATE "shops" SET "search_text" = LOWER("search_text" || COALESCE((${userTerms}), '')) `
    + `WHERE "origin" = 'sheet' AND "updated_at" = ${sqlLiteral(syncTs)} `
    + 'AND EXISTS (SELECT 1 FROM "recommendations" r WHERE r."shop_id" = "shops"."id" AND r."origin" = \'user\' AND r."status" = \'published\');',
  )

  return {
    statements,
    counts: {
      shops: sourceShops.filter((row) => row.status === 'active').length,
      totalShops: sourceShops.length,
      aliasStubShops: sourceShops.filter((row) => row.status === 'merged').length,
      recommendations: sourceRecs.length,
      reports: sourceReports.length,
    },
  }
}

export function exportD1Sql(options = {}) {
  const syncTs = options.syncTs || new Date().toISOString()
  let workDir = null
  let db = null
  try {
    let targetSqlite
    if (options.dbPath) {
      targetSqlite = resolve(options.dbPath)
      if (!existsSync(targetSqlite)) throw new Error(`源 SQLite 数据库不存在：${targetSqlite}`)
    } else {
      const sourcePath = resolve(options.sourcePath ?? DEFAULT_SOURCE)
      if (!existsSync(sourcePath)) {
        throw new Error(`源快照不存在：${sourcePath}。请先运行 pnpm fetch:sheet 或指定 --source / --db。`)
      }
      workDir = mkdtempSync(join(tmpdir(), 'szms-d1-export-'))
      targetSqlite = join(workDir, 'shadow.sqlite')
      buildV2Database({
        sourcePath,
        dbPath: targetSqlite,
        allowMissingTabs: options.allowMissingTabs,
      })
    }

    db = new DatabaseSync(targetSqlite, { readOnly: true })
    const { statements, counts } = generateSyncStatementsFromDb(db, syncTs)
    const header = [
      '-- szms Cloudflare D1 idempotent source sync SQL',
      `-- generated_at: ${syncTs}`,
      '-- Safe for empty D1 or live D1 with community data (preserves users/invites/auth/reviews/votes/moderation_log).',
      '-- Apply with: npx wrangler d1 execute <DB_NAME> --remote --file=<this-file>',
    ]
    const sql = `${header.join('\n')}\n${statements.join('\n')}\n`

    if (options.outPath) {
      const resolvedOut = resolve(options.outPath)
      mkdirSync(dirname(resolvedOut), { recursive: true })
      writeFileSync(resolvedOut, sql, 'utf8')
    }

    return {
      sql,
      statements,
      statementCount: statements.length,
      bytes: Buffer.byteLength(sql, 'utf8'),
      syncTs,
      counts,
      outPath: options.outPath ? resolve(options.outPath) : null,
    }
  } finally {
    try { db?.close() } catch { /* ignore */ }
    if (workDir) rmSync(workDir, { recursive: true, force: true })
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const argv = process.argv.slice(2)
  const toStdout = hasFlag(argv, '--stdout')
  const dbPath = parseFlag(argv, '--db', undefined)
  const sourcePath = parseFlag(argv, '--source', process.env.SZMS_SOURCE_PATH ?? DEFAULT_SOURCE)
  const outPath = toStdout ? null : parseFlag(argv, '--out', DEFAULT_OUT)

  const result = exportD1Sql({
    ...(dbPath ? { dbPath } : { sourcePath }),
    outPath,
  })
  if (toStdout) {
    process.stdout.write(result.sql)
  } else {
    console.log('已生成 Cloudflare D1 增量同步 SQL：')
    console.log(`  shops=${result.counts.shops} (total=${result.counts.totalShops}, mergedAlias=${result.counts.aliasStubShops}) recommendations=${result.counts.recommendations} reports=${result.counts.reports}`)
    console.log(`  statements=${result.statementCount} size=${(result.bytes / 1024).toFixed(1)} KB`)
    console.log(`  file=${result.outPath}`)
  }
}
