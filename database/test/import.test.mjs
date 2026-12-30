import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildDatabase, matchKey } from '../scripts/build-db.mjs'

const fixturePath = fileURLToPath(new URL('./fixtures/minimal-sheet.json', import.meta.url))
const liveSourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))
const hasLiveSnapshot = existsSync(liveSourcePath)

function withDb(sourcePath, run) {
  const dir = mkdtempSync(join(tmpdir(), 'szms-import-'))
  const dbPath = join(dir, 'test.sqlite')
  try {
    const result = buildDatabase({ sourcePath, dbPath })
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

test('fixture: normalizes usable rows, skips blanks/serials, applies tip name corrections, merges likes and groups warnings', () => {
  withDb(fixturePath, (db, result) => {
    assert.equal(result.places, 11)
    assert.equal(result.warnings, 5)
    assert.equal(result.tips, 3)
    assert.equal(result.actions, 3)
    assert.equal(result.likesEntries, 1)
    assert.equal(result.notes, 3)

    const count = (sql, ...params) => db.prepare(sql).get(...params).n
    assert.equal(count('SELECT COUNT(*) AS n FROM places'), 11)
    assert.deepEqual(
      Object.fromEntries(
        db.prepare('SELECT category, COUNT(*) AS n FROM places GROUP BY category ORDER BY category').all()
          .map((row) => [row.category, row.n]),
      ),
      { drink: 2, entertainment: 1, food: 7, snack: 1 },
    )
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE district = '福田区'"), 2)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE district = '宝安区'"), 3)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE district = '深圳市外'"), 1)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE district = '深汕合作区'"), 0)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE TRIM(name) = '' OR name IS NULL"), 0)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE name = '（未填店名）'"), 1)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE name = '测试麻辣土豆片'"), 1)

    const beef = db.prepare("SELECT * FROM places WHERE name = '测试牛腩饭店'").get()
    assert.equal(beef.praise, 3)
    assert.equal(beef.criticism, 1)
    assert.equal(beef.recommender, '推荐人甲')

    const stirred = db.prepare("SELECT * FROM places WHERE name = '测试老牌炒菜馆'").get()
    assert.equal(stirred.likes_sheet, 2)
    assert.equal(stirred.likes_log, 1)
    assert.equal(stirred.likes, 3)
    assert.equal(stirred.checkins, 1)

    const hotpot = db.prepare("SELECT * FROM places WHERE name = '测试粥底火锅'").get()
    assert.equal(hotpot.likes, 1)
    assert.equal(hotpot.likes_log, 1)

    const tea = db.prepare("SELECT * FROM places WHERE name = '1点点' AND item = '波霸奶茶'").get()
    assert.equal(tea.praise, 1)
    assert.match(tea.extra_notes, /三分糖刚好/)

    // Upstream TIP_NAME_CORRECTIONS: 'x' -> '美团外卖宝藏券', raw preserved.
    const correctedTip = db.prepare('SELECT name, raw FROM tips WHERE source_row = 4').get()
    assert.equal(correctedTip.name, '美团外卖宝藏券')
    assert.match(correctedTip.raw, /"x"/)

    const warningGroups = db.prepare('SELECT normalized_name, COUNT(*) AS n FROM warnings GROUP BY normalized_name').all()
    assert.equal(warningGroups.length, 4)
    assert.equal(warningGroups.find((row) => row.n === 2)?.normalized_name, matchKey('测试踩雷螺蛳粉（坪洲店）'))

    assert.equal(count('SELECT COUNT(*) AS n FROM source_tabs'), 20)
    assert.equal(count('SELECT COUNT(*) AS n FROM districts'), 12)
    assert.equal(count('SELECT COUNT(*) AS n FROM categories'), 4)
  })
})

