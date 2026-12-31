/**
 * Pure Web Standard Tencent Docs snapshot normalizer & v2 projector.
 *
 * Zero `node:*` imports — produces 100% identical v2 content rows (including
 * upstream `TIP_NAME_CORRECTIONS` and `BRAND_ALIASES` merged stub shops),
 * stable shop IDs, and locale-independent SHA-256 `contentHash` across
 * Cloudflare Workers, Pages Functions, and local Node.js scripts.
 */

export const DISTRICT_ORDER = Object.freeze([
  '福田区', '罗湖区', '南山区', '宝安区', '龙岗区', '龙华区',
  '盐田区', '坪山区', '光明区', '大鹏新区', '深汕合作区', '深圳市外',
])

export const CATEGORY_INFO = Object.freeze({
  food: Object.freeze({ label: '美食', description: '各区小店、自助、烧烤与市外延伸', sortOrder: 0 }),
  drink: Object.freeze({ label: '饮品 甜品', description: '按店名 + 品名记录，含价格与点单攻略', sortOrder: 1 }),
  snack: Object.freeze({ label: '零食饮料', description: '网购为主，带规格、价格和盒友认证', sortOrder: 2 }),
  entertainment: Object.freeze({ label: '休闲娱乐', description: '按摩、足疗等非吃饭去处', sortOrder: 3 }),
})

// Manual display-label corrections while keeping the raw sheet cell untouched.
export const TIP_NAME_CORRECTIONS = new Map([
  ['x', '美团外卖宝藏券'],
])

// Confirmed brand aliases. Keys are v1 normalized_name values. The old alias
// shop is kept as a merged stub so existing links still resolve, while its
// recommendations move to the canonical shop.
export const BRAND_ALIASES = new Map([
  ['1点点', { name: '一点点', normalized: '一点点' }],
  ['瑞星咖啡', { name: '瑞幸咖啡', normalized: '瑞幸咖啡' }],
])

export const PLACE_TABS = Object.freeze({
  福田区: Object.freeze({ category: 'food', district: '福田区', headerRow: 0 }),
  罗湖区: Object.freeze({ category: 'food', district: '罗湖区', headerRow: 0 }),
  南山区: Object.freeze({ category: 'food', district: '南山区', headerRow: 0 }),
  宝安区: Object.freeze({ category: 'food', district: '宝安区', headerRow: 0 }),
  龙岗区: Object.freeze({ category: 'food', district: '龙岗区', headerRow: 0 }),
  龙华区: Object.freeze({ category: 'food', district: '龙华区', headerRow: 0 }),
  盐田区: Object.freeze({ category: 'food', district: '盐田区', headerRow: 0 }),
  坪山区: Object.freeze({ category: 'food', district: '坪山区', headerRow: 0 }),
  光明区: Object.freeze({ category: 'food', district: '光明区', headerRow: 0 }),
  大鹏新区: Object.freeze({ category: 'food', district: '大鹏新区', headerRow: 0 }),
  深圳市外: Object.freeze({ category: 'food', district: '深圳市外', headerRow: 0 }),
  休闲娱乐: Object.freeze({ category: 'entertainment', district: null, headerRow: 0 }),
  '饮品 甜品': Object.freeze({ category: 'drink', district: null, headerRow: 1 }),
  零食饮料: Object.freeze({ category: 'snack', district: null, headerRow: 1 }),
})

export const PLACE_TAB_ORDER = Object.freeze([
  '福田区', '罗湖区', '南山区', '宝安区', '龙岗区', '龙华区',
  '盐田区', '坪山区', '光明区', '大鹏新区', '深圳市外',
  '饮品 甜品', '零食饮料', '休闲娱乐',
])

/**
 * Exact set of `app_meta` keys owned by the source snapshot.
 * Sync engines must delete any key in this list that is absent from the new
 * snapshot (e.g., when `summary_note` is cleared) while leaving runtime keys
 * (`last_sync_*`, etc.) untouched.
 */
export const SOURCE_APP_META_KEYS = Object.freeze([
  'title',
  'doc_id',
  'doc_url',
  'exported_at',
  'imported_at',
  'source_file',
  'schema_version',
  'summary_note',
  'quality_json',
  'source_content_hash',
])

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

