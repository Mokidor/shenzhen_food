import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../scripts/build-v2.mjs'

const sourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))

function withDb(run) {
  const dir = mkdtempSync(join(tmpdir(), 'szms-v2-import-'))
  const dbPath = join(dir, 'test.sqlite')
  try {
    const result = buildV2Database({ sourcePath, dbPath })
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      run(db, result)
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('builds shops, recommendation rows and reports without losing source rows', () => {
  withDb((db, result) => {
    assert.equal(result.recommendations, 276)
    assert.equal(result.reports, 27)
    assert.equal(result.shops, 286)
    assert.equal(result.blackOnlyShops, 24)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shops WHERE status = 'active'").get().n, 286)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shops').get().n, 288)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recommendations').get().n, 276)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 27)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recommendations WHERE shop_id IS NULL").get().n, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reports WHERE target_kind = 'shop' AND shop_id IS NULL").get().n, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reports WHERE target_kind <> 'shop' AND shop_id IS NOT NULL").get().n, 0)
    assert.equal(db.prepare("SELECT value FROM app_meta WHERE key = 'schema_version'").get().value, '2')
  })
})

test('drink and snack rows without an address become one brand-level shop', () => {
  withDb((db) => {
    const brand = db.prepare(`
      SELECT s.id, s.name, s.scope, s.address,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s
      WHERE s.name = '一点点'
    `).get()
    assert.equal(brand.id, 'sheet-shop-3588463639c71d02')
    assert.equal(brand.scope, 'brand')
    assert.equal(brand.address, null)
    assert.equal(brand.recs, 6)
    assert.equal(db.prepare("SELECT shop_id FROM recommendations WHERE id = '8bpu3j-5'").get().shop_id, brand.id)

    const oneDot = db.prepare(`
      SELECT s.id, s.name, s.scope, s.status, s.merged_into,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s
      WHERE s.name = '1点点'
    `).get()
    assert.equal(oneDot.id, 'sheet-shop-a70a4ec6de5f253d')
    assert.equal(oneDot.scope, 'brand')
    assert.equal(oneDot.status, 'merged')
    assert.equal(oneDot.merged_into, brand.id)
    assert.equal(oneDot.recs, 0)
    assert.notEqual(oneDot.id, brand.id)

    const lucky = db.prepare(`
      SELECT s.id, s.name, s.recs, s.status, s.merged_into FROM (
        SELECT s.id, s.name, s.status, s.merged_into,
               (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
        FROM shops s WHERE s.name = '瑞幸咖啡'
      ) s
    `).get()
    assert.equal(lucky.id, 'sheet-shop-9af942885200498d')
    assert.equal(lucky.recs, 5)
    const luckyAlias = db.prepare(`
      SELECT s.id, s.name, s.status, s.merged_into,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s WHERE s.name = '瑞星咖啡'
    `).get()
    assert.equal(luckyAlias.id, 'sheet-shop-08b924a32b153610')
    assert.equal(luckyAlias.status, 'merged')
    assert.equal(luckyAlias.merged_into, lucky.id)
    assert.equal(luckyAlias.recs, 0)

    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM shops WHERE scope = 'brand' AND status = 'active'").get().n,
      41,
    )
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM shops WHERE scope = 'brand' AND (address IS NOT NULL AND TRIM(address) <> '')").get().n,
      0,
    )
  })
})

test('keeps every source recommendation id and original field', () => {
  withDb((db) => {
    const one = db.prepare(`
      SELECT r.id, r.recommender_name, r.source_tab, r.source_row, r.raw,
             r.source_likes_sheet, r.source_likes_log, s.name, s.district, s.address
      FROM recommendations r JOIN shops s ON s.id = r.shop_id
      WHERE r.id = 'xucXdV-2'
    `).get()
    assert.ok(one)
    assert.equal(one.name, '潮汕食代168')
    assert.equal(one.district, '福田区')
    assert.equal(one.address, '福保地铁站附近')
    assert.equal(one.recommender_name, 'E')
    assert.equal(one.source_tab, '福田区')
    assert.equal(one.source_row, 2)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recommendations WHERE raw IS NULL OR raw = ''").get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recommendations WHERE recommender_name IS NOT NULL').get().n, 264)
    assert.equal(db.prepare("SELECT COUNT(DISTINCT recommender_name) AS n FROM recommendations WHERE TRIM(COALESCE(recommender_name, '')) <> ''").get().n, 82)
  })
})

