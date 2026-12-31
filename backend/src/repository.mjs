/**
 * Read-only data access for the v2 schema (upstream 23-table schema with bug fixes).
 * SQL stays here so the HTTP layer only deals with requests, responses and status codes.
 */
import { DatabaseSync } from 'node:sqlite'

const BASE_CTE = `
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
    st.recommendation_count, st.report_count, st.site_like_count, st.site_dislike_count,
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

const COUNT_BASE_CTE = `
WITH base AS (
  SELECT s.id AS shop_id, s.search_text, s.category, s.district
  FROM shops s
  JOIN shop_stats st ON st.shop_id = s.id
  WHERE s.status = 'active' AND st.recommendation_count > 0
)
`

// Null-prototype map prevents prototype-chain keys (e.g. "toString", "constructor")
// from ever being interpolated into ORDER BY.
const SORT_SQL = Object.freeze(Object.assign(Object.create(null), {
  default: 'shop_sort_order ASC, shop_id ASC',
  likes: '(source_like_count + site_like_count) DESC, praise_count DESC, feedback_count DESC, shop_sort_order ASC, shop_id ASC',
  praise: '(praise_count + source_like_count + site_like_count) DESC, praise_count DESC, feedback_count DESC, shop_sort_order ASC, shop_id ASC',
  feedback: 'feedback_count DESC, (source_like_count + site_like_count) DESC, shop_sort_order ASC, shop_id ASC',
  criticism: '(criticism_count + site_dislike_count) DESC, (source_like_count + site_like_count) DESC, shop_sort_order ASC, shop_id ASC',
  name: 'shop_name COLLATE NOCASE ASC, shop_sort_order ASC, shop_id ASC',
}))

const WARNING_TOTALS_SQL = `
  SELECT
    COUNT(*) AS total_reports,
    COUNT(DISTINCT CASE
      WHEN target_kind = 'shop' THEN 'shop:' || shop_id
      ELSE target_kind || ':' || target_normalized
    END) AS total_groups
  FROM reports
  WHERE status = 'published'
`

const QUERY_CHUNK_SIZE = 50

function resolveSort(sort) {
  return typeof sort === 'string' && Object.hasOwn(SORT_SQL, sort)
    ? SORT_SQL[sort]
    : SORT_SQL.default
}

function chunkArray(items, size = QUERY_CHUNK_SIZE) {
  const chunks = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (character) => `\\${character}`)
}

function normalizeQuery(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().trim()
}

function splitQueryTerms(value, maxTerms = 8) {
  const normalized = normalizeQuery(value)
  if (!normalized) return []
  return normalized.split(/\s+/).filter(Boolean).slice(0, maxTerms)
}

function snippetOf(row) {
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

function toSummary(row, extras = null) {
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
    legacyLikes: row.legacy_like_count ?? 0,
    legacyDislikes: row.legacy_dislike_count ?? 0,
    praise: row.praise_count,
    criticism: row.criticism_count,
    checkins: row.checkin_count,
    feedbackCount: row.feedback_count,
    warned: row.report_count > 0,
    warningCount: row.report_count,
    recommendationCount: row.recommendation_count,
    snippet: snippetOf(row),
    source: { tab: row.source_tab, row: row.source_row },
    ...(extraObj || {}),
  }
}

function toRecommendation(row, { siteLikes = 0, siteDislikes = 0, myVote = 0 } = {}) {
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

function toRecommendationBrief(row, { siteLikes = 0, siteDislikes = 0 } = {}) {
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

function recommendationName(row, category) {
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

function matchRecommendations(recs, q, shop) {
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

const RECOMMENDATION_SELECT = `
  id, shop_id, origin, recommender_name, source_tab, source_row,
  item, address, dishes, price, notes, good_notes, bad_notes, extra_notes,
  source_feedback_count, source_praise, source_criticism,
  source_likes_sheet, source_likes_log, source_checkins, sort_order