const WARNING_SHEET = '黑榜避雷！！！'
const BROAD_REPORT_PREFIXES = [
  ['深圳所有', 'brand'],
  ['地铁站所有', 'area'],
]
const SECTION_TITLE = /^[一二三四五六七八九十]+、/

const encoder = new TextEncoder()

/** Strict locale-independent Unicode code-point comparison. */
export function compareCodePoints(a, b) {
  const x = String(a ?? '')
  const y = String(b ?? '')
  return x < y ? -1 : x > y ? 1 : 0
}

function byCodePointKey(key) {
  return (a, b) => compareCodePoints(a?.[key], b?.[key])
}

function bytesToHex(buffer) {
  const bytes = new Uint8Array(buffer)
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

async function sha256HexWeb(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(String(text)))
  return bytesToHex(digest)
}

async function stableIdWeb(prefix, value) {
  const hex = await sha256HexWeb(value)
  return `${prefix}-${hex.slice(0, 16)}`
}

function cellText(cell) {
  const value = cell?.v
  if (value === null || value === undefined) return ''
  return String(value).replace(/\u00a0/g, ' ').trim()
}

/** Case- and punctuation-insensitive key matching `build-db.mjs`. */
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

function parseNotesList(value) {
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string' && entry.trim())
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string' && entry.trim()) : []
  } catch {
    return []
  }
}

/**
 * Single source of truth for building user-recommendation search_text terms
 * across `community-shared.mjs`, `sheet-sync.mjs`, `import-source.mjs`, and
 * `export-d1.mjs`.
 *
 * Accepts either camelCase (`goodNotes`, `recommenderName`) or snake_case DB
 * row objects (`good_notes`, `recommender_name`).
 */
export function formatUserRecommendationSearchText(rec, category = null) {
  if (!rec || typeof rec !== 'object') return ''
  const dishTerms = []
  const item = String(rec.item ?? '').trim()
  const dishes = String(rec.dishes ?? '').trim()
  const extra = String(rec.extra ?? '').trim()
  for (const term of [extra, item, dishes]) {
    if (term && !dishTerms.includes(term)) dishTerms.push(term)
  }
  const price = String(rec.price ?? '').trim()
  const recommender = String(rec.recommender_name ?? rec.recommenderName ?? rec.recommender ?? '').trim()
  const categoryLabel = category ? (CATEGORY_INFO[category]?.label ?? '') : ''
  const notes = parseNotesList(rec.notes)
  const goodNotes = parseNotesList(rec.good_notes ?? rec.goodNotes)
  const badNotes = parseNotesList(rec.bad_notes ?? rec.badNotes)
  const extraNotes = parseNotesList(rec.extra_notes ?? rec.extraNotes)
  return searchKey([
    ...dishTerms,
    price,
    recommender,
    categoryLabel,
    ...notes,
    ...goodNotes,
    ...badNotes,
    ...extraNotes,
  ].filter(Boolean).join(' | '))
}

/** Single source of truth for a shop's base search_text without recommendation terms. */
export function formatShopBaseSearchText(shop) {
  if (!shop || typeof shop !== 'object') return ''
  const categoryLabel = shop.category ? (CATEGORY_INFO[shop.category]?.label ?? '') : ''
  return searchKey([
    shop.name,
    shop.district,
    shop.address,
    categoryLabel,
  ].filter(Boolean).join(' | '))
}