test('migrates source likes, praise and feedback to shop-level aggregates', () => {
  withDb((db) => {
    const stats = db.prepare(`
      SELECT recommendation_count, source_like_count, site_like_count, site_dislike_count,
             praise_count, criticism_count, report_count
      FROM shop_stats WHERE name = '麓叔三不炒'
    `).get()
    assert.equal(stats.recommendation_count, 1)
    assert.equal(stats.source_like_count, 4)
    assert.equal(stats.site_like_count, 0)
    assert.equal(stats.site_dislike_count, 0)

    const all = db.prepare(`
      SELECT SUM(source_like_count) AS likes, SUM(praise_count) AS praise,
             SUM(criticism_count) AS criticism, SUM(report_count) AS reports
      FROM shop_stats
    `).get()
    assert.deepEqual({ ...all }, { likes: 15, praise: 16, criticism: 4, reports: 25 })
  })
})

test('keeps specific-shop warnings as blacklist-only shops and broad warnings as reports', () => {
  withDb((db) => {
    const black = db.prepare(`
      SELECT s.id, s.name,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs,
             (SELECT COUNT(*) FROM reports x WHERE x.shop_id = s.id) AS reports
      FROM shops s
      WHERE s.normalized_name = '阿文螺蛳粉宝安坪洲店'
    `).get()
    assert.ok(black)
    assert.equal(black.recs, 0)
    assert.equal(black.reports, 2)

    const broad = db.prepare(`
      SELECT name, target_kind, shop_id FROM reports
      WHERE name IN ('深圳所有歌志轩拉面', '地铁站所有的新疆烧烤')
      ORDER BY name
    `).all()
    assert.equal(broad.length, 2)
    assert.ok(broad.every((row) => row.shop_id === null))
    assert.deepEqual(new Set(broad.map((row) => row.target_kind)), new Set(['brand', 'area']))
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS n FROM shops s
      WHERE s.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM recommendations r WHERE r.shop_id = s.id)
    `).get().n, 24)
  })
})

test('copies the unchanged source tables', () => {
  withDb((db) => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source_tabs').get().n, 20)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tips').get().n, 7)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM districts').get().n, 12)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM categories').get().n, 4)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM likes_entries').get().n, 4)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM actions').get().n, 9)
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM about_notes WHERE kind = 'quality_issue'").get().n,
      6,
    )
  })
})

test('votes migration keeps old shop votes and moves attributable ones to recommendations', async () => {
  const { migrateVotes } = await import('../scripts/migrate-votes.mjs')
  const schema = readFileSync(new URL('../schema-v2.sql', import.meta.url), 'utf8')
  const dir = mkdtempSync(join(tmpdir(), 'szms-votes-migration-'))
  const dbPath = join(dir, 'old.sqlite')
  try {
    const old = new DatabaseSync(dbPath)
    old.exec(schema)
    // Turn the fresh schema back into the pre-recommendation-votes shape.
    old.exec(`
      DROP VIEW shop_stats;
      DROP TABLE recommendation_votes;
      DROP TABLE legacy_shop_votes;
      CREATE TABLE votes (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
        recommendation_id TEXT REFERENCES recommendations(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, shop_id)
      );
      CREATE INDEX idx_votes_shop ON votes(shop_id);
      CREATE INDEX idx_votes_recommendation ON votes(recommendation_id);
    `)
    old.exec(`
      INSERT INTO users(id, display_name, role) VALUES
        ('u-mig', '用户一', 'member'), ('u-mig2', '用户二', 'member');
      INSERT INTO shops(id, name, category, scope, origin) VALUES
        ('s-one', '单推荐店', 'food', 'branch', 'sheet'),
        ('s-multi', '多推荐店', 'drink', 'brand', 'sheet');
      INSERT INTO recommendations(id, shop_id, origin, user_id, item, status) VALUES
        ('r-one', 's-one', 'user', 'u-mig', '菜一', 'published'),
        ('r-multi-a', 's-multi', 'user', 'u-mig', '饮品一', 'published'),
        ('r-multi-b', 's-multi', 'user', 'u-mig', '饮品二', 'published');
      INSERT INTO votes(user_id, shop_id, value, recommendation_id) VALUES
        ('u-mig', 's-one', 1, NULL),
        ('u-mig', 's-multi', -1, NULL),
        ('u-mig2', 's-multi', 1, 'r-multi-b');
    `)
    old.close()

    assert.equal(migrateVotes({ dbPath, backup: false }).changed, true)
    const db = new DatabaseSync(dbPath)
    try {
      assert.equal(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'votes'").get(), undefined)
      assert.deepEqual(
        db.prepare('SELECT user_id, recommendation_id, value FROM recommendation_votes ORDER BY user_id, recommendation_id').all()
          .map((row) => ({ ...row })),
        [
          { user_id: 'u-mig', recommendation_id: 'r-one', value: 1 },
          { user_id: 'u-mig2', recommendation_id: 'r-multi-b', value: 1 },
        ],
      )
      assert.deepEqual(
        db.prepare('SELECT user_id, shop_id, value FROM legacy_shop_votes ORDER BY user_id, shop_id').all()
          .map((row) => ({ ...row })),
        [{ user_id: 'u-mig', shop_id: 's-multi', value: -1 }],
      )
      const one = db.prepare("SELECT * FROM shop_stats WHERE shop_id = 's-one'").get()
      assert.equal(one.site_like_count, 1)
      assert.equal(one.site_dislike_count, 0)
      assert.equal(one.legacy_like_count, 0)
      const multi = db.prepare("SELECT * FROM shop_stats WHERE shop_id = 's-multi'").get()
      assert.equal(multi.site_like_count, 1)
      assert.equal(multi.site_dislike_count, 1)
      assert.equal(multi.legacy_like_count, 0)
      assert.equal(multi.legacy_dislike_count, 1)
    } finally {
      db.close()
    }
    assert.equal(migrateVotes({ dbPath, backup: false }).changed, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('votes migration also accepts the original shop-vote table without value or recommendation columns', async () => {
  const { migrateVotes } = await import('../scripts/migrate-votes.mjs')
  const schema = readFileSync(new URL('../schema-v2.sql', import.meta.url), 'utf8')
  const dir = mkdtempSync(join(tmpdir(), 'szms-votes-legacy-'))
  const dbPath = join(dir, 'old.sqlite')
  try {
    const old = new DatabaseSync(dbPath)
    old.exec(schema)
    old.exec(`
      DROP VIEW shop_stats;
      DROP TABLE recommendation_votes;
      DROP TABLE legacy_shop_votes;
      CREATE TABLE votes (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, shop_id)
      );
      INSERT INTO users(id, display_name, role) VALUES
        ('u-old', '老用户一', 'member'), ('u-old2', '老用户二', 'member');
      INSERT INTO shops(id, name, category, scope, origin) VALUES
        ('s-one', '老单推荐店', 'food', 'branch', 'sheet'),
        ('s-multi', '老多推荐店', 'drink', 'brand', 'sheet');
      INSERT INTO recommendations(id, shop_id, origin, user_id, item, status) VALUES
        ('r-old', 's-one', 'user', 'u-old', '老菜', 'published'),
        ('r-old-a', 's-multi', 'user', 'u-old', '老饮品一', 'published'),
        ('r-old-b', 's-multi', 'user', 'u-old', '老饮品二', 'published');
      INSERT INTO votes(user_id, shop_id) VALUES
        ('u-old', 's-one'), ('u-old2', 's-multi');
    `)
    old.close()

    assert.equal(migrateVotes({ dbPath, backup: false }).changed, true)
    const db = new DatabaseSync(dbPath)
    try {
      assert.deepEqual(
        db.prepare('SELECT user_id, recommendation_id, value FROM recommendation_votes ORDER BY user_id').all()
          .map((row) => ({ ...row })),
        [{ user_id: 'u-old', recommendation_id: 'r-old', value: 1 }],
      )
      assert.deepEqual(
        db.prepare('SELECT user_id, shop_id, value FROM legacy_shop_votes ORDER BY user_id').all()
          .map((row) => ({ ...row })),
        [{ user_id: 'u-old2', shop_id: 's-multi', value: 1 }],
      )
    } finally {
      db.close()
    }
    assert.equal(migrateVotes({ dbPath, backup: false }).changed, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refuses to rebuild a database that already has community data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-v2-guard-'))
  const dbPath = join(dir, 'test.sqlite')
  try {
    buildV2Database({ sourcePath, dbPath })
    const writable = new DatabaseSync(dbPath)
    writable.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-test', '测试用户', 'admin')").run()
    writable.close()

    assert.throws(
      () => buildV2Database({ sourcePath, dbPath }),
      /已经包含用户\/社区数据/,
    )

    const check = new DatabaseSync(dbPath, { readOnly: true })
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u-test'").get().n, 1)
    check.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
