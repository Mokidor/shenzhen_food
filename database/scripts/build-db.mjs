/**
 * Turn the extracted Tencent Docs snapshot into the site's v1 staging SQLite database.
 *
 * The source file is a read-only snapshot (see database/source/README.md).
 * Running this script again rebuilds database/data/shenzhen-food.sqlite from it.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SOURCE = resolve(HERE, '../source/sheet-data.json')
const DEFAULT_SCHEMA = resolve(HERE, '../schema.sql')
const DEFAULT_DATABASE = resolve(HERE, '../data/shenzhen-food.sqlite')

const DISTRICT_ORDER = [
  '福田区', '罗湖区', '南山区', '宝安区', '龙岗区', '龙华区',
  '盐田区', '坪山区', '光明区', '大鹏新区', '深汕合作区', '深圳市外',
]

export const CATEGORY_INFO = {
  food: { label: '美食', description: '各区小店、自助、烧烤与市外延伸', sortOrder: 0 },
  drink: { label: '饮品 甜品', description: '按店名 + 品名记录，含价格与点单攻略', sortOrder: 1 },
  snack: { label: '零食饮料', description: '网购为主，带规格、价格和盒友认证', sortOrder: 2 },
  entertainment: { label: '休闲娱乐', description: '按摩、足疗等非吃饭去处', sortOrder: 3 },
}

// Manual display-label corrections while keeping the raw sheet cell untouched.
// The source doc still uses the placeholder "x" for the WeChat search tip.
export const TIP_NAME_CORRECTIONS = new Map([
  ['x', '美团外卖宝藏券'],
])

const PLACE_TABS = {
  福田区: { category: 'food', district: '福田区', headerRow: 0 },
  罗湖区: { category: 'food', district: '罗湖区', headerRow: 0 },
  南山区: { category: 'food', district: '南山区', headerRow: 0 },
  宝安区: { category: 'food', district: '宝安区', headerRow: 0 },
  龙岗区: { category: 'food', district: '龙岗区', headerRow: 0 },
  龙华区: { category: 'food', district: '龙华区', headerRow: 0 },
  盐田区: { category: 'food', district: '盐田区', headerRow: 0 },
  坪山区: { category: 'food', district: '坪山区', headerRow: 0 },
  光明区: { category: 'food', district: '光明区', headerRow: 0 },
  大鹏新区: { category: 'food', district: '大鹏新区', headerRow: 0 },
  深圳市外: { category: 'food', district: '深圳市外', headerRow: 0 },
  休闲娱乐: { category: 'entertainment', district: null, headerRow: 0 },
  '饮品 甜品': { category: 'drink', district: null, headerRow: 1 },
  零食饮料: { category: 'snack', district: null, headerRow: 1 },
}

const PLACE_TAB_ORDER = [
  '福田区', '罗湖区', '南山区', '宝安区', '龙岗区', '龙华区',
  '盐田区', '坪山区', '光明区', '大鹏新区', '深圳市外',
  '饮品 甜品', '零食饮料', '休闲娱乐',
]

const TAB_KINDS = {
  '总览': 'overview',
  '数据总结': 'insights',
  '便宜干饭焚诀': 'tips',
  '打卡点赞': 'interactions',
  '黑榜避雷！！！': 'warnings',
  '福田区': 'places-district',
  '罗湖区': 'places-district',
  '南山区': 'places-district',
  '宝安区': 'places-district',
  '龙岗区': 'places-district',
  '龙华区': 'places-district',
  '盐田区': 'places-district',
  '坪山区': 'places-district',
  '光明区': 'places-district',
  '大鹏新区': 'places-district',
  '深圳市外': 'places-outside',
  '休闲娱乐': 'places-entertainment',
  '饮品 甜品': 'places-drink',
  '零食饮料': 'places-snack',
  '深汕合作区': 'places-empty',
}

const SECTION_TITLE = /^[一二三四五六七八九十]+、/

function cellText(cell) {
  const value = cell?.v
  if (value === null || value === undefined) return ''
  return String(value).replace(/\u00a0/g, ' ').trim()
}

/** Case- and punctuation-insensitive key used for matching source & community rows. */
export function matchKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·•.,，。;；:：'"“”‘’()（）[\]【】\-_—/\\]/g, '')
}

