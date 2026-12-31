/**
 * Shared SQL queries, parameter builders, and pure row mappers for both the
 * async (D1/Node) and legacy sync (Node) repositories on the v2 (d038e1e+) schema.
 *
 * Zero node:* imports — safe for Cloudflare Workers and Pages Functions.
 */

export const BASE_CTE = `
WITH primary_rec AS (
  SELECT r.*, ROW_NUMBER() OVER (
    PARTITION BY r.shop_id ORDER BY r.sort_order ASC, r.id ASC
  ) AS rn
  FROM recommendations r
  WHERE r.status = 'published'
),
base AS (
  SELECT
    s.id AS shop_id, s.name AS shop_name, s.category, c.label AS category_label, s.district,
    s.address AS shop_address, s.scope, s.sort_order AS shop_sort_order,
    s.search_text,
    st.recommendation_count, st.report_count,
    st.site_like_count, st.site_dislike_count, st.site_checkin_count,
    st.legacy_like_count, st.legacy_dislike_count,
    st.source_like_count, st.praise_count, st.criticism_count,
    st.feedback_count, st.checkin_count,
    p.id AS recommendation_id, p.recommender_name, p.source_tab, p.source_row,
    p.item, p.dishes, p.price, p.notes, p.good_notes, p.bad_notes, p.extra_notes
  FROM shops s
  JOIN shop_stats st ON st.shop_id = s.id
  JOIN primary_rec p ON p.shop_id = s.id AND p.rn = 1
  LEFT JOIN categories c ON c.key = s.category
  WHERE s.status = 'active' AND st.recommendation_count > 0
)
`

export const COUNT_BASE_CTE = `
WITH base AS (
  SELECT s.id AS shop_id, s.search_text, s.category, s.district
  FROM shops s
  JOIN shop_stats st ON st.shop_id = s.id
  WHERE s.status = 'active' AND st.recommendation_count > 0
)
`

export const RECOMMENDATION_SELECT = `
  id, shop_id, origin, recommender_name, source_tab, source_row,
  item, address, dishes, price, notes, good_notes, bad_notes, extra_notes,
  source_feedback_count, source_praise, source_criticism,
  source_likes_sheet, source_likes_log, source_checkins, sort_order
`

// Null-prototype map prevents prototype-chain keys (e.g. "toString", "constructor")
// from ever being interpolated into ORDER BY.
export const SORT_SQL = Object.freeze(Object.assign(Object.create(null), {
  default: 'shop_sort_order ASC, shop_id ASC',
  likes: '(source_like_count + site_like_count) DESC, praise_count DESC, feedback_count DESC, shop_sort_order ASC, shop_id ASC',
  praise: '(praise_count + source_like_count + site_like_count) DESC, praise_count DESC, feedback_count DESC, shop_sort_order ASC, shop_id ASC',
  feedback: 'feedback_count DESC, (source_like_count + site_like_count) DESC, shop_sort_order ASC, shop_id ASC',
  criticism: '(criticism_count + site_dislike_count) DESC, (source_like_count + site_like_count) DESC, shop_sort_order ASC, shop_id ASC',
  name: 'shop_name COLLATE NOCASE ASC, shop_sort_order ASC, shop_id ASC',
}))

export const CATEGORIES_SQL = `
  SELECT c.key, c.label, c.description, c.sort_order, COUNT(st.shop_id) AS count
  FROM categories c
  LEFT JOIN shop_stats st
    ON st.category = c.key
   AND st.status = 'active'
   AND st.recommendation_count > 0
  GROUP BY c.key, c.label, c.description, c.sort_order
  ORDER BY c.sort_order
`

export const DISTRICTS_SQL = `
  SELECT d.name, d.kind, d.sort_order, COUNT(st.shop_id) AS count
  FROM districts d
  LEFT JOIN shop_stats st
    ON st.district = d.name
   AND st.status = 'active'
   AND st.recommendation_count > 0
  GROUP BY d.name, d.kind, d.sort_order
  ORDER BY d.sort_order
`