test('fixture: guards empty matchKey, duplicate (name, district) likes ambiguity, and missing PLACE_TABS', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-import-edge-'))
  try {
    const data = JSON.parse(readFileSync(fixturePath, 'utf8'))
    const futian = data.sheets.find((sheet) => sheet.name === '福田区')
    futian.rows.push([{ v: 10 }, { v: '同区重名测试店' }, { v: '福田A路' }, { v: '菜A' }, { v: '甲' }])
    futian.rows.push([{ v: 11 }, { v: '同区重名测试店' }, { v: '福田B路' }, { v: '菜B' }, { v: '乙' }])
    futian.rows.push([{ v: 12 }, { v: '---' }, { v: '福田C路' }, { v: '菜C' }, { v: '丙' }])

    const interact = data.sheets.find((sheet) => sheet.name === '打卡点赞')
    interact.rows.push([
      { v: '。。。' }, { v: '点赞' }, { v: '福田区' }, null,
      { v: '同区重名测试店' }, { v: '福田区' }, null,
      { v: '同区重名测试店' }, { v: '福田区' }, { v: 9 },
    ])
    interact.rows.push([{ v: '完全不存在的门店XYZ' }, { v: '点赞' }, { v: '福田区' }])

    const customSource = join(dir, 'edge-sheet.json')
    const dbPath = join(dir, 'edge.sqlite')
    writeFileSync(customSource, JSON.stringify(data))

    buildDatabase({ sourcePath: customSource, dbPath })
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const dupes = db.prepare("SELECT likes_sheet FROM places WHERE name = '同区重名测试店'").all()
      assert.equal(dupes.length, 2)
      assert.ok(dupes.every((row) => row.likes_sheet === 0), 'ambiguous same-district duplicates must not silently get likes')

      const punct = db.prepare("SELECT likes_log FROM places WHERE name = '---'").get()
      assert.equal(punct.likes_log, 0, 'empty matchKey must not absorb unmatched actions')

      const unmatchedPunctAction = db.prepare("SELECT matched_place_id FROM actions WHERE store = '。。。'").get()
      assert.equal(unmatchedPunctAction.matched_place_id, null)
    } finally {
      db.close()
    }

    // Missing any PLACE_TABS sheet must abort by default to prevent mass hiding.
    const missingTabData = { ...data, sheets: data.sheets.filter((sheet) => sheet.name !== '宝安区') }
    const missingPath = join(dir, 'missing-tab.json')
    writeFileSync(missingPath, JSON.stringify(missingTabData))
    assert.throws(
      () => buildDatabase({ sourcePath: missingPath, dbPath: join(dir, 'missing.sqlite') }),
      /缺少必需的内容子表.*宝安区/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live snapshot: normalizes every usable row and preserves upstream anchor & tip-correction invariants', {
  skip: !hasLiveSnapshot && '缺少本地 database/source/sheet-data.json（见 pnpm fetch:sheet）',
}, () => {
  withDb(liveSourcePath, (db, result) => {
    const count = (sql, ...params) => db.prepare(sql).get(...params).n
    assert.ok(result.places >= 276, `expected >= 276 places, got ${result.places}`)
    assert.ok(result.warnings >= 27, `expected >= 27 warnings, got ${result.warnings}`)
    assert.ok(result.tips >= 7, `expected >= 7 tips, got ${result.tips}`)
    assert.equal(count('SELECT COUNT(*) AS n FROM places'), result.places)

    const byCat = Object.fromEntries(
      db.prepare('SELECT category, COUNT(*) AS n FROM places GROUP BY category').all()
        .map((row) => [row.category, row.n]),
    )
    assert.ok(byCat.food >= 219)
    assert.ok(byCat.drink >= 29)
    assert.ok(byCat.snack >= 26)
    assert.ok(byCat.entertainment >= 2)
    assert.equal(byCat.food + byCat.drink + byCat.snack + byCat.entertainment, result.places)

    assert.ok(count("SELECT COUNT(*) AS n FROM places WHERE district = '福田区'") >= 35)
    assert.ok(count("SELECT COUNT(*) AS n FROM places WHERE district = '宝安区'") >= 45)
    assert.ok(count("SELECT COUNT(*) AS n FROM places WHERE district = '深圳市外'") >= 15)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE TRIM(name) = '' OR name IS NULL"), 0)
    assert.ok(count("SELECT COUNT(*) AS n FROM places WHERE name = '（未填店名）'") >= 1)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE name = '子弟土豆片（麻辣味、原味）'"), 1)

    const place = db.prepare("SELECT * FROM places WHERE name = '潮汕食代168'").get()
    assert.ok(place)
    assert.equal(place.category, 'food')
    assert.equal(place.district, '福田区')
    assert.equal(place.dishes, '牛腩饭')
    assert.equal(place.recommender, 'E')
    assert.equal(place.source_tab, '福田区')
    assert.equal(place.source_row, 2)

    const drink = db.prepare("SELECT * FROM places WHERE name = '茉酸奶'").get()
    assert.equal(drink.category, 'drink')
    assert.equal(drink.item, '巴旦木牛油果')

    const entertainment = db.prepare("SELECT * FROM places WHERE name = 'sleep spa按摩洗头足疗'").get()
    assert.equal(entertainment.category, 'entertainment')

    const outside = db.prepare("SELECT * FROM places WHERE name = '村头榕边烧烤龙虾馆（虎门村头店）'").get()
    assert.equal(outside.district, '深圳市外')

    const corrected = db.prepare('SELECT name, raw FROM tips WHERE source_row = 5').get()
    assert.equal(corrected.name, '美团外卖宝藏券')
    assert.match(corrected.raw, /"x"/)

    const sumRow = db.prepare('SELECT SUM(likes_sheet) AS s, SUM(likes_log) AS l, SUM(likes) AS t FROM places').get()
    assert.equal(sumRow.t, sumRow.s + sumRow.l)
    assert.ok(sumRow.t >= 15)

    const warningGroups = db.prepare('SELECT normalized_name, COUNT(*) AS n FROM warnings GROUP BY normalized_name').all()
    assert.ok(warningGroups.some((row) => row.n >= 2 && /阿文螺蛳粉/.test(row.normalized_name)))

    assert.equal(count('SELECT COUNT(*) AS n FROM source_tabs'), 20)
    assert.equal(count('SELECT COUNT(*) AS n FROM districts'), 12)
    assert.ok(count("SELECT COUNT(*) AS n FROM tips WHERE name = '闲鱼'") >= 1)
    assert.ok(count("SELECT COUNT(*) AS n FROM about_notes WHERE kind = 'quality_issue'") >= 1)
  })
})