function nullableText(value) {
  const text = String(value ?? '').trim()
  return text || null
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

function reportTargetKind(warning) {
  for (const [prefix, kind] of BROAD_REPORT_PREFIXES) {
    if (warning.name.startsWith(prefix)) return kind
  }
  return 'shop'
}

function parseCuratorNotes(sheets) {
  const summary = sheets.find((sheet) => sheet?.name === '数据总结')
  if (!summary || !Array.isArray(summary.rows)) return []
  const notes = []
  let nextId = 1
  const push = (kind, rows) => {
    rows.forEach((payload, index) => {
      notes.push({ id: nextId++, kind, position: index + 1, payload: JSON.stringify(payload) })
    })
  }

  const qualityStart = findSectionIndex(summary, '数据质量问题')
  if (qualityStart >= 0) {
    const rows = []
    for (let r = qualityStart + 1; r < summary.rows.length; r += 1) {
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
    for (let r = contentStart + 1; r < summary.rows.length; r += 1) {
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
    for (let r = nextStart + 1; r < summary.rows.length; r += 1) {
      const first = valueAt(summary, r, 0)
      if (SECTION_TITLE.test(first)) break
      if (!first) continue
      rows.push({ text: first })
    }
    push('next_step', rows)
  }

  return notes
}

const VOLATILE_META_KEYS = new Set([
  'exported_at',
  'imported_at',
  'source_content_hash',
  'catalog_version',
  'last_sync_at',
  'last_sync_checked_at',
  'last_sync_status',
  'last_sync_summary',
  'last_sync_error',
])

function stripShopTimestamps(row) {
  return {
    id: row.id,
    name: row.name,
    normalized_name: row.normalized_name,
    district: row.district ?? null,
    address: row.address ?? null,
    category: row.category ?? null,
    scope: row.scope,
    brand: row.brand ?? null,
    search_text: row.search_text ?? '',
    sort_order: row.sort_order ?? 0,
    status: row.status,
    merged_into: row.merged_into ?? null,
    origin: row.origin,
    created_by_user_id: row.created_by_user_id ?? null,
  }
}

function stripRecTimestamps(row) {
  return {
    id: row.id,
    shop_id: row.shop_id,
    origin: row.origin,
    user_id: row.user_id ?? null,
    recommender_name: row.recommender_name ?? null,
    source_tab: row.source_tab ?? null,
    source_row: row.source_row ?? null,
    item: row.item ?? null,
    address: row.address ?? null,
    dishes: row.dishes ?? null,
    price: row.price ?? null,
    notes: row.notes ?? '[]',
    good_notes: row.good_notes ?? '[]',
    bad_notes: row.bad_notes ?? '[]',
    extra_notes: row.extra_notes ?? '[]',
    source_feedback_count: row.source_feedback_count ?? 0,
    source_praise: row.source_praise ?? 0,
    source_criticism: row.source_criticism ?? 0,
    source_likes_sheet: row.source_likes_sheet ?? 0,
    source_likes_log: row.source_likes_log ?? 0,
    source_checkins: row.source_checkins ?? 0,
    sort_order: row.sort_order ?? 0,
    raw: row.raw ?? 'null',
    status: row.status,
  }
}

function stripReportTimestamps(row) {
  return {
    id: row.id,
    origin: row.origin,
    target_kind: row.target_kind,
    shop_id: row.shop_id ?? null,
    target_label: row.target_label,
    target_normalized: row.target_normalized ?? '',
    name: row.name,
    normalized_name: row.normalized_name ?? '',
    address: row.address ?? null,
    avoid_dishes: row.avoid_dishes ?? null,
    reporter_user_id: row.reporter_user_id ?? null,
    reporter_name: row.reporter_name ?? null,
    image: row.image ?? null,
    feedback: row.feedback ?? null,
    extra: row.extra ?? null,
    source_tab: row.source_tab ?? null,
    source_row: row.source_row ?? null,
    raw: row.raw ?? 'null',
    status: row.status,
  }
}

/**
 * Produce deterministic locale-independent canonical JSON over normalized
 * source content, stripping volatile fetch/import timestamps so unchanged
 * documents always produce the exact same SHA-256 content hash under any
 * `LANG` / `LC_COLLATE` setting.
 */
export function canonicalSourceContentJson(normalized) {
  const stableMeta = [...(normalized.appMeta ?? [])]
    .filter((row) => !VOLATILE_META_KEYS.has(row.key))
    .map((row) => ({ key: row.key, value: String(row.value) }))
    .sort(byCodePointKey('key'))

  const payload = {
    appMeta: stableMeta,
    categories: [...(normalized.categories ?? [])]
      .map((row) => ({ key: row.key, label: row.label, description: row.description, sort_order: row.sort_order }))
      .sort(byCodePointKey('key')),
    districts: [...(normalized.districts ?? [])]
      .map((row) => ({ name: row.name, sort_order: row.sort_order, kind: row.kind }))
      .sort(byCodePointKey('name')),
    sourceTabs: [...(normalized.sourceTabs ?? [])]
      .map((row) => ({ id: row.id, name: row.name, kind: row.kind, cells: row.cells, rows: row.rows }))
      .sort(byCodePointKey('id')),
    tips: [...(normalized.tips ?? [])]
      .map((row) => ({
        id: row.id,
        source_row: row.source_row,
        method: row.method,
        name: row.name,
        icon: row.icon,
        example: row.example,
        description: row.description,
        raw: row.raw,
      }))
      .sort(byCodePointKey('id')),
    actions: [...(normalized.actions ?? [])]
      .map((row) => ({
        id: row.id,
        store: row.store,
        action: row.action,
        district: row.district,
        source_row: row.source_row,
        matched_place_id: row.matched_place_id ?? null,
        raw: row.raw,
      }))
      .sort(byCodePointKey('id')),
    likesEntries: [...(normalized.likesEntries ?? [])]
      .map((row) => ({
        id: row.id,
        name: row.name,
        normalized_name: row.normalized_name,
        district: row.district,
        likes: row.likes,
        source_row: row.source_row,
      }))
      .sort(byCodePointKey('id')),
    aboutNotes: [...(normalized.aboutNotes ?? [])]
      .map((row) => ({ id: row.id, kind: row.kind, position: row.position, payload: row.payload }))
      .sort((a, b) => a.id - b.id),
    shops: [...(normalized.shops ?? [])].map(stripShopTimestamps).sort(byCodePointKey('id')),
    recommendations: [...(normalized.recommendations ?? [])].map(stripRecTimestamps).sort(byCodePointKey('id')),
    reports: [...(normalized.reports ?? [])].map(stripReportTimestamps).sort(byCodePointKey('id')),
  }
  return JSON.stringify(payload)
}

/** Compute deterministic Web Crypto SHA-256 hex digest of normalized source content. */
export async function computeSourceContentHash(normalized) {
  return sha256HexWeb(canonicalSourceContentJson(normalized))
}

/**
 * Pure-JS normalization + v2 projection of a Tencent Docs `sheet-data` snapshot.
 * Matches upstream `build-db.mjs` + `build-v2.mjs` row-for-row (including
 * `TIP_NAME_CORRECTIONS` and `BRAND_ALIASES` merged stub shops).
 *
 * @param {any} source Parsed `sheet-data.json` object
 * @param {{ importedAt?: string, allowMissingTabs?: boolean }} [options]
 */
export async function normalizeSheetSnapshot(source, options = {}) {
  if (!source || typeof source !== 'object') {
    throw new Error('source snapshot 必须是有效 JSON 对象')
  }
  const sheets = Array.isArray(source.sheets) ? source.sheets : []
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

  const importedAt = options.importedAt ?? new Date().toISOString()

  const districts = DISTRICT_ORDER.map((name, index) => ({
    name,
    sort_order: index,
    kind: name === '深圳市外' ? 'outside' : name === '深汕合作区' ? 'empty' : 'district',
  }))

  const categories = Object.entries(CATEGORY_INFO).map(([key, info]) => ({
    key,
    label: info.label,
    description: info.description,
    sort_order: info.sortOrder,
  }))

  const sourceTabs = (source.tabs ?? []).map((tab) => {
    const sheet = byName.get(tab.name)
    return {
      id: tab.id,
      name: tab.name,
      kind: TAB_KINDS[tab.name] ?? 'other',
      cells: sheet?.cells ?? 0,
      rows: sheet?.rows?.length ?? 0,
    }
  })

  const quality = {
    missingAddress: 0,
    missingDishOrItem: 0,
    missingRecommender: 0,
    unnamedPlaces: 0,
    duplicateWarningReports: 0,
  }

  // 1. Parse recommendation rows (places staging projection).
  const places = []
  let sortOrder = 0
  for (const tabName of PLACE_TAB_ORDER) {
    const cfg = PLACE_TABS[tabName]
    const sheet = byName.get(tabName)
    if (!cfg || !sheet) continue
    const isDrinkOrSnack = cfg.category === 'drink' || cfg.category === 'snack'
    const isFoodOrEntertainment = cfg.category === 'food' || cfg.category === 'entertainment'
    const header = sheet.rows?.[cfg.headerRow] ?? []

    for (let r = cfg.headerRow + 1; r < (sheet.rows?.length ?? 0); r += 1) {
      const row = sheet.rows[r]
      if (!row || !rowIsMeaningful(row)) continue
      const rawName = valueAt(sheet, r, 1)
      const rawItem = isDrinkOrSnack ? valueAt(sheet, r, 2) : ''
      const rawAddress = isFoodOrEntertainment ? valueAt(sheet, r, 2) : ''
      const rawThird = valueAt(sheet, r, 3)
      const recommender = valueAt(sheet, r, 4)

      if (isFoodOrEntertainment && !rawAddress) quality.missingAddress += 1
      if (!recommender) quality.missingRecommender += 1
      if (cfg.category === 'food' && !rawThird) quality.missingDishOrItem += 1
      if (isDrinkOrSnack && !rawItem) quality.missingDishOrItem += 1

      let name = rawName
      let item = rawItem
      if (!name) {
        if (item) {
          name = item
          item = ''
        } else {
          name = '（未填店名）'
          quality.unnamedPlaces += 1
        }
      }

      const notes = []
      const goodNotes = []
      const badNotes = []
      const extraNotes = []
      let praise = 0
      let criticism = 0
      const columns = Math.max(header.length, row.length, 5)

      for (let c = 5; c < columns; c += 1) {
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

      places.push({
        id: `${sheet.id}-${r + 1}`,
        source_tab: tabName,
        source_row: r + 1,
        category: cfg.category,
        district: cfg.district,
        name,
        normalized_name: matchKey(name),
        item,
        address: rawAddress,
        dishes,
        price,
        recommender,
        notes: JSON.stringify(notes),
        good_notes: JSON.stringify(goodNotes),
        bad_notes: JSON.stringify(badNotes),
        extra_notes: JSON.stringify(extraNotes),
        feedback_count: notes.length + goodNotes.length + badNotes.length + extraNotes.length,
        praise,
        criticism,
        likes_sheet: 0,
        likes_log: 0,
        likes: 0,
        checkins: 0,
        search_text: searchText,
        sort_order: sortOrder++,
        raw: rawRow(row),
      })
    }
  }

  // 2. Money-saving tips (with upstream TIP_NAME_CORRECTIONS; raw preserves original value).
  const tipsSheet = byName.get('便宜干饭焚诀')
  const tips = []
  if (tipsSheet) {
    for (let r = 1; r < (tipsSheet.rows?.length ?? 0); r += 1) {
      const rawName = valueAt(tipsSheet, r, 1)
      if (!rawName) continue
      const name = TIP_NAME_CORRECTIONS.get(rawName) ?? rawName
      tips.push({
        id: `tip-${r + 1}`,
        source_row: r + 1,
        method: valueAt(tipsSheet, r, 0),
        name,
        icon: valueAt(tipsSheet, r, 2),
        example: valueAt(tipsSheet, r, 3),
        description: valueAt(tipsSheet, r, 4),
        raw: rawRow(tipsSheet.rows[r]),
      })
    }
  }

  // 3. Warning reports.
  const warningsSheet = byName.get(WARNING_SHEET)
  const warnings = []
  if (warningsSheet) {
    for (let r = 2; r < (warningsSheet.rows?.length ?? 0); r += 1) {
      const name = valueAt(warningsSheet, r, 1)
      if (!name) continue
      const extraValues = []
      for (let c = 7; c < Math.max(warningsSheet.rows[r]?.length ?? 0, 7); c += 1) {
        const value = valueAt(warningsSheet, r, c)
        if (value) extraValues.push(value)
      }
      warnings.push({
        id: `warn-${r + 1}`,
        source_row: r + 1,
        name,
        normalized_name: matchKey(name),
        address: valueAt(warningsSheet, r, 2),
        avoid_dishes: valueAt(warningsSheet, r, 3),
        reporter: valueAt(warningsSheet, r, 4),
        image: valueAt(warningsSheet, r, 5),
        feedback: valueAt(warningsSheet, r, 6),
        extra: extraValues.join('\n'),
        raw: rawRow(warningsSheet.rows[r]),
      })
    }
  }

  // 4. Likes entries & registration action log from 打卡点赞.
  const interactionSheet = byName.get('打卡点赞')
  const likesEntries = []
  const actions = []
  if (interactionSheet) {
    for (let r = 1; r < (interactionSheet.rows?.length ?? 0); r += 1) {
      const name = valueAt(interactionSheet, r, 7) || valueAt(interactionSheet, r, 4)
      const likes = parseCount(interactionSheet.rows[r]?.[9])
      if (name && likes !== null && likes > 0) {
        likesEntries.push({
          id: `like-${r + 1}`,
          name,
          normalized_name: matchKey(name),
          district: valueAt(interactionSheet, r, 8) || valueAt(interactionSheet, r, 5),
          likes,
          source_row: r + 1,
        })
      }
    }
    for (let r = 1; r < (interactionSheet.rows?.length ?? 0); r += 1) {
      const store = valueAt(interactionSheet, r, 0)
      const action = valueAt(interactionSheet, r, 1)
      if (!store || !action || action === '动作') continue
      actions.push({
        id: `action-${r + 1}`,
        store,
        action,
        district: valueAt(interactionSheet, r, 2),
        source_row: r + 1,
        matched_place_id: null,
        raw: rawRow(interactionSheet.rows[r]),
      })
    }
  }

  // 5. Match likes & actions to places (identical rules to build-db.mjs).
  const byNameAndDistrict = new Map()
  const byNormalizedName = new Map()
  for (const place of places) {
    const key = place.normalized_name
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
    if (!entry.normalized_name) continue
    const withDistrict = entry.district
      ? (byNameAndDistrict.get(`${entry.normalized_name}|${entry.district}`) ?? [])
      : []
    let matches
    if (withDistrict.length === 1) {
      matches = withDistrict
    } else if (withDistrict.length > 1) {
      matches = []
    } else if (!entry.district) {
      matches = byNormalizedName.get(entry.normalized_name) ?? []
    } else {
      matches = (byNormalizedName.get(entry.normalized_name) ?? []).filter((place) => !place.district)
    }
    if (matches.length === 1) {
      likesSheetByPlace.set(matches[0].id, (likesSheetByPlace.get(matches[0].id) ?? 0) + entry.likes)
    }
  }

  const actionCounts = new Map()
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
      const counts = actionCounts.get(matched.id) ?? { likes: 0, checkins: 0 }
      if (action.action.includes('点赞')) counts.likes += 1
      if (action.action.includes('打卡')) counts.checkins += 1
      actionCounts.set(matched.id, counts)
      action.matched_place_id = matched.id
    }
  }

  quality.duplicateWarningReports = warnings.length - new Set(warnings.map((warning) => warning.normalized_name)).size

  for (const place of places) {
    const likesSheet = likesSheetByPlace.get(place.id) ?? 0
    const counts = actionCounts.get(place.id) ?? { likes: 0, checkins: 0 }
    place.likes_sheet = likesSheet
    place.likes_log = counts.likes
    place.likes = likesSheet + counts.likes
    place.checkins = counts.checkins
  }

  // 6. v2 projection: canonical shops + BRAND_ALIASES merged stub shops + recommendations.
  const shopsByGroup = new Map()
  const aliasShops = new Map()
  for (const place of places) {
    const address = String(place.address ?? '').trim()
    const brandLevel = (place.category === 'drink' || place.category === 'snack') && !address
    const alias = brandLevel ? BRAND_ALIASES.get(place.normalized_name) : null
    const canonicalNormalized = alias?.normalized ?? place.normalized_name
    const groupKey = brandLevel
      ? `${place.category}|brand|${canonicalNormalized}`
      : `${place.category}|branch|${place.normalized_name}|${place.district ?? ''}|${address}`
    if (alias) {
      const aliasKey = `${place.category}|brand|${place.normalized_name}`
      let aliasShop = aliasShops.get(aliasKey)
      if (!aliasShop) {
        aliasShop = {
          aliasKey,
          canonicalGroupKey: groupKey,
          name: place.name,
          normalized_name: place.normalized_name,
          category: place.category,
          sort_order: place.sort_order,
          rows: [],
        }
        aliasShops.set(aliasKey, aliasShop)
      }
      aliasShop.sort_order = Math.min(aliasShop.sort_order, place.sort_order)
      aliasShop.rows.push(place)
    }
    let group = shopsByGroup.get(groupKey)
    if (!group) {
      group = {
        groupKey,
        brandLevel,
        rows: [],
        canonicalName: alias?.name ?? place.name,
        canonicalNormalized,
      }
      shopsByGroup.set(groupKey, group)
    }
    group.rows.push(place)
  }

  for (const group of shopsByGroup.values()) {
    if (!group.brandLevel) continue
    const canonicalSource = group.rows.find((row) => row.normalized_name === group.canonicalNormalized)
    if (canonicalSource) group.canonicalName = canonicalSource.name
  }

  const shops = []
  const recommendations = []
  const shopByGroupKey = new Map()

  for (const group of [...shopsByGroup.values()].sort((a, b) => a.rows[0].sort_order - b.rows[0].sort_order)) {
    const first = group.rows[0]
    const shopId = await stableIdWeb('sheet-shop', group.groupKey)
    const name = group.brandLevel ? group.canonicalName : first.name
    const normalizedName = group.brandLevel ? group.canonicalNormalized : first.normalized_name
    const address = group.brandLevel ? null : nullableText(first.address)
    const shop = {
      id: shopId,
      name,
      normalized_name: normalizedName,
      district: group.brandLevel ? null : (first.district || null),
      address,
      category: first.category,
      scope: group.brandLevel ? 'brand' : 'branch',
      brand: group.brandLevel ? name : null,
      search_text: searchKey([name, ...group.rows.map((row) => row.search_text ?? '')].join(' | ')),
      sort_order: Math.min(...group.rows.map((row) => row.sort_order)),
      status: 'active',
      merged_into: null,
      origin: 'sheet',
      created_by_user_id: null,
      created_at: importedAt,
      updated_at: importedAt,
    }
    shops.push(shop)
    shopByGroupKey.set(group.groupKey, shop)
  }

  // Emit merged alias stub shops AFTER canonical shops so FK `merged_into -> shops(id)`
  // is always satisfied when iterating `shops` sequentially.
  for (const alias of [...aliasShops.values()].sort((a, b) => a.sort_order - b.sort_order)) {
    const aliasId = await stableIdWeb('sheet-shop', alias.aliasKey)
    const canonicalId = shopByGroupKey.get(alias.canonicalGroupKey)?.id
      ?? await stableIdWeb('sheet-shop', alias.canonicalGroupKey)
    const searchText = searchKey([
      alias.name,
      ...alias.rows.map((row) => row.search_text ?? ''),
    ].join(' | '))
    shops.push({
      id: aliasId,
      name: alias.name,
      normalized_name: alias.normalized_name,
      district: null,
      address: null,
      category: alias.category,
      scope: 'brand',
      brand: alias.name,
      search_text: searchText,
      sort_order: alias.sort_order,
      status: 'merged',
      merged_into: canonicalId,
      origin: 'sheet',
      created_by_user_id: null,
      created_at: importedAt,
      updated_at: importedAt,
    })
  }

  for (const group of shopsByGroup.values()) {
    const shop = shopByGroupKey.get(group.groupKey)
    for (const place of group.rows) {
      recommendations.push({
        id: place.id,
        shop_id: shop.id,
        origin: 'sheet',
        user_id: null,
        recommender_name: nullableText(place.recommender),
        source_tab: place.source_tab,
        source_row: place.source_row,
        item: place.item ?? null,
        address: nullableText(place.address),
        dishes: place.dishes ?? null,
        price: place.price ?? null,
        notes: place.notes ?? '[]',
        good_notes: place.good_notes ?? '[]',
        bad_notes: place.bad_notes ?? '[]',
        extra_notes: place.extra_notes ?? '[]',
        source_feedback_count: place.feedback_count ?? 0,
        source_praise: place.praise ?? 0,
        source_criticism: place.criticism ?? 0,
        source_likes_sheet: place.likes_sheet ?? 0,
        source_likes_log: place.likes_log ?? 0,
        source_checkins: place.checkins ?? 0,
        sort_order: place.sort_order ?? 0,
        raw: place.raw ?? 'null',
        status: 'published',
        created_at: importedAt,
        updated_at: importedAt,
        published_at: importedAt,
      })
    }
  }

  // 7. v2 projection: blacklist-only shops + reports.
  const specificWarningGroups = new Map()
  for (const warning of warnings) {
    if (reportTargetKind(warning) !== 'shop') continue
    const groupKey = `${warning.normalized_name}|${String(warning.address ?? '').trim()}`
    let group = specificWarningGroups.get(groupKey)
    if (!group) {
      group = { groupKey, rows: [] }
      specificWarningGroups.set(groupKey, group)
    }
    group.rows.push(warning)
  }

  const warningShopByGroup = new Map()
  for (const group of [...specificWarningGroups.values()].sort((a, b) => a.rows[0].source_row - b.rows[0].source_row)) {
    const first = group.rows[0]
    const shopId = await stableIdWeb('sheet-warning-shop', group.groupKey)
    const name = first.name
    const address = nullableText(first.address)
    const searchText = searchKey([
      name,
      ...group.rows.flatMap((warning) => [
        warning.address, warning.avoid_dishes, warning.feedback, warning.reporter, warning.extra,
      ]),
    ].filter(Boolean).join(' | '))
    const shop = {
      id: shopId,
      name,
      normalized_name: first.normalized_name,
      district: null,
      address,
      category: null,
      scope: 'branch',
      brand: null,
      search_text: searchText,
      sort_order: 100000 + first.source_row,
      status: 'active',
      merged_into: null,
      origin: 'sheet',
      created_by_user_id: null,
      created_at: importedAt,
      updated_at: importedAt,
    }
    shops.push(shop)
    warningShopByGroup.set(group.groupKey, shop)
  }

  const reports = warnings.map((warning) => {
    const kind = reportTargetKind(warning)
    let shopId = null
    let targetLabel = warning.name
    if (kind === 'shop') {
      const groupKey = `${warning.normalized_name}|${String(warning.address ?? '').trim()}`
      const shop = warningShopByGroup.get(groupKey)
      shopId = shop.id
      targetLabel = shop.name
    }
    return {
      id: warning.id,
      origin: 'sheet',
      target_kind: kind,
      shop_id: shopId,
      target_label: targetLabel,
      target_normalized: warning.normalized_name,
      name: warning.name,
      normalized_name: warning.normalized_name,
      address: nullableText(warning.address),
      avoid_dishes: nullableText(warning.avoid_dishes),
      reporter_user_id: null,
      reporter_name: nullableText(warning.reporter),
      image: nullableText(warning.image),
      feedback: nullableText(warning.feedback),
      extra: nullableText(warning.extra),
      source_tab: WARNING_SHEET,
      source_row: warning.source_row,
      raw: warning.raw ?? 'null',
      status: 'published',
      created_at: importedAt,
      updated_at: importedAt,
      published_at: importedAt,
    }
  })

  const aboutNotes = parseCuratorNotes(sheets)
  const summarySheet = byName.get('数据总结')
  const summaryNote = valueAt(summarySheet, 1, 0)

  const appMeta = [
    { key: 'title', value: source.title ?? '深圳焚诀' },
    { key: 'doc_id', value: source.docId ?? '' },
    { key: 'doc_url', value: `https://docs.qq.com/sheet/${source.docId ?? ''}` },
    { key: 'exported_at', value: source.exportedAt ?? '' },
    { key: 'imported_at', value: importedAt },
    { key: 'source_file', value: 'database/source/sheet-data.json' },
    { key: 'schema_version', value: '2' },
    ...(summaryNote ? [{ key: 'summary_note', value: summaryNote }] : []),
    { key: 'quality_json', value: JSON.stringify(quality) },
  ]

  const baseNormalized = {
    appMeta,
    categories,
    districts,
    sourceTabs,
    tips,
    actions,
    likesEntries,
    aboutNotes,
    shops,
    recommendations,
    reports,
  }
  const contentHash = await computeSourceContentHash(baseNormalized)
  appMeta.push({ key: 'source_content_hash', value: contentHash })

  return {
    ...baseNormalized,
    contentHash,
    quality,
    counts: {
      shops: shopsByGroup.size + specificWarningGroups.size,
      totalShops: shops.length,
      aliasStubShops: aliasShops.size,
      recommendations: recommendations.length,
      reports: reports.length,
      blackOnlyShops: specificWarningGroups.size,
      brandShops: [...shopsByGroup.values()].filter((group) => group.brandLevel).length,
      tips: tips.length,
      actions: actions.length,
      likesEntries: likesEntries.length,
      notes: aboutNotes.length,
    },
  }
}

export const normalizeSheetToV2 = normalizeSheetSnapshot