export const SHOP_TOTALS_SQL = `
  SELECT
    SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN 1 ELSE 0 END) AS places,
    SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS shops,
    SUM(CASE WHEN status = 'active' AND recommendation_count = 0 AND report_count > 0 THEN 1 ELSE 0 END) AS black_only,
    SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN recommendation_count ELSE 0 END) AS recommendations,
    SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN source_like_count + site_like_count ELSE 0 END) AS likes,
    SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN source_like_count ELSE 0 END) AS source_likes,
    SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN site_like_count ELSE 0 END) AS site_likes,
    SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN site_dislike_count ELSE 0 END) AS site_dislikes,
    SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN site_checkin_count ELSE 0 END) AS site_checkins,
    SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN checkin_count ELSE 0 END) AS checkins,
    SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN praise_count ELSE 0 END) AS praise,
    SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN criticism_count ELSE 0 END) AS criticism
  FROM shop_stats
`

export const WARNING_TOTALS_SQL = `
  SELECT
    COUNT(*) AS total_reports,
    COUNT(DISTINCT CASE
      WHEN target_kind = 'shop' THEN 'shop:' || shop_id
      ELSE target_kind || ':' || target_normalized
    END) AS total_groups
  FROM reports
  WHERE status = 'published'
`

export const RECOMMENDERS_SQL = `
  SELECT r.recommender_name AS name, COUNT(*) AS count
  FROM recommendations r
  JOIN shops s ON s.id = r.shop_id
  WHERE s.status = 'active'
    AND r.status = 'published'
    AND r.recommender_name IS NOT NULL
    AND TRIM(r.recommender_name) <> ''
  GROUP BY r.recommender_name
  ORDER BY count DESC, name ASC
`

export const TOP_CONTRIBUTORS_SQL = `${RECOMMENDERS_SQL} LIMIT 10`

export const CONTRIBUTOR_COUNT_SQL = `
  SELECT COUNT(DISTINCT r.recommender_name) AS n
  FROM recommendations r
  JOIN shops s ON s.id = r.shop_id
  WHERE s.status = 'active'
    AND r.status = 'published'
    AND r.recommender_name IS NOT NULL
    AND TRIM(r.recommender_name) <> ''
`

export const SHOP_OPTIONS_SQL = `
  SELECT s.id, s.name, s.category, s.district, s.scope
  FROM shops s
  JOIN shop_stats st ON st.shop_id = s.id
  WHERE s.status = 'active' AND st.recommendation_count > 0
  ORDER BY s.sort_order ASC, s.id ASC
`

export const WARNINGS_LIST_SQL = `
  SELECT id, target_kind, shop_id, target_label, target_normalized,
         name, normalized_name, address, avoid_dishes, reporter_name,
         image, feedback, extra, source_row
  FROM reports
  WHERE status = 'published'
  ORDER BY COALESCE(source_row, 999999) ASC, id ASC
`

export const TIPS_LIST_SQL = `
  SELECT id, source_row, method, name, icon, example, description
  FROM tips
  ORDER BY source_row ASC
`

export const TOP_LIKED_SQL = `
  ${BASE_CTE}
  SELECT * FROM base
  ORDER BY ${SORT_SQL.praise}
  LIMIT 8
`

export const RECENT_ACTIONS_SQL = `
  SELECT id, store, action, district, source_row, matched_place_id
  FROM actions
  ORDER BY source_row DESC
  LIMIT 6
`

export const QUERY_CHUNK_SIZE = 50

export function resolveSort(sort) {
  return typeof sort === 'string' && Object.hasOwn(SORT_SQL, sort)
    ? SORT_SQL[sort]
    : SORT_SQL.default
}

export function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (character) => `\\${character}`)
}

export function normalizeQuery(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().trim()
}

export function splitQueryTerms(value, maxTerms = 8) {
  const normalized = normalizeQuery(value)
  if (!normalized) return []
  return normalized.split(/\s+/).filter(Boolean).slice(0, maxTerms)
}

