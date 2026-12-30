import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildDatabase } from '../scripts/build-db.mjs'
import { buildV2Database } from '../scripts/build-v2.mjs'
import { exportD1Sql } from '../scripts/export-d1.mjs'
import { generateCreateUserSql } from '../scripts/d1-create-user.mjs'
import { generateD1UpgradeSql } from '../scripts/d1-upgrade-sql.mjs'
import {
  backupPayloadToD1Sql,
  exportSqliteToBackupPayload,
  restoreBackupToSqlite,
} from '../scripts/d1-backup.mjs'
import { extractShopStatsViewDefinition, migrateVotes } from '../scripts/migrate-votes.mjs'
import { migrateAll } from '../scripts/migrate-all.mjs'
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  formatBackupKey,
  isBackupKey,
  SCHEMA_VERSION,
  TABLE_INSERT_ORDER,
  verifyBackupPayload,
} from '../lib/backup-format.mjs'
import { D1_MAX_STATEMENT_BYTES, sqlLiteral, utf8ByteLength } from '../lib/sql-format.mjs'
import { createCommunityStore } from '../../backend/src/community.mjs'

const schemaV2Path = fileURLToPath(new URL('../schema-v2.sql', import.meta.url))
const d1InitPath = fileURLToPath(new URL('../d1/0001_init.sql', import.meta.url))
const fixturePath = fileURLToPath(new URL('./fixtures/minimal-sheet.json', import.meta.url))
const liveSourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))

function inspectSchema(sql) {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(sql)
    const tables = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all().map((row) => row.name)
    const columns = Object.fromEntries(
      tables.map((table) => [
        table,
        db.prepare(`PRAGMA table_info("${table}")`).all().map((col) => ({
          name: col.name,
          type: col.type,
          notnull: col.notnull,
          pk: col.pk,
        })),
      ]),
    )
    const views = db.prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name").all().map((row) => row.name)
    const indexes = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all().map((row) => row.name)
    return { tables, columns, views, indexes }
  } finally {
    db.close()
  }
}

function executeD1Statements(db, sqlText) {
  const lines = sqlText.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith('--'))
  for (const stmt of lines) {
    assert.ok(
      utf8ByteLength(stmt) <= D1_MAX_STATEMENT_BYTES,
      `statement exceeded ${D1_MAX_STATEMENT_BYTES} bytes: ${stmt.slice(0, 80)}`,
    )
    assert.ok(
      !/^\s*(?:BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/i.test(stmt),
      `disallowed D1 statement: ${stmt.slice(0, 80)}`,
    )
    assert.ok(!/sqlite_sequence/i.test(stmt), `sqlite_sequence must not be modified: ${stmt.slice(0, 80)}`)
    db.exec(stmt)
  }
}

test('d1/0001_init.sql has no PRAGMA/BEGIN/COMMIT, is idempotent, and matches schema-v2.sql 1:1 (25 tables + 2 views)', () => {
  const d1Sql = readFileSync(d1InitPath, 'utf8')
  const v2Sql = readFileSync(schemaV2Path, 'utf8')

  assert.ok(!/^\s*PRAGMA\b/im.test(d1Sql))
  assert.ok(!/^\s*(?:BEGIN|COMMIT|ROLLBACK)\b/im.test(d1Sql))

  const d1Meta = inspectSchema(d1Sql)
  const v2Meta = inspectSchema(v2Sql)
  assert.equal(d1Meta.tables.length, 25)
  assert.deepEqual(d1Meta.tables, v2Meta.tables)
  assert.deepEqual(d1Meta.columns, v2Meta.columns)
  assert.deepEqual(d1Meta.views, v2Meta.views)
  assert.deepEqual(d1Meta.indexes, v2Meta.indexes)

  const d1Dir = fileURLToPath(new URL('../d1', import.meta.url))
  const entries = readdirSync(d1Dir)
  assert.ok(entries.length >= 1)
  assert.ok(entries.every((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)))

  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(d1Sql)
    db.exec(d1Sql)
  } finally {
    db.close()
  }
})