/** Lowercase/NFKC text stored for SQL LIKE searches. */
export function searchKey(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

function valueAt(sheet, row, col) {
  return cellText(sheet?.rows?.[row]?.[col])
}

function rowIsMeaningful(row) {
  return (row ?? []).slice(1).some((cell) => cellText(cell) !== '')
}

function parseCount(value) {
  const text = cellText(value)
  if (!/^\d+$/.test(text)) return null
  return Number.parseInt(text, 10)
}

function rawRow(row) {
  return JSON.stringify((row ?? []).map((cell) => {
    if (!cell) return null
    return cell.l ? { v: cell.v, l: cell.l } : { v: cell.v }
  }))
}

function findSectionIndex(sheet, marker) {
  return (sheet?.rows ?? []).findIndex((row) => cellText(row?.[0]).includes(marker))
}

function parseCuratorNotes(sheets) {
  const summary = sheets.find((sheet) => sheet?.name === '数据总结')
  if (!summary || !Array.isArray(summary.rows)) return []
  const notes = []
  const push = (kind, rows) => {
    rows.forEach((payload, index) => {
      notes.push({ kind, position: index + 1, payload: JSON.stringify(payload) })
    })
  }

  const qualityStart = findSectionIndex(summary, '数据质量问题')
  if (qualityStart >= 0) {
    const rows = []
    for (let r = qualityStart + 1; r < summary.rows.length; r++) {
      const first = valueAt(summary, r, 0)
      if (SECTION_TITLE.test(first)) break
      if (!first || first === '问题') continue
      rows.push({
        issue: first,
        scope: valueAt(summary, r, 1),
        suggestion: valueAt(summary, r, 2),
      })
    }
    push('quality_issue', rows)
  }

  const contentStart = findSectionIndex(summary, '内容画像')
  if (contentStart >= 0) {
    const rows = []
    for (let r = contentStart + 1; r < summary.rows.length; r++) {
      const first = valueAt(summary, r, 0)
      if (SECTION_TITLE.test(first)) break
      if (!first || first === '品类') continue
      rows.push({ category: first, examples: valueAt(summary, r, 1) })
    }
    push('content_profile', rows)
  }

  const nextStart = findSectionIndex(summary, '下一步建议')
  if (nextStart >= 0) {
    const rows = []
    for (let r = nextStart + 1; r < summary.rows.length; r++) {
      const first = valueAt(summary, r, 0)
      if (SECTION_TITLE.test(first)) break
      if (!first) continue
      rows.push({ text: first })
    }
    push('next_step', rows)
  }

  return notes
}

/**
 * Build the v1 staging SQLite database from the extracted sheet snapshot.
 * @param {{sourcePath?: string, schemaPath?: string, dbPath?: string, allowMissingTabs?: boolean}} options
 */
export function buildDatabase(options = {}) {
  const sourcePath = options.sourcePath ?? DEFAULT_SOURCE
  const schemaPath = options.schemaPath ?? DEFAULT_SCHEMA
  const dbPath = options.dbPath ?? DEFAULT_DATABASE

  if (!existsSync(sourcePath)) {
    throw new Error(`找不到源快照文件：${sourcePath}。请先运行 pnpm fetch:sheet 拉取快照或传入有效的 sourcePath。`)
  }
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
  const schemaSql = readFileSync(schemaPath, 'utf8')
  const sheets = source.sheets ?? []
  const byName = new Map(sheets.map((sheet) => [sheet?.name, sheet]))

  if (!byName.has('数据总结') || !byName.has('打卡点赞')) {
    throw new Error('source snapshot is missing expected tabs (数据总结 / 打卡点赞)')
  }
  if (!options.allowMissingTabs) {
    const missingPlaceTabs = PLACE_TAB_ORDER.filter((tabName) => !byName.has(tabName))
    if (missingPlaceTabs.length > 0) {
      throw new Error(`source snapshot 缺少必需的内容子表，已中止以防误隐藏：${missingPlaceTabs.join('、')}`)
    }
  }

  mkdirSync(dirname(dbPath), { recursive: true })
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })

  const db = new DatabaseSync(dbPath)
  let inTransaction = false
  let counts
  try {
    db.exec(schemaSql)

    const now = new Date().toISOString()
    const insertMeta = db.prepare('INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)')
    const insertCategory = db.prepare('INSERT INTO categories(key, label, description, sort_order) VALUES (?, ?, ?, ?)')
    const insertDistrict = db.prepare('INSERT INTO districts(name, sort_order, kind) VALUES (?, ?, ?)')
    const insertTab = db.prepare('INSERT INTO source_tabs(id, name, kind, cells, rows) VALUES (?, ?, ?, ?, ?)')
    const insertPlace = db.prepare(`INSERT INTO places (
      id, source_tab, source_row, category, district, name, normalized_name, item, address, dishes, price, recommender,
      notes, good_notes, bad_notes, extra_notes, feedback_count, praise, criticism, likes_sheet, likes_log, likes,
      checkins, warned, warning_count, search_text, sort_order, raw
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const insertWarning = db.prepare(`INSERT INTO warnings (
      id, source_row, name, normalized_name, address, avoid_dishes, reporter, image, feedback, extra, raw
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const insertTip = db.prepare(`INSERT INTO tips (
      id, source_row, method, name, icon, example, description, raw
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    const insertAction = db.prepare(`INSERT INTO actions (
      id, store, action, district, source_row, matched_place_id, raw
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    const insertLikeEntry = db.prepare(`INSERT INTO likes_entries (
      id, name, normalized_name, district, likes, source_row
    ) VALUES (?, ?, ?, ?, ?, ?)`)
    const insertAboutNote = db.prepare('INSERT INTO about_notes(kind, position, payload) VALUES (?, ?, ?)')

    const places = []
    let sortOrder = 0
    const quality = { missingAddress: 0, missingDishOrItem: 0, missingRecommender: 0, unnamedPlaces: 0, duplicateWarningReports: 0 }

    db.exec('BEGIN')
    inTransaction = true

    for (const name of DISTRICT_ORDER) {
      insertDistrict.run(name, DISTRICT_ORDER.indexOf(name), name === '深圳市外' ? 'outside' : name === '深汕合作区' ? 'empty' : 'district')
    }
    for (const [key, info] of Object.entries(CATEGORY_INFO)) {
      insertCategory.run(key, info.label, info.description, info.sortOrder)
    }

    for (const tab of source.tabs ?? []) {
      const sheet = byName.get(tab.name)
      insertTab.run(tab.id, tab.name, TAB_KINDS[tab.name] ?? 'other', sheet?.cells ?? 0, sheet?.rows?.length ?? 0)
    }

    insertMeta.run('title', source.title ?? '深圳焚诀')
    insertMeta.run('doc_id', source.docId ?? '')
    insertMeta.run('doc_url', `https://docs.qq.com/sheet/${source.docId ?? ''}`)
    insertMeta.run('exported_at', source.exportedAt ?? '')
    insertMeta.run('imported_at', now)
    insertMeta.run('source_file', 'database/source/sheet-data.json')
    insertMeta.run('schema_version', '1')

    const summarySheet = byName.get('数据总结')
    const summaryNote = valueAt(summarySheet, 1, 0)
    if (summaryNote) insertMeta.run('summary_note', summaryNote)

    for (const tabName of PLACE_TAB_ORDER) {
      const cfg = PLACE_TABS[tabName]
      const sheet = byName.get(tabName)
      if (!cfg || !sheet) continue
      const isDrinkOrSnack = cfg.category === 'drink' || cfg.category === 'snack'
      const isFoodOrEntertainment = cfg.category === 'food' || cfg.category === 'entertainment'
      const header = sheet.rows?.[cfg.headerRow] ?? []

      for (let r = cfg.headerRow + 1; r < (sheet.rows?.length ?? 0); r++) {
        const row = sheet.rows[r]
        if (!row) continue
        const rawName = valueAt(sheet, r, 1)
        const rawItem = isDrinkOrSnack ? valueAt(sheet, r, 2) : ''
        const rawAddress = isFoodOrEntertainment ? valueAt(sheet, r, 2) : ''
        const rawThird = valueAt(sheet, r, 3)
        const recommender = valueAt(sheet, r, 4)
        if (!rowIsMeaningful(row)) continue

        if (isFoodOrEntertainment && !rawAddress) quality.missingAddress++
        if (!recommender) quality.missingRecommender++
        if (cfg.category === 'food' && !rawThird) quality.missingDishOrItem++
        if (isDrinkOrSnack && !rawItem) quality.missingDishOrItem++

        let name = rawName
        let item = rawItem
        if (!name) {
          if (item) {
            name = item
            item = ''
          } else {
            name = '（未填店名）'
            quality.unnamedPlaces++
          }
        }

        const notes = []
        const goodNotes = []
        const badNotes = []
        const extraNotes = []
        let praise = 0
        let criticism = 0
        const columns = Math.max(header.length, row.length, 5)

        for (let c = 5; c < columns; c++) {
          const value = valueAt(sheet, r, c)
          if (!value) continue
          const head = cellText(header[c])
          if (head.includes('图片')) continue
          if (head.includes('备注')) {
            notes.push(value)
          } else if (head.includes('夯') || head.includes('好评') || head.includes('赞')) {
            const count = parseCount(row[c])
            if (count === null) goodNotes.push(value)
            else praise += count
          } else if (head.includes('拉') || head.includes('孬') || head.includes('踩') || head.includes('差')) {
            const count = parseCount(row[c])
            if (count === null) badNotes.push(value)
            else criticism += count
          } else if (head.includes('反馈')) {
            extraNotes.push(value)
          } else {
            extraNotes.push(value)
          }
        }

        const dishes = isFoodOrEntertainment ? rawThird : ''
        const price = isDrinkOrSnack ? rawThird : ''
        const categoryLabel = CATEGORY_INFO[cfg.category].label
        const searchText = searchKey([
          name, item, rawAddress, dishes, price, recommender, cfg.district ?? '',
          categoryLabel, ...notes, ...goodNotes, ...badNotes, ...extraNotes,
        ].join(' | '))

        const place = {
          id: `${sheet.id}-${r + 1}`,
          sourceTab: tabName,
          sourceRow: r + 1,
          category: cfg.category,
          district: cfg.district,
          name,
          normalizedName: matchKey(name),
          item,
          address: rawAddress,
          dishes,
          price,
          recommender,
          notes,
          goodNotes,
          badNotes,
          extraNotes,
          feedbackCount: notes.length + goodNotes.length + badNotes.length + extraNotes.length,
          praise,
          criticism,
          searchText,
          sortOrder: sortOrder++,
          raw: rawRow(row),
        }
        places.push(place)
        insertPlace.run(
          place.id, place.sourceTab, place.sourceRow, place.category, place.district, place.name,
          place.normalizedName, place.item, place.address, place.dishes, place.price, place.recommender,
          JSON.stringify(place.notes), JSON.stringify(place.goodNotes), JSON.stringify(place.badNotes),
          JSON.stringify(place.extraNotes), place.feedbackCount, place.praise, place.criticism, 0, 0, 0, 0, 0, 0,
          place.searchText, place.sortOrder, place.raw,
        )
      }
    }

    const tipsSheet = byName.get('便宜干饭焚诀')
    const tips = []
    if (tipsSheet) {
      for (let r = 1; r < (tipsSheet.rows?.length ?? 0); r++) {
        const rawName = valueAt(tipsSheet, r, 1)
        if (!rawName) continue
        const name = TIP_NAME_CORRECTIONS.get(rawName) ?? rawName
        const tip = {
          id: `tip-${r + 1}`,
          sourceRow: r + 1,
          method: valueAt(tipsSheet, r, 0),
          name,
          icon: valueAt(tipsSheet, r, 2),
          example: valueAt(tipsSheet, r, 3),
          description: valueAt(tipsSheet, r, 4),
          raw: rawRow(tipsSheet.rows[r]),
        }
        tips.push(tip)
        insertTip.run(tip.id, tip.sourceRow, tip.method, tip.name, tip.icon, tip.example, tip.description, tip.raw)
      }
    }

    const warningsSheet = byName.get('黑榜避雷！！！')
    const warnings = []
    if (warningsSheet) {
      for (let r = 2; r < (warningsSheet.rows?.length ?? 0); r++) {
        const name = valueAt(warningsSheet, r, 1)
        if (!name) continue
        const extraValues = []
        for (let c = 7; c < Math.max(warningsSheet.rows[r]?.length ?? 0, 7); c++) {
          const value = valueAt(warningsSheet, r, c)
          if (value) extraValues.push(value)
        }
        const warning = {
          id: `warn-${r + 1}`,
          sourceRow: r + 1,
          name,
          normalizedName: matchKey(name),
          address: valueAt(warningsSheet, r, 2),
          avoidDishes: valueAt(warningsSheet, r, 3),
          reporter: valueAt(warningsSheet, r, 4),
          image: valueAt(warningsSheet, r, 5),
          feedback: valueAt(warningsSheet, r, 6),
          extra: extraValues.join('\n'),
          raw: rawRow(warningsSheet.rows[r]),
        }
        warnings.push(warning)
        insertWarning.run(
          warning.id, warning.sourceRow, warning.name, warning.normalizedName, warning.address,
          warning.avoidDishes, warning.reporter, warning.image, warning.feedback, warning.extra, warning.raw,
        )
      }
    }

    const interactionSheet = byName.get('打卡点赞')
    const likesEntries = []
    const actions = []
    if (interactionSheet) {
      for (let r = 1; r < (interactionSheet.rows?.length ?? 0); r++) {
        const name = valueAt(interactionSheet, r, 7) || valueAt(interactionSheet, r, 4)
        const likes = parseCount(interactionSheet.rows[r]?.[9])
        if (name && likes !== null && likes > 0) {
          const entry = {
            id: `like-${r + 1}`,
            sourceRow: r + 1,
            name,
            normalizedName: matchKey(name),
            district: valueAt(interactionSheet, r, 8) || valueAt(interactionSheet, r, 5),
            likes,
          }
          likesEntries.push(entry)
          insertLikeEntry.run(entry.id, entry.name, entry.normalizedName, entry.district, entry.likes, entry.sourceRow)
        }
      }
      for (let r = 1; r < (interactionSheet.rows?.length ?? 0); r++) {
        const store = valueAt(interactionSheet, r, 0)
        const action = valueAt(interactionSheet, r, 1)
        if (!store || !action || action === '动作') continue
        const entry = {
          id: `action-${r + 1}`,
          sourceRow: r + 1,
          store,
          action,
          district: valueAt(interactionSheet, r, 2),
        }
        actions.push(entry)
        insertAction.run(entry.id, entry.store, entry.action, entry.district, entry.sourceRow, null, rawRow(interactionSheet.rows[r]))
      }
    }

    // Store lists per (name, district) so duplicates in the same district are
    // treated as ambiguous instead of silently overwritten by the last row.
    const byNameAndDistrict = new Map()
    const byNormalizedName = new Map()
    for (const place of places) {
      const key = place.normalizedName
      if (!key) continue
      const list = byNormalizedName.get(key) ?? []
      list.push(place)
      byNormalizedName.set(key, list)
      const districtKey = `${key}|${place.district ?? ''}`
      const districtList = byNameAndDistrict.get(districtKey) ?? []
      districtList.push(place)
      byNameAndDistrict.set(districtKey, districtList)
    }

    const likesSheetByPlace = new Map()
    for (const entry of likesEntries) {
      if (!entry.normalizedName) continue
      const withDistrict = entry.district
        ? (byNameAndDistrict.get(`${entry.normalizedName}|${entry.district}`) ?? [])
        : []
      let matches
      if (withDistrict.length === 1) {
        matches = withDistrict
      } else if (withDistrict.length > 1) {
        matches = []
      } else if (!entry.district) {
        matches = byNormalizedName.get(entry.normalizedName) ?? []
      } else {
        matches = (byNormalizedName.get(entry.normalizedName) ?? []).filter((place) => !place.district)
      }
      if (matches.length === 1) {
        likesSheetByPlace.set(matches[0].id, (likesSheetByPlace.get(matches[0].id) ?? 0) + entry.likes)
      }
    }

    const actionCounts = new Map()
    const updateActionMatch = db.prepare('UPDATE actions SET matched_place_id = ? WHERE id = ?')
    for (const action of actions) {
      const key = matchKey(action.store)
      if (!key) continue
      let candidates = byNormalizedName.get(key) ?? []
      if (candidates.length === 0) {
        for (const [placeKey, list] of byNormalizedName) {
          if (!placeKey) continue
          if (placeKey.includes(key) || key.includes(placeKey)) candidates = candidates.concat(list)
        }
      }
      if (candidates.length > 1 && action.district) {
        const districtMatches = candidates.filter((place) => place.district === action.district)
        if (districtMatches.length > 0) candidates = districtMatches
      }
      const matched = candidates.length === 1 ? candidates[0] : null
      if (matched) {
        const countsForPlace = actionCounts.get(matched.id) ?? { likes: 0, checkins: 0 }
        if (action.action.includes('点赞')) countsForPlace.likes += 1
        if (action.action.includes('打卡')) countsForPlace.checkins += 1
        actionCounts.set(matched.id, countsForPlace)
        updateActionMatch.run(matched.id, action.id)
      }
    }

    quality.duplicateWarningReports = warnings.length - new Set(warnings.map((warning) => warning.normalizedName)).size

    const warningCounts = new Map()
    for (const warning of warnings) {
      if (!warning.normalizedName) continue
      warningCounts.set(warning.normalizedName, (warningCounts.get(warning.normalizedName) ?? 0) + 1)
    }

    const updatePlace = db.prepare(`UPDATE places SET
      likes_sheet = ?, likes_log = ?, likes = ?, checkins = ?, warned = ?, warning_count = ?
      WHERE id = ?`)
    for (const place of places) {
      const key = place.normalizedName
      const likesSheet = likesSheetByPlace.get(place.id) ?? 0
      const countsForPlace = actionCounts.get(place.id) ?? { likes: 0, checkins: 0 }
      const warningCount = key ? (warningCounts.get(key) ?? 0) : 0
      updatePlace.run(
        likesSheet,
        countsForPlace.likes,
        likesSheet + countsForPlace.likes,
        countsForPlace.checkins,
        warningCount > 0 ? 1 : 0,
        warningCount,
        place.id,
      )
      place.likes_sheet = likesSheet
      place.likes_log = countsForPlace.likes
      place.likes = likesSheet + countsForPlace.likes
      place.checkins = countsForPlace.checkins
      place.warned = warningCount > 0 ? 1 : 0
      place.warning_count = warningCount
    }

    insertMeta.run('quality_json', JSON.stringify(quality))

    const curatorNotes = parseCuratorNotes(sheets)
    for (const note of curatorNotes) {
      insertAboutNote.run(note.kind, note.position, note.payload)
    }

    counts = {
      places: places.length,
      warnings: warnings.length,
      tips: tips.length,
      actions: actions.length,
      likesEntries: likesEntries.length,
      notes: curatorNotes.length,
    }
    db.exec('COMMIT')
    inTransaction = false
  } catch (error) {
    if (inTransaction) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
    }
    throw error
  } finally {
    try { db.close() } catch { /* ignore */ }
  }

  return counts
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const result = buildDatabase()
  console.log('已重建数据库：')
  console.log(`  places=${result.places} warnings=${result.warnings} tips=${result.tips} actions=${result.actions}`)
  console.log(`  likesEntries=${result.likesEntries} notes=${result.notes}`)
  console.log(`  file=${DEFAULT_DATABASE}`)
}