`

function toWarningReport(row) {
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

function groupWarnings(rows) {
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

/**
 * @param {string} dbPath absolute path to the read-only SQLite database
 */
export function createRepository(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  db.exec('PRAGMA busy_timeout = 5000')
  const statementCache = new Map()
  const MAX_CACHED_STATEMENTS = 256
  const prepare = (sql) => {
    const cached = statementCache.get(sql)
    if (cached) return cached
    const statement = db.prepare(sql)
    if (statementCache.size >= MAX_CACHED_STATEMENTS) {
      statementCache.delete(statementCache.keys().next().value)
    }
    statementCache.set(sql, statement)
    return statement
  }
  const readCache = new Map()
  const MAX_READ_CACHE = 128
  let readCacheVersion = null
  const currentDataVersion = () => prepare('PRAGMA data_version').get().data_version
  const cachedRead = (key, compute) => {
    const version = currentDataVersion()
    if (readCacheVersion !== version) {
      readCache.clear()
      readCacheVersion = version
    }
    const cached = readCache.get(key)
    if (cached !== undefined) return cached
    const value = compute()
    if (readCache.size >= MAX_READ_CACHE) {
      readCache.delete(readCache.keys().next().value)
    }
    readCache.set(key, value)
    return value
  }

  const metaValue = (key) => prepare('SELECT value FROM app_meta WHERE key = ?').get(key)?.value
  const count = (sql, ...params) => prepare(sql).get(...params).n

  function ping() {
    return prepare('SELECT 1 AS ok').get()?.ok === 1
  }

  function categories() {
    return prepare(`
      SELECT c.key, c.label, c.description, c.sort_order, COUNT(st.shop_id) AS count
      FROM categories c
      LEFT JOIN shop_stats st
        ON st.category = c.key
       AND st.status = 'active'
       AND st.recommendation_count > 0
      GROUP BY c.key
      ORDER BY c.sort_order
    `).all().map((row) => ({ ...row }))
  }

  function districts() {
    return prepare(`
      SELECT d.name, d.kind, d.sort_order, COUNT(st.shop_id) AS count
      FROM districts d
      LEFT JOIN shop_stats st
        ON st.district = d.name
       AND st.status = 'active'
       AND st.recommendation_count > 0
      GROUP BY d.name
      ORDER BY d.sort_order
    `).all().map((row) => ({ ...row }))
  }

  function listableShopCount() {
    return count("SELECT COUNT(*) AS n FROM shop_stats WHERE status = 'active' AND recommendation_count > 0")
  }

  function totalShopCount() {
    return count("SELECT COUNT(*) AS n FROM shops WHERE status = 'active'")
  }

  function blackOnlyShopCount() {
    return count(`SELECT COUNT(*) AS n FROM shop_stats
      WHERE status = 'active' AND recommendation_count = 0 AND report_count > 0`)
  }

  function recommendationCount() {
    return count(`
      SELECT COUNT(*) AS n
      FROM recommendations r
      JOIN shops s ON s.id = r.shop_id
      WHERE s.status = 'active' AND r.status = 'published'
    `)
  }

  function contributorCount() {
    return count(`
      SELECT COUNT(DISTINCT r.recommender_name) AS n
      FROM recommendations r
      JOIN shops s ON s.id = r.shop_id
      WHERE s.status = 'active'
        AND r.status = 'published'
        AND r.recommender_name IS NOT NULL
        AND TRIM(r.recommender_name) <> ''
    `)
  }

  function listWarnings(q) {
    return cachedRead(`warnings:${normalizeQuery(q)}`, () => listWarningsInternal(q))
  }

  function viewerRecommendationVotes(viewerId, shopId) {
    const votes = new Map()
    if (!viewerId) return votes
    const rows = prepare(`
      SELECT rv.recommendation_id, rv.value
      FROM recommendation_votes rv
      JOIN recommendations r ON r.id = rv.recommendation_id
      WHERE rv.user_id = ? AND r.shop_id = ? AND r.status = 'published'
    `).all(viewerId, shopId)
    for (const row of rows) votes.set(row.recommendation_id, row.value)
    return votes
  }

  function recommendationsByShop(shopIds) {
    const result = new Map()
    const uniqueIds = [...new Set(shopIds.filter(Boolean))]
    if (uniqueIds.length === 0) return result
    for (const chunk of chunkArray(uniqueIds, QUERY_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',')
      const rows = prepare(`
        SELECT ${RECOMMENDATION_SELECT}
        FROM recommendations
        WHERE status = 'published' AND shop_id IN (${placeholders})
        ORDER BY sort_order ASC, id ASC
      `).all(...chunk)
      for (const row of rows) {
        const group = result.get(row.shop_id) ?? []
        group.push(row)
        result.set(row.shop_id, group)
      }
    }
    return result
  }

  function recommendationVoteCountMap(shopIds) {
    const result = new Map()
    const uniqueIds = [...new Set(shopIds.filter(Boolean))]
    if (uniqueIds.length === 0) return result
    for (const chunk of chunkArray(uniqueIds, QUERY_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',')
      const rows = prepare(`
        SELECT rv.recommendation_id,
               SUM(CASE WHEN rv.value = 1 THEN 1 ELSE 0 END) AS likes,
               SUM(CASE WHEN rv.value = -1 THEN 1 ELSE 0 END) AS dislikes
        FROM recommendation_votes rv
        JOIN recommendations r ON r.id = rv.recommendation_id
        WHERE r.status = 'published' AND r.shop_id IN (${placeholders})
        GROUP BY rv.recommendation_id
      `).all(...chunk)
      for (const row of rows) {
        result.set(row.recommendation_id, { likes: row.likes, dislikes: row.dislikes })
      }
    }
    return result
  }

  function listItems(params = {}, viewerId = null) {
    const cacheKey = `items:${viewerId ?? ''}:${JSON.stringify(params ?? {})}`
    return cachedRead(cacheKey, () => listItemsUncached(params, viewerId))
  }

  function listItemsUncached(params = {}) {
    const conditions = []
    const values = []
    const q = String(params.q ?? '').trim()

    if (q) {
      for (const term of splitQueryTerms(q, 8)) {
        conditions.push("search_text LIKE ? ESCAPE '\\'")
        values.push(`%${escapeLike(term)}%`)
      }
    }
    if (params.category && params.category !== 'all') {
      conditions.push('category = ?')
      values.push(params.category)
    }
    if (params.district) {
      conditions.push('district = ?')
      values.push(params.district)
    }
    if (params.recommender) {
      conditions.push(`EXISTS (
        SELECT 1 FROM recommendations r
        WHERE r.shop_id = base.shop_id AND r.status = 'published'
          AND r.recommender_name = ?
      )`)
      values.push(params.recommender)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const sort = resolveSort(params.sort)

    const total = prepare(`${COUNT_BASE_CTE} SELECT COUNT(*) AS n FROM base ${where}`).get(...values).n

    const pageSize = Math.min(60, Math.max(1, Number.parseInt(params.pageSize, 10) || 24))
    const totalPages = Math.ceil(total / pageSize)
    const requestedPage = Math.max(1, Number.parseInt(params.page, 10) || 1)
    const page = Math.min(requestedPage, Math.max(1, totalPages))
    const offset = (page - 1) * pageSize

    const rows = prepare(`
      ${BASE_CTE}
      SELECT * FROM base
      ${where}
      ORDER BY ${sort}
      LIMIT ? OFFSET ?
    `).all(...values, pageSize, offset)

    const shopIds = rows.map((row) => row.shop_id)
    const recsByShop = recommendationsByShop(shopIds)
    const recVotes = recommendationVoteCountMap(shopIds)
    return {
      items: rows.map((row) => {
        const recs = recsByShop.get(row.shop_id) ?? []
        const matches = q ? matchRecommendations(recs, q, row) : []
        return toSummary(row, {
          recommendations: recs.map((rec) => toRecommendationBrief(rec, {
            siteLikes: recVotes.get(rec.id)?.likes ?? 0,
            siteDislikes: recVotes.get(rec.id)?.dislikes ?? 0,
          })),
          matchedRecommendationIds: matches.map((rec) => rec.id),
        })
      }),
      total,
      page,
      pageSize,
      totalPages,
    }
  }

  function randomItem(params = {}) {
    const category = String(params.category ?? '').trim()
    const district = String(params.district ?? '').trim()
    const exclude = String(params.exclude ?? '').trim()
    const baseConditions = []
    const baseValues = []
    if (category && category !== 'all') {
      baseConditions.push('category = ?')
      baseValues.push(category)
    }
    if (district) {
      baseConditions.push('district = ?')
      baseValues.push(district)
    }
    const pick = (withExclude) => {
      const conditions = [...baseConditions]
      const values = [...baseValues]
      if (withExclude && exclude) {
        conditions.push('shop_id <> ?')
        values.push(exclude)
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
      const row = prepare(`${BASE_CTE} SELECT * FROM base ${where} ORDER BY RANDOM() LIMIT 1`).get(...values)
      if (!row) return null
      return toSummary(row, { primaryRecommendationId: row.recommendation_id })
    }
    return { item: pick(true) ?? pick(false) }
  }

  function listShopOptions() {
    return cachedRead('shop-options', listShopOptionsUncached)
  }

  function listShopOptionsUncached() {
    return prepare(`
      SELECT s.id, s.name, s.category, s.district, s.scope
      FROM shops s
      JOIN shop_stats st ON st.shop_id = s.id
      WHERE s.status = 'active' AND st.recommendation_count > 0
      ORDER BY s.sort_order ASC, s.id ASC
    `).all().map((row) => ({ ...row }))
  }

  function getItem(id, viewerId = null) {
    const cacheKey = `item:${id}:${viewerId ?? ''}`
    return cachedRead(cacheKey, () => getItemUncached(id, viewerId))
  }

  function getItemUncached(id, viewerId = null) {
    const byRecommendation = prepare(`
      SELECT shop_id FROM recommendations WHERE id = ? AND status = 'published'
    `).get(id)
    let shopId = byRecommendation?.shop_id ?? id
    for (let depth = 0; depth < 8; depth += 1) {
      const merged = prepare(`
        SELECT merged_into FROM shops WHERE id = ? AND status = 'merged'
      `).get(shopId)
      if (!merged?.merged_into) break
      shopId = merged.merged_into
    }

    const row = prepare(`${BASE_CTE} SELECT * FROM base WHERE shop_id = ?`).get(shopId)
    if (!row) return null

    const recVotes = recommendationVoteCountMap([shopId])
    const viewerVotes = viewerRecommendationVotes(viewerId, shopId)
    const recommendations = prepare(`
      SELECT ${RECOMMENDATION_SELECT}
      FROM recommendations
      WHERE shop_id = ? AND status = 'published'
      ORDER BY sort_order ASC, id ASC
    `).all(shopId).map((rec) => toRecommendation(rec, {
      siteLikes: recVotes.get(rec.id)?.likes ?? 0,
      siteDislikes: recVotes.get(rec.id)?.dislikes ?? 0,
      myVote: viewerVotes.get(rec.id) ?? 0,
    }))

    const reportRows = prepare(`
      SELECT id, target_kind, shop_id, target_label, target_normalized,
             name, normalized_name, address, avoid_dishes, reporter_name,
             image, feedback, extra, source_row
      FROM reports
      WHERE shop_id = ? AND status = 'published'
      ORDER BY source_row ASC, id ASC
    `).all(shopId)

    const summary = toSummary(row)
    const primary = recommendations[0] ?? null
    const item = {
      ...summary,
      notes: primary?.notes ?? [],
      goodNotes: primary?.goodNotes ?? [],
      badNotes: primary?.badNotes ?? [],
      extraNotes: primary?.extraNotes ?? [],
      likesBreakdown: {
        sheet: recommendations.reduce((sum, rec) => sum + rec.likesBreakdown.sheet, 0),
        actionLog: recommendations.reduce((sum, rec) => sum + rec.likesBreakdown.actionLog, 0),
        site: row.site_like_count,
      },
    }

    const reviews = prepare(`
      SELECT r.id, r.content, r.created_at, r.updated_at, u.display_name AS user_name
      FROM shop_reviews r
      JOIN users u ON u.id = r.user_id
      WHERE r.shop_id = ? AND r.status = 'visible'
      ORDER BY r.updated_at DESC, r.id DESC
      LIMIT 100
    `).all(shopId).map((review) => ({
      id: review.id,
      content: review.content,
      userName: review.user_name,
      createdAt: review.created_at,
      updatedAt: review.updated_at,
    }))

    const myReviewRow = viewerId
      ? prepare(`
          SELECT id, content, status, created_at, updated_at
          FROM shop_reviews
          WHERE shop_id = ? AND user_id = ?
        `).get(shopId, viewerId)
      : null
    const myReview = myReviewRow
      ? {
          id: myReviewRow.id,
          content: myReviewRow.content,
          status: myReviewRow.status,
          createdAt: myReviewRow.created_at,
          updatedAt: myReviewRow.updated_at,
        }
      : null

    const sourceReviews = prepare(`
      SELECT sr.id, sr.content, sr.recommendation_id, sr.author_name, sr.created_at,
             u.display_name AS user_name, r.sort_order AS recommendation_sort
      FROM source_reviews sr
      JOIN users u ON u.id = sr.user_id
      JOIN recommendations r ON r.id = sr.recommendation_id
      WHERE sr.shop_id = ? AND r.status = 'published'
      ORDER BY r.sort_order ASC, sr.id ASC
    `).all(shopId).map((review) => ({
      id: review.id,
      content: review.content,
      recommendationId: review.recommendation_id,
      userName: review.user_name,
      authorName: review.author_name,
      createdAt: review.created_at,
    }))

    const relatedConditions = ['shop_id <> ?', 'category = ?']
    const relatedValues = [shopId, row.category]
    if (row.district) {
      relatedConditions.push('district = ?')
      relatedValues.push(row.district)
    }
    const related = prepare(`
      ${BASE_CTE}
      SELECT * FROM base
      WHERE ${relatedConditions.join(' AND ')}
      ORDER BY ${SORT_SQL.default}
      LIMIT 4
    `).all(...relatedValues).map((relRow) => toSummary(relRow))

    return {
      item,
      warnings: reportRows.map(toWarningReport),
      recommendations,
      related,
      reviews,
      myReview,
      sourceReviews,
    }
  }

  function suggest(q, limit = 6) {
    return cachedRead(`suggest:${normalizeQuery(q)}:${limit ?? 6}`, () => suggestUncached(q, limit))
  }

  function suggestUncached(q, limit = 6) {
    const query = normalizeQuery(q)
    const terms = splitQueryTerms(query, 8)
    if (terms.length === 0) return { suggestions: [] }
    const size = Math.min(10, Math.max(1, Number.parseInt(limit, 10) || 6))
    const like = `%${escapeLike(query)}%`
    const likeClauses = terms.map(() => "search_text LIKE ? ESCAPE '\\'").join(' AND ')
    const candidateLimit = Math.min(60, Math.max(size * 8, 24))
    const rows = prepare(`
      ${BASE_CTE}
      SELECT * FROM base
      WHERE ${likeClauses}
      ORDER BY
        CASE WHEN LOWER(shop_name) LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END,
        shop_sort_order ASC, shop_id ASC
      LIMIT ?
    `).all(...terms.map((term) => `%${escapeLike(term)}%`), like, candidateLimit)
    const recsByShop = recommendationsByShop(rows.map((row) => row.shop_id))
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

    return { suggestions }
  }

  function listWarningsInternal(q = '') {
    const rows = prepare(`
      SELECT id, target_kind, shop_id, target_label, target_normalized,
             name, normalized_name, address, avoid_dishes, reporter_name,
             image, feedback, extra, source_row
      FROM reports
      WHERE status = 'published'
      ORDER BY COALESCE(source_row, 999999) ASC, id ASC
    `).all()
    const terms = splitQueryTerms(q)
    const filtered = terms.length > 0
      ? rows.filter((row) => {
          const haystack = normalizeQuery([
            row.target_label, row.name, row.address, row.avoid_dishes,
            row.reporter_name, row.feedback, row.extra,
          ].filter(Boolean).join(' '))
          return terms.every((term) => haystack.includes(term))
        })
      : rows
    const groups = groupWarnings(filtered)
    return {
      groups,
      totalReports: filtered.length,
      totalGroups: groups.length,
    }
  }

  function listTips() {
    return cachedRead('tips', listTipsUncached)
  }

  function listTipsUncached() {
    const tips = prepare(`
      SELECT id, source_row, method, name, icon, example, description
      FROM tips
      ORDER BY source_row ASC
    `).all().map((row) => ({
      id: row.id,
      sourceRow: row.source_row,
      method: row.method || '',
      name: row.name,
      icon: row.icon || '',
      example: row.example || '',
      description: row.description || '',
    }))
    return { tips, total: tips.length }
  }

  function getMeta() {
    return cachedRead('meta', buildMeta)
  }

  function buildMeta() {
    const siteTitle = metaValue('title') || '深圳焚诀'
    const meta = {
      title: siteTitle,
      docId: metaValue('doc_id') || '',
      docUrl: metaValue('doc_url') || '',
      exportedAt: metaValue('exported_at') || '',
      importedAt: metaValue('imported_at') || '',
      summaryNote: metaValue('summary_note') || '',
    }
    const tabs = prepare(`
      SELECT id, name, kind, cells, rows FROM source_tabs ORDER BY rowid ASC
    `).all().map((row) => ({ ...row }))
    const recommenders = prepare(`
      SELECT r.recommender_name AS name, COUNT(*) AS count
      FROM recommendations r
      JOIN shops s ON s.id = r.shop_id
      WHERE s.status = 'active'
        AND r.status = 'published'
        AND r.recommender_name IS NOT NULL
        AND TRIM(r.recommender_name) <> ''
      GROUP BY r.recommender_name
      ORDER BY count DESC, name ASC
    `).all().map((row) => ({ ...row }))
    const warningTotals = prepare(WARNING_TOTALS_SQL).get()

    return {
      site: {
        name: '深圳焚诀',
        title: siteTitle,
        tagline: '深圳本地美食 · 群友共创',
        description: '深圳本地美食检索：推荐、避雷、省钱攻略与区域榜单。',
      },
      summaryNote: meta.summaryNote,
      totals: {
        items: listableShopCount(),
        shops: totalShopCount(),
        blackOnlyShops: blackOnlyShopCount(),
        recommendations: recommendationCount(),
        warnings: warningTotals?.total_reports ?? 0,
        warningGroups: warningTotals?.total_groups ?? 0,
        tips: count('SELECT COUNT(*) AS n FROM tips'),
        contributors: contributorCount(),
      },
      categories: categories(),
      districts: districts(),
      recommenders,
      source: {
        title: siteTitle,
        docId: meta.docId,
        url: meta.docUrl,
        exportedAt: meta.exportedAt,
        importedAt: meta.importedAt,
        tabs,
      },
    }
  }

  function getStats() {
    return cachedRead('stats', buildStats)
  }

  function buildStats() {
    const meta = Object.fromEntries(prepare('SELECT key, value FROM app_meta').all().map((row) => [row.key, row.value]))
    let quality
    try {
      const parsed = JSON.parse(meta.quality_json ?? '{}')
      quality = {
        missingAddress: parsed.missingAddress ?? 0,
        missingDishOrItem: parsed.missingDishOrItem ?? 0,
        missingRecommender: parsed.missingRecommender ?? 0,
        unnamedPlaces: parsed.unnamedPlaces ?? 0,
        duplicateWarningReports: parsed.duplicateWarningReports ?? 0,
      }
    } catch {
      quality = {
        missingAddress: 0,
        missingDishOrItem: 0,
        missingRecommender: 0,
        unnamedPlaces: 0,
        duplicateWarningReports: 0,
      }
    }

    const aboutRows = prepare('SELECT kind, position, payload FROM about_notes ORDER BY kind, position').all()
    const parseKind = (kind) => aboutRows
      .filter((row) => row.kind === kind)
      .map((row) => {
        try { return JSON.parse(row.payload) } catch { return null }
      })
      .filter(Boolean)

    const shopTotals = prepare(`
      SELECT
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN 1 ELSE 0 END) AS places,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS shops,
        SUM(CASE WHEN status = 'active' AND recommendation_count = 0 AND report_count > 0 THEN 1 ELSE 0 END) AS black_only,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN recommendation_count ELSE 0 END) AS recommendations,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN source_like_count + site_like_count ELSE 0 END) AS likes,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN source_like_count ELSE 0 END) AS source_likes,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN site_like_count ELSE 0 END) AS site_likes,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN site_dislike_count ELSE 0 END) AS site_dislikes,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN checkin_count ELSE 0 END) AS checkins,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN praise_count ELSE 0 END) AS praise,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN criticism_count ELSE 0 END) AS criticism
      FROM shop_stats
    `).get()
    const categoryRows = categories()
    const warningTotals = prepare(WARNING_TOTALS_SQL).get()
    const categoryMap = Object.fromEntries(categoryRows.map((row) => [row.key, row.count]))

    return {
      totals: {
        places: shopTotals.places ?? 0,
        shops: shopTotals.shops ?? 0,
        blackOnlyShops: shopTotals.black_only ?? 0,
        recommendations: shopTotals.recommendations ?? 0,
        food: categoryMap.food ?? 0,
        drink: categoryMap.drink ?? 0,
        snack: categoryMap.snack ?? 0,
        entertainment: categoryMap.entertainment ?? 0,
        contributors: contributorCount(),
        tips: count('SELECT COUNT(*) AS n FROM tips'),
        warnings: warningTotals?.total_reports ?? 0,
        warningGroups: warningTotals?.total_groups ?? 0,
        likes: shopTotals.likes ?? 0,
        sourceLikes: shopTotals.source_likes ?? 0,
        siteLikes: shopTotals.site_likes ?? 0,
        siteDislikes: shopTotals.site_dislike_count ?? shopTotals.site_dislikes ?? 0,
        checkins: shopTotals.checkins ?? 0,
        praise: shopTotals.praise ?? 0,
        criticism: shopTotals.criticism ?? 0,
        actions: count('SELECT COUNT(*) AS n FROM actions'),
      },
      categories: categoryRows,
      districts: districts(),
      topContributors: prepare(`
        SELECT r.recommender_name AS name, COUNT(*) AS count
        FROM recommendations r
        JOIN shops s ON s.id = r.shop_id
        WHERE s.status = 'active'
          AND r.status = 'published'
          AND r.recommender_name IS NOT NULL
          AND TRIM(r.recommender_name) <> ''
        GROUP BY r.recommender_name
        ORDER BY count DESC, name ASC
        LIMIT 10
      `).all().map((row) => ({ ...row })),
      topLiked: prepare(`
        ${BASE_CTE}
        SELECT * FROM base
        ORDER BY ${SORT_SQL.praise}
        LIMIT 8
      `).all().map((row) => toSummary(row)),
      recentActions: prepare(`
        SELECT id, store, action, district, source_row, matched_place_id
        FROM actions
        ORDER BY source_row DESC
        LIMIT 6
      `).all().map((row) => ({
        id: row.id,
        store: row.store,
        action: row.action,
        district: row.district || null,
        sourceRow: row.source_row,
        matchedPlaceId: row.matched_place_id || null,
      })),
      quality,
      about: {
        summaryNote: meta.summary_note || '',
        qualityIssues: parseKind('quality_issue'),
        nextSteps: parseKind('next_step'),
        contentProfile: parseKind('content_profile'),
      },
    }
  }

  return {
    close: () => {
      statementCache.clear()
      readCache.clear()
      db.close()
    },
    ping,
    listItems,
    randomItem,
    getItem,
    listShopOptions,
    getMeta,
    getStats,
    suggest,
    listWarnings,
    listTips,
  }
}