export function chunkArray(items, size = QUERY_CHUNK_SIZE) {
  const chunks = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

/**
 * Normalize legacy viewerId (string|null) or viewer object ({ userId, guestHash }).
 */
export function normalizeViewer(viewer) {
  if (!viewer) return { userId: null, guestHash: null, actorKey: null }
  if (typeof viewer === 'string') {
    const userId = viewer.trim() || null
    return { userId, guestHash: null, actorKey: userId ? `user:${userId}` : null }
  }
  if (typeof viewer === 'object') {
    const userId = typeof viewer.userId === 'string' && viewer.userId.trim() ? viewer.userId.trim() : null
    if (userId) return { userId, guestHash: null, actorKey: `user:${userId}` }
    const guestHash = typeof viewer.guestHash === 'string' && viewer.guestHash.trim() ? viewer.guestHash.trim() : null
    if (guestHash) return { userId: null, guestHash, actorKey: `guest:${guestHash}` }
  }
  return { userId: null, guestHash: null, actorKey: null }
}

export function snippetOf(row) {
  const candidates = [
    ...parseJsonArray(row.notes),
    ...parseJsonArray(row.extra_notes),
    ...parseJsonArray(row.good_notes),
    ...parseJsonArray(row.bad_notes),
  ].filter((text) => typeof text === 'string' && text.trim())
  if (candidates.length === 0) return ''
  const flat = candidates[0].replace(/\s+/g, ' ').trim()
  return flat.length > 150 ? `${flat.slice(0, 150)}…` : flat
}

/**
 * Map a base CTE row into the public shop summary shape.
 * Accepts optional plain-object `extras` (never positional args that `.map(toSummary)` could pollute).
 */
export function toSummary(row, extras = null) {
  const extraObj = extras && typeof extras === 'object' && !Array.isArray(extras) ? extras : null
  return {
    id: row.shop_id,
    name: row.shop_name,
    category: row.category,
    district: row.district || null,
    scope: row.scope,
    item: row.item || null,
    address: row.shop_address || null,
    dishes: row.dishes || null,
    price: row.price || null,
    recommender: row.recommender_name || null,
    likes: (row.source_like_count ?? 0) + (row.site_like_count ?? 0),
    sourceLikes: row.source_like_count ?? 0,
    siteLikes: row.site_like_count ?? 0,
    siteDislikes: row.site_dislike_count ?? 0,
    siteCheckins: row.site_checkin_count ?? 0,
    legacyLikes: row.legacy_like_count ?? 0,
    legacyDislikes: row.legacy_dislike_count ?? 0,
    praise: row.praise_count ?? 0,
    criticism: row.criticism_count ?? 0,
    checkins: row.checkin_count ?? 0,
    feedbackCount: row.feedback_count ?? 0,
    warned: (row.report_count ?? 0) > 0,
    warningCount: row.report_count ?? 0,
    recommendationCount: row.recommendation_count ?? 0,
    snippet: snippetOf(row),
    source: { tab: row.source_tab, row: row.source_row },
    ...(extraObj || {}),
    checkedIn: Boolean(extraObj?.checkedIn),
  }
}

export function toRecommendation(row, { siteLikes = 0, siteDislikes = 0, myVote = 0 } = {}) {
  return {
    id: row.id,
    recommender: row.recommender_name || null,
    origin: row.origin,
    item: row.item || null,
    address: row.address || null,
    dishes: row.dishes || null,
    price: row.price || null,
    notes: parseJsonArray(row.notes),
    goodNotes: parseJsonArray(row.good_notes),
    badNotes: parseJsonArray(row.bad_notes),
    extraNotes: parseJsonArray(row.extra_notes),
    likes: (row.source_likes_sheet ?? 0) + (row.source_likes_log ?? 0),
    praise: row.source_praise ?? 0,
    criticism: row.source_criticism ?? 0,
    siteLikes,
    siteDislikes,
    myVote,
    checkins: row.source_checkins ?? 0,
    feedbackCount: row.source_feedback_count ?? 0,
    likesBreakdown: {
      sheet: row.source_likes_sheet ?? 0,
      actionLog: row.source_likes_log ?? 0,
    },
    source: { tab: row.source_tab, row: row.source_row },
  }
}

export function toRecommendationBrief(row, { siteLikes = 0, siteDislikes = 0 } = {}) {
  return {
    id: row.id,
    item: row.item || null,
    dishes: row.dishes || null,
    price: row.price || null,
    recommender: row.recommender_name || null,
    likes: (row.source_likes_sheet ?? 0) + (row.source_likes_log ?? 0),
    praise: row.source_praise ?? 0,
    criticism: row.source_criticism ?? 0,
    siteLikes,
    siteDislikes,
    checkins: row.source_checkins ?? 0,
    feedbackCount: row.source_feedback_count ?? 0,
  }
}

export function recommendationName(row, category) {
  if (category === 'drink' || category === 'snack') return row.item || row.dishes || ''
  return row.dishes || row.item || ''
}

function normalizedSearchText(...parts) {
  return parts
    .flat()
    .filter((part) => part !== null && part !== undefined && String(part).trim() !== '')
    .join(' | ')
    .normalize('NFKC')
    .toLowerCase()
}

function recommendationSearchText(row) {
  return normalizedSearchText(
    row.recommender_name,
    row.item,
    row.dishes,
    row.price,
    row.address,
    row.source_tab,
    parseJsonArray(row.notes),
    parseJsonArray(row.good_notes),
    parseJsonArray(row.bad_notes),
    parseJsonArray(row.extra_notes),
  )
}

export function matchRecommendations(recs, q, shop) {
  const terms = splitQueryTerms(q, 8)
  if (terms.length === 0) return []
  const shopText = normalizedSearchText(shop.shop_name, shop.category_label, shop.district, shop.shop_address)
  const specificTerms = terms.filter((term) => !shopText.includes(term))
  if (specificTerms.length === 0) return []
  const haystacks = recs.map((rec) => recommendationSearchText(rec))
  const allTerms = recs.filter((_, index) => specificTerms.every((term) => haystacks[index].includes(term)))
  if (allTerms.length > 0) return allTerms
  return recs.filter((_, index) => specificTerms.some((term) => haystacks[index].includes(term)))
}

export function toWarningReport(row) {
  return {
    id: row.id,
    name: row.name,
    address: row.address || null,
    avoidDishes: row.avoid_dishes || null,
    reporter: row.reporter_name || null,
    image: row.image || null,
    feedback: row.feedback || null,
    extra: row.extra || null,
    sourceRow: row.source_row,
    targetKind: row.target_kind,
    shopId: row.shop_id || null,
    targetLabel: row.target_label || null,
  }
}

export function groupWarnings(rows) {
  const groups = new Map()
  for (const row of rows) {
    const report = toWarningReport(row)
    const key = row.target_kind === 'shop'
      ? `shop:${row.shop_id}`
      : `${row.target_kind}:${row.target_normalized}`
    let group = groups.get(key)
    if (!group) {
      group = {
        id: row.target_kind === 'shop' ? row.shop_id : row.id,
        key,
        name: row.target_label || row.name,
        targetKind: row.target_kind,
        shopId: row.shop_id || null,
        reports: [],
      }
      groups.set(key, group)
    }
    group.reports.push(report)
  }
  return [...groups.values()].map((group) => {
    const reports = group.reports
    const unique = (values) => [...new Set(values.filter(Boolean))]
    return {
      ...group,
      reportCount: reports.length,
      addresses: unique(reports.map((report) => report.address)),
      avoidDishes: unique(reports.map((report) => report.avoidDishes)),
      reporters: unique(reports.map((report) => report.reporter)),
      sourceRows: reports.map((report) => report.sourceRow).filter((value) => value !== null),
    }
  })
}

export function filterWarningRows(rows, q = '') {
  const terms = splitQueryTerms(q)
  if (terms.length === 0) return rows
  return rows.filter((row) => {
    const haystack = normalizeQuery([
      row.target_label, row.name, row.address, row.avoid_dishes,
      row.reporter_name, row.feedback, row.extra,
    ].filter(Boolean).join(' '))
    return terms.every((term) => haystack.includes(term))
  })
}

export function buildListItemsQuery(params = {}) {
  const conditions = []
  const values = []
  const q = String(params.q ?? '').trim()
  const terms = splitQueryTerms(q, 8)

  for (const term of terms) {
    conditions.push("search_text LIKE ? ESCAPE '\\'")
    values.push(`%${escapeLike(term)}%`)
  }
  if (params.category && params.category !== 'all') {
    conditions.push('category = ?')
    values.push(String(params.category))
  }
  if (params.district) {
    conditions.push('district = ?')
    values.push(String(params.district))
  }
  if (params.recommender) {
    conditions.push(`EXISTS (
      SELECT 1 FROM recommendations r
      WHERE r.shop_id = base.shop_id AND r.status = 'published'
        AND r.recommender_name = ?
    )`)
    values.push(String(params.recommender))
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const sort = resolveSort(params.sort)
  const pageSize = Math.min(60, Math.max(1, Number.parseInt(params.pageSize, 10) || 24))
  const requestedPage = Math.max(1, Number.parseInt(params.page, 10) || 1)
  return { q, where, values, sort, pageSize, requestedPage }
}

export function buildSuggestQuery(q, limit = 6) {
  const query = normalizeQuery(q)
  const terms = splitQueryTerms(query, 8)
  if (terms.length === 0) return null
  const size = Math.min(10, Math.max(1, Number.parseInt(limit, 10) || 6))
  const like = `%${escapeLike(terms.join(' '))}%`
  const likeClauses = terms.map(() => "search_text LIKE ? ESCAPE '\\'").join(' AND ')
  const candidateLimit = Math.min(60, Math.max(size * 8, 24))
  return {
    query,
    size,
    sql: `
      ${BASE_CTE}
      SELECT * FROM base
      WHERE ${likeClauses}
      ORDER BY
        CASE WHEN LOWER(shop_name) LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END,
        shop_sort_order ASC, shop_id ASC
      LIMIT ?
    `,
    params: [...terms.map((term) => `%${escapeLike(term)}%`), like, candidateLimit],
  }
}

export function buildSuggestionsFromRows(rows, recsByShop, query, size) {
  const suggestions = []
  for (const row of rows) {
    if (suggestions.length >= size) break
    const recs = recsByShop.get(row.shop_id) ?? []
    const matches = matchRecommendations(recs, query, row)
    const chosen = matches.length > 0
      ? matches
      : [recs.find((rec) => rec.id === row.recommendation_id) ?? recs[0]].filter(Boolean)
    const seen = new Set()
    for (const rec of chosen) {
      if (suggestions.length >= size) break
      if (seen.has(rec.id)) continue
      seen.add(rec.id)
      const name = recommendationName(rec, row.category)
      const value = name ? `${row.shop_name} ${name}` : row.shop_name
      const label = name ? `${row.shop_name} · ${name}` : row.shop_name
      suggestions.push({
        id: row.shop_id,
        name: row.shop_name,
        item: name || null,
        label,
        value,
        category: row.category,
        district: row.district || null,
        recommendationId: rec.id,
      })
    }
  }
  return suggestions
}

export function buildQualityFromMeta(meta) {
  try {
    const parsed = JSON.parse(meta.quality_json ?? '{}')
    return {
      missingAddress: parsed.missingAddress ?? 0,
      missingDishOrItem: parsed.missingDishOrItem ?? 0,
      missingRecommender: parsed.missingRecommender ?? 0,
      unnamedPlaces: parsed.unnamedPlaces ?? 0,
      duplicateWarningReports: parsed.duplicateWarningReports ?? 0,
    }
  } catch {
    return {
      missingAddress: 0,
      missingDishOrItem: 0,
      missingRecommender: 0,
      unnamedPlaces: 0,
      duplicateWarningReports: 0,
    }
  }
}

export function buildMetaResponse({
  metaMap,
  shopTotals,
  warningTotals,
  tipsCount,
  contributorTotal,
  categoryRows,
  districtRows,
  tabs,
  recommenders,
}) {
  const siteTitle = metaMap.title || '深圳焚诀'
  const summaryNote = metaMap.summary_note || ''
  return {
    site: {
      name: '深圳焚诀',
      title: siteTitle,
      tagline: '深圳本地美食 · 群友共创',
      description: '深圳本地美食检索：推荐、避雷、省钱攻略与区域榜单。',
    },
    summaryNote,
    totals: {
      items: shopTotals?.places ?? 0,
      shops: shopTotals?.shops ?? 0,
      blackOnlyShops: shopTotals?.black_only ?? 0,
      recommendations: shopTotals?.recommendations ?? 0,
      warnings: warningTotals?.total_reports ?? 0,
      warningGroups: warningTotals?.total_groups ?? 0,
      tips: tipsCount ?? 0,
      contributors: contributorTotal ?? 0,
    },
    categories: categoryRows.map((row) => ({ ...row })),
    districts: districtRows.map((row) => ({ ...row })),
    recommenders: recommenders.map((row) => ({ ...row })),
    source: {
      title: siteTitle,
      docId: metaMap.doc_id || '',
      url: metaMap.doc_url || '',
      exportedAt: metaMap.exported_at || '',
      importedAt: metaMap.imported_at || '',
      lastSyncedAt: metaMap.last_sync_at || metaMap.imported_at || '',
      lastSyncStatus: metaMap.last_sync_status || '',
      tabs: tabs.map((row) => ({ ...row })),
    },
  }
}

export function buildStatsResponse({
  metaMap,
  aboutRows,
  shopTotals,
  warningTotals,
  contributorTotal,
  tipsCount,
  actionsCount,
  categoryRows,
  districtRows,
  topContributors,
  topLikedRows,
  recentActionRows,
}) {
  const parseKind = (kind) => aboutRows
    .filter((row) => row.kind === kind)
    .map((row) => {
      try { return JSON.parse(row.payload) } catch { return null }
    })
    .filter(Boolean)

  const categories = categoryRows.map((row) => ({ ...row }))
  const categoryMap = Object.fromEntries(categories.map((row) => [row.key, row.count]))

  return {
    totals: {
      places: shopTotals?.places ?? 0,
      shops: shopTotals?.shops ?? 0,
      blackOnlyShops: shopTotals?.black_only ?? 0,
      recommendations: shopTotals?.recommendations ?? 0,
      food: categoryMap.food ?? 0,
      drink: categoryMap.drink ?? 0,
      snack: categoryMap.snack ?? 0,
      entertainment: categoryMap.entertainment ?? 0,
      contributors: contributorTotal ?? 0,
      tips: tipsCount ?? 0,
      warnings: warningTotals?.total_reports ?? 0,
      warningGroups: warningTotals?.total_groups ?? 0,
      likes: shopTotals?.likes ?? 0,
      sourceLikes: shopTotals?.source_likes ?? 0,
      siteLikes: shopTotals?.site_likes ?? 0,
      siteDislikes: shopTotals?.site_dislikes ?? 0,
      siteCheckins: shopTotals?.site_checkins ?? 0,
      checkins: shopTotals?.checkins ?? 0,
      praise: shopTotals?.praise ?? 0,
      criticism: shopTotals?.criticism ?? 0,
      actions: actionsCount ?? 0,
    },
    categories,
    districts: districtRows.map((row) => ({ ...row })),
    topContributors: topContributors.map((row) => ({ ...row })),
    topLiked: topLikedRows.map((row) => toSummary(row)),
    recentActions: recentActionRows.map((row) => ({
      id: row.id,
      store: row.store,
      action: row.action,
      district: row.district || null,
      sourceRow: row.source_row,
      matchedPlaceId: row.matched_place_id || null,
    })),
    quality: buildQualityFromMeta(metaMap),
    about: {
      summaryNote: metaMap.summary_note || '',
      qualityIssues: parseKind('quality_issue'),
      nextSteps: parseKind('next_step'),
      contentProfile: parseKind('content_profile'),
    },
  }
}