test('guest_recommendation_votes, legacy_shop_votes, and shop_checkins enforce CHECK constraints and aggregate in shop_stats', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(readFileSync(d1InitPath, 'utf8'))
    db.prepare("INSERT INTO users(id, display_name, role) VALUES ('u1', '测试成员', 'member')").run()
    db.prepare("INSERT INTO shops(id, name, normalized_name, category, status, origin) VALUES ('s1', '测试店', '测试店', 'food', 'active', 'sheet')").run()
    db.prepare("INSERT INTO recommendations(id, shop_id, origin, user_id, dishes, status) VALUES ('r1', 's1', 'user', 'u1', '测试菜', 'published')").run()

    db.prepare("INSERT INTO recommendation_votes(user_id, recommendation_id, value) VALUES ('u1', 'r1', 1)").run()
    db.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('gh1', 'r1', 1)").run()
    db.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('gh2', 'r1', -1)").run()
    db.prepare("INSERT INTO legacy_shop_votes(user_id, shop_id, value) VALUES ('u1', 's1', -1)").run()

    db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('user:u1', 's1', 'u1')").run()
    db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:gh1', 's1', NULL)").run()

    assert.throws(() => db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:', 's1', NULL)").run())
    assert.throws(() => db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('user:wrong', 's1', 'u1')").run())
    assert.throws(() => db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:gh2', 's1', 'u1')").run())
    assert.throws(() => db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('user:u1', 's1', NULL)").run())

    const stats = db.prepare(`
      SELECT site_like_count, site_dislike_count, legacy_like_count, legacy_dislike_count, site_checkin_count
      FROM shop_stats WHERE shop_id = ?
    `).get('s1')
    assert.equal(stats.site_like_count, 2)
    assert.equal(stats.site_dislike_count, 2)
    assert.equal(stats.legacy_like_count, 0)
    assert.equal(stats.legacy_dislike_count, 1)
    assert.equal(stats.site_checkin_count, 2)
  } finally {
    db.close()
  }
})

test('export-d1.mjs preserves community, guest_recommendation_votes, and shop_checkins across syncs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-sync-'))
  const d1Path = join(dir, 'd1-sim.sqlite')
  try {
    const d1 = new DatabaseSync(d1Path)
    d1.exec('PRAGMA foreign_keys = ON')
    d1.exec(readFileSync(d1InitPath, 'utf8'))

    const initial = exportD1Sql({ sourcePath: fixturePath, syncTs: '2026-12-30T01:00:00.000Z' })
    executeD1Statements(d1, initial.sql)

    const targetShopId = d1.prepare("SELECT shop_id FROM recommendations WHERE id = 'tFutian-2'").get().shop_id
    const orphanShopId = d1.prepare("SELECT shop_id FROM recommendations WHERE id = 'tFutian-3'").get().shop_id
    const mergedShopId = d1.prepare("SELECT shop_id FROM recommendations WHERE id = 'tOutside-2'").get().shop_id

    d1.prepare("INSERT INTO app_meta(key, value) VALUES ('custom_runtime_key', 'keep-me')").run()
    d1.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-d1', 'D1测试推荐人', 'member')").run()
    d1.prepare("INSERT INTO recommendation_votes(user_id, recommendation_id, value) VALUES ('u-d1', 'tFutian-2', 1)").run()
    d1.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('d1_guest_1', 'tFutian-2', -1)").run()
    d1.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:d1_guest_1', ?, NULL)").run(targetShopId)
    d1.prepare("INSERT INTO shop_reviews(id, shop_id, user_id, content) VALUES ('rev-1', ?, 'u-d1', '好吃推荐')").run(targetShopId)
    d1.prepare("UPDATE shops SET status = 'merged', merged_into = ? WHERE id = ?").run(targetShopId, mergedShopId)

    const modified = JSON.parse(readFileSync(fixturePath, 'utf8'))
    modified.sheets.find((s) => s.name === '福田区').rows[2] = []
    modified.sheets.find((s) => s.name === '数据总结').rows[1] = []
    const modPath = join(dir, 'mod.json')
    writeFileSync(modPath, JSON.stringify(modified))

    const sync2 = exportD1Sql({ sourcePath: modPath, syncTs: '2026-12-30T02:00:00.000Z' })
    executeD1Statements(d1, sync2.sql)

    assert.equal(d1.prepare('SELECT status FROM shops WHERE id = ?').get(orphanShopId).status, 'hidden')
    assert.equal(d1.prepare('SELECT status FROM shops WHERE id = ?').get(mergedShopId).status, 'merged')
    assert.equal(d1.prepare("SELECT value FROM app_meta WHERE key = 'summary_note'").get(), undefined)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM recommendation_votes').get().n, 1)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM guest_recommendation_votes').get().n, 1)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM shop_checkins').get().n, 1)

    const sync3 = exportD1Sql({ sourcePath: fixturePath, syncTs: '2026-12-30T03:00:00.000Z' })
    executeD1Statements(d1, sync3.sql)
    assert.equal(d1.prepare('SELECT status FROM shops WHERE id = ?').get(orphanShopId).status, 'active')
    assert.equal(d1.prepare('SELECT status FROM shops WHERE id = ?').get(mergedShopId).status, 'merged')
    assert.deepEqual(d1.prepare('PRAGMA foreign_key_check').all(), [])
    d1.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('d1-create-user.mjs emits hash-only SQL compatible with community.mjs loginWithCode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-user-'))
  const dbPath = join(dir, 'd1-user.sqlite')
  try {
    const created = generateCreateUserSql({
      displayName: '云端管理员',
      role: 'admin',
      label: 'D1 初始化',
    })
    assert.ok(created.inviteCode.startsWith('szms-'))
    assert.ok(!created.sql.includes(created.inviteCode))
    assert.ok(created.sql.includes(created.invite.codeHash))

    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(readFileSync(d1InitPath, 'utf8'))
    executeD1Statements(db, created.sql)
    db.close()

    const store = createCommunityStore(dbPath)
    try {
      const login = store.loginWithCode(created.inviteCode)
      assert.ok(login)
      assert.equal(login.user.id, created.user.id)
      assert.equal(login.user.role, 'admin')
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backup-format.mjs and d1-backup.mjs round-trip all 25 tables including merged_into chains, auth, reviews, and guest data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-backup-'))
  const srcDbPath = join(dir, 'src.sqlite')
  const restoredD1Path = join(dir, 'restored-d1.sqlite')
  const restoredLocalPath = join(dir, 'restored-local.sqlite')
  try {
    buildV2Database({ sourcePath: fixturePath, dbPath: srcDbPath })
    const store = createCommunityStore(srcDbPath)
    let admin
    try {
      admin = store.createUserWithCode({ displayName: '备份管理员', role: 'admin', label: '主管理员' })
      store.loginWithCode(admin.inviteCode)
      store.loginWithWechat({
        channel: 'service_account',
        appId: 'wx-backup',
        openid: 'open-backup',
        unionid: 'union-backup',
        nickname: '微信备份测试',
      })
      store.createOAuthState({ channel: 'service_account', mode: 'login' })
    } finally {
      store.close()
    }

    const db = new DatabaseSync(srcDbPath)
    db.exec('PRAGMA foreign_keys = ON')
    const shops = db.prepare("SELECT id FROM shops WHERE origin = 'sheet' AND status = 'active' ORDER BY id ASC LIMIT 3").all()
    const [shopA, shopB, shopC] = shops.map((r) => r.id)
    const recC = db.prepare('SELECT id FROM recommendations WHERE shop_id = ? LIMIT 1').get(shopC)?.id
      ?? db.prepare("SELECT id FROM recommendations WHERE origin = 'sheet' LIMIT 1").get().id
    db.prepare("UPDATE shops SET status = 'merged', merged_into = ? WHERE id = ?").run(shopC, shopA)
    db.prepare("UPDATE shops SET status = 'merged', merged_into = ? WHERE id = ?").run(shopA, shopB)
    db.prepare('INSERT INTO recommendation_votes(user_id, recommendation_id, value) VALUES (?, ?, 1)').run(admin.user.id, recC)
    db.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('guest_abc', ?, -1)").run(recC)
    db.prepare('INSERT INTO legacy_shop_votes(user_id, shop_id, value) VALUES (?, ?, 1)').run(admin.user.id, shopC)
    db.prepare('INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES (?, ?, ?)').run(`user:${admin.user.id}`, shopC, admin.user.id)
    db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:guest_abc', ?, NULL)").run(shopC)
    db.prepare("INSERT INTO shop_reviews(id, shop_id, user_id, content) VALUES ('rev-bak-1', ?, ?, '备份文字评价')").run(shopC, admin.user.id)
    db.prepare("INSERT INTO source_commenter_accounts(normalized_name, author_name, user_id) VALUES ('追评测试人', '追评测试人', ?)").run(admin.user.id)
    db.prepare("INSERT INTO source_reviews(id, user_id, shop_id, recommendation_id, author_name, content) VALUES ('sr-bak-1', ?, ?, ?, '追评测试人', '追评备份测试')").run(admin.user.id, shopC, recC)
    db.prepare(`
      INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, detail)
      VALUES (?, 'merge_shop', 'shop', ?, '{"note":"merge test"}')
    `).run(admin.user.id, shopA)
    db.close()

    const payload = await exportSqliteToBackupPayload(srcDbPath)
    assert.equal(payload.format, BACKUP_FORMAT)
    assert.equal(payload.formatVersion, BACKUP_FORMAT_VERSION)
    assert.equal(payload.schemaVersion, SCHEMA_VERSION)
    assert.equal(payload.tableOrder.length, 25)
    assert.deepEqual(payload.tableOrder, [...TABLE_INSERT_ORDER])

    const verified = await verifyBackupPayload(payload)
    assert.equal(verified.ok, true)

    const tampered = structuredClone(payload)
    tampered.tables.users[0].display_name = '被篡改'
    const badCheck = await verifyBackupPayload(tampered)
    assert.equal(badCheck.ok, false)
    assert.ok(badCheck.errors.some((err) => /tablesSha256/.test(err)))

    const sqlOut = await backupPayloadToD1Sql(payload)
    const d1 = new DatabaseSync(restoredD1Path)
    d1.exec('PRAGMA foreign_keys = ON')
    d1.exec(readFileSync(d1InitPath, 'utf8'))
    executeD1Statements(d1, sqlOut.sql)
    executeD1Statements(d1, sqlOut.sql)
    assert.deepEqual(d1.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(d1.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    d1.close()

    const reExported = await exportSqliteToBackupPayload(restoredD1Path)
    assert.equal(reExported.integrity.tablesSha256, payload.integrity.tablesSha256)

    const restored = await restoreBackupToSqlite(payload, restoredLocalPath)
    assert.equal(restored.tablesSha256, payload.integrity.tablesSha256)
    const reExportedLocal = await exportSqliteToBackupPayload(restoredLocalPath)
    assert.equal(reExportedLocal.integrity.tablesSha256, payload.integrity.tablesSha256)

    const key = formatBackupKey(new Date('2026-12-30T06:30:00.123Z'))
    assert.equal(key, 'backups/szms-20261230T063000123Z.json')
    assert.equal(isBackupKey(key), true)
    assert.equal(isBackupKey('snapshots/sheet-data.json'), false)
    assert.equal(sqlLiteral("a'b"), "'a''b'")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('d1-upgrade-sql.mjs upgrades pre-d038e1e DB (preserving admin & votes) and upstream-d038e1e DB cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-upgrade-'))
  const pilotPath = join(dir, 'pilot-old.sqlite')
  const upstreamPath = join(dir, 'upstream.sqlite')
  try {
    const pilot = new DatabaseSync(pilotPath)
    pilot.exec('PRAGMA foreign_keys = ON')
    pilot.exec(readFileSync(d1InitPath, 'utf8'))
    pilot.exec(`
      DROP VIEW shop_stats;
      DROP TABLE auth_identities; DROP TABLE oauth_states;
      DROP TABLE recommendation_votes; DROP TABLE guest_recommendation_votes; DROP TABLE legacy_shop_votes;
      DROP TABLE shop_reviews; DROP TABLE source_reviews; DROP TABLE source_commenter_accounts;
      CREATE TABLE votes (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE, value INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (user_id, shop_id));
      CREATE TABLE guest_votes (guest_hash TEXT NOT NULL, shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE, value INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (guest_hash, shop_id));
    `)
    const adminHash = createHash('sha256').update('pilot-test-secret-code').digest('hex')
    pilot.exec(`
      INSERT INTO users(id, display_name, role) VALUES ('u-pilot-admin', 'admin', 'admin');
      INSERT INTO invite_codes(id, user_id, code_hash, label) VALUES ('inv-pilot', 'u-pilot-admin', '${adminHash}', '试点管理员');
      INSERT INTO shops(id, name, category, scope, origin) VALUES ('s-one', '单菜店', 'food', 'branch', 'sheet');
      INSERT INTO recommendations(id, shop_id, origin, source_tab, source_row, dishes, status) VALUES ('r-one', 's-one', 'sheet', '福田区', 99, '测试菜', 'published');
      INSERT INTO votes(user_id, shop_id, value) VALUES ('u-pilot-admin', 's-one', 1);
      INSERT INTO guest_votes(guest_hash, shop_id, value) VALUES ('gh-pilot', 's-one', -1);
      INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:gh-pilot', 's-one', NULL);
    `)

    const upgradePre = generateD1UpgradeSql({ from: 'pre-d038e1e' })
    executeD1Statements(pilot, upgradePre.sql)

    assert.equal(pilot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='votes'").get(), undefined)
    assert.equal(pilot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_votes'").get(), undefined)
    assert.equal(pilot.prepare('SELECT COUNT(*) AS n FROM recommendation_votes').get().n, 1)
    assert.equal(pilot.prepare('SELECT COUNT(*) AS n FROM guest_recommendation_votes').get().n, 1)
    assert.equal(pilot.prepare('SELECT COUNT(*) AS n FROM shop_checkins').get().n, 1)
    const stats = pilot.prepare("SELECT site_like_count, site_dislike_count, site_checkin_count FROM shop_stats WHERE shop_id = 's-one'").get()
    assert.equal(stats.site_like_count, 1)
    assert.equal(stats.site_dislike_count, 1)
    assert.equal(stats.site_checkin_count, 1)
    assert.deepEqual(pilot.prepare('PRAGMA foreign_key_check').all(), [])

    const syncOut = exportD1Sql({ sourcePath: fixturePath, syncTs: '2026-12-30T04:00:00.000Z' })
    executeD1Statements(pilot, syncOut.sql)
    pilot.close()

    const store = createCommunityStore(pilotPath)
    try {
      const login = store.loginWithCode('pilot-test-secret-code')
      assert.ok(login)
      assert.equal(login.user.displayName, 'admin')
      assert.equal(login.user.role, 'admin')
    } finally {
      store.close()
    }

    const up = new DatabaseSync(upstreamPath)
    up.exec('PRAGMA foreign_keys = ON')
    up.exec(readFileSync(d1InitPath, 'utf8'))
    up.exec('DROP VIEW shop_stats; DROP TABLE guest_recommendation_votes; DROP TABLE shop_checkins;')
    const upgradeUp = generateD1UpgradeSql({ from: 'upstream-d038e1e' })
    executeD1Statements(up, upgradeUp.sql)
    assert.ok(up.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_recommendation_votes'").get())
    assert.ok(up.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shop_checkins'").get())
    assert.ok(up.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='shop_stats'").get().sql.includes('site_checkin_count'))
    up.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate-all.mjs upgrades a legacy pre-d038e1e local VPS DB in one step with one backup and rejects v1 DB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-migrate-all-'))
  const oldVpsPath = join(dir, 'old-vps.sqlite')
  const v1Path = join(dir, 'v1.sqlite')
  const backupDir = join(dir, 'backups')
  try {
    buildDatabase({ sourcePath: fixturePath, dbPath: v1Path })
    assert.throws(() => migrateVotes({ dbPath: v1Path, backup: true, backupDir }), /缺少 shops\/recommendations/)
    assert.equal(existsSync(backupDir) ? readdirSync(backupDir).length : 0, 0)

    buildV2Database({ sourcePath: fixturePath, dbPath: oldVpsPath })
    const oldDb = new DatabaseSync(oldVpsPath)
    oldDb.exec('PRAGMA foreign_keys = OFF')
    oldDb.exec(`
      DROP VIEW shop_stats;
      DROP TABLE auth_identities; DROP TABLE oauth_states;
      DROP TABLE shop_reviews; DROP TABLE source_reviews; DROP TABLE source_commenter_accounts;
      DROP TABLE recommendation_votes; DROP TABLE guest_recommendation_votes;
      DROP TABLE legacy_shop_votes; DROP TABLE shop_checkins;
      CREATE TABLE votes (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        value INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, shop_id)
      );
    `)
    const singleShop = oldDb.prepare(`
      SELECT shop_id FROM recommendations WHERE status = 'published'
      GROUP BY shop_id HAVING COUNT(*) = 1 LIMIT 1
    `).get().shop_id
    oldDb.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-vps', '旧站用户', 'member')").run()
    oldDb.prepare('INSERT INTO votes(user_id, shop_id, value) VALUES (?, ?, 1)').run('u-vps', singleShop)
    oldDb.close()

    const first = migrateAll({ dbPath: oldVpsPath, backup: true, backupDir })
    assert.equal(first.changed, true)
    assert.ok(first.backup && existsSync(first.backup))
    assert.equal(readdirSync(backupDir).filter((n) => n.endsWith('.sqlite')).length, 1)
    assert.equal(migrateAll({ dbPath: oldVpsPath, backup: true, backupDir }).changed, false)

    const upgraded = new DatabaseSync(oldVpsPath, { readOnly: true })
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM recommendation_votes').get().n, 1)
    assert.equal(upgraded.prepare('SELECT site_like_count, site_checkin_count FROM shop_stats WHERE shop_id = ?').get(singleShop).site_like_count, 1)
    upgraded.close()

    const crlfSchema = join(dir, 'crlf-schema.sql')
    writeFileSync(crlfSchema, readFileSync(schemaV2Path, 'utf8').replace(/\n/g, '\r\n'))
    assert.match(extractShopStatsViewDefinition(crlfSchema), /^CREATE VIEW shop_stats/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('database/lib/*.mjs modules contain zero node:* imports and zero localeCompare', () => {
  const libDir = fileURLToPath(new URL('../lib', import.meta.url))
  const files = readdirSync(libDir).filter((name) => name.endsWith('.mjs')).sort()
  assert.ok(files.includes('backup-format.mjs'))
  assert.ok(files.includes('sql-format.mjs'))
  for (const name of files) {
    const code = readFileSync(join(libDir, name), 'utf8')
    assert.ok(!/from\s+['"]node:/.test(code))
    assert.ok(!/import\s*\(\s*['"]node:/.test(code))
    assert.ok(!/\.localeCompare\s*\(/.test(code))
  }
})

test('live snapshot: export-d1.mjs generates valid D1 SQL for all rows of DR1h3c3drWVZIUkN3', {
  skip: !existsSync(liveSourcePath) && '缺少本地 database/source/sheet-data.json（见 pnpm fetch:sheet）',
}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-live-'))
  const d1Path = join(dir, 'live-d1.sqlite')
  try {
    const exported = exportD1Sql({ sourcePath: liveSourcePath })
    assert.ok(exported.counts.shops >= 286)
    assert.equal(exported.counts.aliasStubShops, 2)
    assert.ok(exported.counts.recommendations >= 276)
    assert.ok(exported.counts.reports >= 27)

    const d1 = new DatabaseSync(d1Path)
    d1.exec('PRAGMA foreign_keys = ON')
    d1.exec(readFileSync(d1InitPath, 'utf8'))
    executeD1Statements(d1, exported.sql)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM shops').get().n, exported.counts.totalShops)
    assert.equal(d1.prepare("SELECT COUNT(*) AS n FROM shops WHERE status = 'merged'").get().n, 2)
    assert.deepEqual(d1.prepare('PRAGMA foreign_key_check').all(), [])
    d1.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
