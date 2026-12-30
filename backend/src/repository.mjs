/**
 * Read-only data access for the v2 schema (upstream d038e1e+ with guest votes & check-ins).
 *
 * Exports:
 * - `createRepository(dbPath)`: synchronous Node SQLite repository (kept for full
 *   compatibility with existing scripts/tests, sharing `repository-sql.mjs`).
 * - `createAsyncRepository(adapter)`: re-exported from `./repository-core.mjs`
 *   for Cloudflare D1 and async Node SQLite usage.
 */
import { DatabaseSync } from 'node:sqlite'

import {
  BASE_CTE,
  CATEGORIES_SQL,
  CONTRIBUTOR_COUNT_SQL,
  COUNT_BASE_CTE,
  DISTRICTS_SQL,
  QUERY_CHUNK_SIZE,
  RECENT_ACTIONS_SQL,
  RECOMMENDATION_SELECT,
  RECOMMENDERS_SQL,
  SHOP_OPTIONS_SQL,
  SHOP_TOTALS_SQL,
  SORT_SQL,
  TIPS_LIST_SQL,
  TOP_CONTRIBUTORS_SQL,
  TOP_LIKED_SQL,
  WARNINGS_LIST_SQL,
  WARNING_TOTALS_SQL,
  buildListItemsQuery,
  buildMetaResponse,
  buildStatsResponse,
  buildSuggestQuery,
  buildSuggestionsFromRows,
  chunkArray,
  filterWarningRows,
  groupWarnings,
  matchRecommendations,
  normalizeQuery,
  normalizeViewer,
  toRecommendation,
  toRecommendationBrief,
  toSummary,
  toWarningReport,
} from './repository-sql.mjs'

export { createAsyncRepository } from './repository-core.mjs'

const MAX_CACHED_STATEMENTS = 256
const MAX_READ_CACHE = 128

/**
 * @param {string} dbPath absolute path to the read-only SQLite database
 */
export function createRepository(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  db.exec('PRAGMA busy_timeout = 5000')

  const statementCache = new Map()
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

  const count = (sql, ...params) => Number(prepare(sql).get(...params)?.n ?? 0)

  function ping() {
    return prepare('SELECT 1 AS ok').get()?.ok === 1
  }

  function recommendationsByShop(shopIds) {
    const result = new Map()
    const uniqueIds = [...new Set(shopIds.filter(Boolean))]
    if (uniqueIds.length === 0) return result
    for (const chunk of chunkArray(uniqueIds, QUERY_CHUNK_SIZE)) {
      const rows = prepare(`
        SELECT ${RECOMMENDATION_SELECT}
        FROM recommendations
        WHERE status = 'published' AND shop_id IN (${chunk.map(() => '?').join(',')})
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
      for (const table of ['recommendation_votes', 'guest_recommendation_votes']) {
        const rows = prepare(`
          SELECT v.recommendation_id,
                 SUM(CASE WHEN v.value = 1 THEN 1 ELSE 0 END) AS likes,
                 SUM(CASE WHEN v.value = -1 THEN 1 ELSE 0 END) AS dislikes
          FROM ${table} v
          JOIN recommendations r ON r.id = v.recommendation_id
          WHERE r.status = 'published' AND r.shop_id IN (${placeholders})
          GROUP BY v.recommendation_id
        `).all(...chunk)
        for (const row of rows) {
          const entry = result.get(row.recommendation_id) ?? { likes: 0, dislikes: 0 }
          entry.likes += Number(row.likes ?? 0)
          entry.dislikes += Number(row.dislikes ?? 0)
          result.set(row.recommendation_id, entry)
        }
      }
    }
    return result
  }

  function viewerCheckinSet(viewer, shopIds) {
    const checked = new Set()
    const uniqueIds = [...new Set(shopIds.filter(Boolean))]
    if (!viewer.actorKey || uniqueIds.length === 0) return checked
    for (const chunk of chunkArray(uniqueIds, QUERY_CHUNK_SIZE)) {
      const rows = prepare(`
        SELECT shop_id FROM shop_checkins
        WHERE actor_key = ? AND shop_id IN (${chunk.map(() => '?').join(',')})
      `).all(viewer.actorKey, ...chunk)
      for (const row of rows) checked.add(row.shop_id)
    }
    return checked
  }

  function viewerRecommendationVotes(viewer, shopId) {
    const votes = new Map()
    if (!viewer.actorKey) return votes
    const rows = viewer.userId
      ? prepare(`
          SELECT rv.recommendation_id, rv.value
          FROM recommendation_votes rv
          JOIN recommendations r ON r.id = rv.recommendation_id
          WHERE rv.user_id = ? AND r.shop_id = ? AND r.status = 'published'
        `).all(viewer.userId, shopId)
      : prepare(`
          SELECT gv.recommendation_id, gv.value
          FROM guest_recommendation_votes gv
          JOIN recommendations r ON r.id = gv.recommendation_id
          WHERE gv.guest_hash = ? AND r.shop_id = ? AND r.status = 'published'
        `).all(viewer.guestHash, shopId)
    for (const row of rows) votes.set(row.recommendation_id, row.value)
    return votes
  }

  function listItems(params = {}, viewerInput = null) {
    const viewer = normalizeViewer(viewerInput)
    const cacheKey = `items:${viewer.actorKey ?? ''}:${JSON.stringify(params ?? {})}`
    return cachedRead(cacheKey, () => {
      const { q, where, values, sort, pageSize, requestedPage } = buildListItemsQuery(params)
      const total = Number(prepare(`${COUNT_BASE_CTE} SELECT COUNT(*) AS n FROM base ${where}`).get(...values)?.n ?? 0)
      const totalPages = Math.ceil(total / pageSize)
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
      const checkedShops = viewerCheckinSet(viewer, shopIds)

      return {
        items: rows.map((row) => {
          const recs = recsByShop.get(row.shop_id) ?? []
          const matches = q ? matchRecommendations(recs, q, row) : []
          return toSummary(row, {
            checkedIn: checkedShops.has(row.shop_id),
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
    })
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
    return cachedRead('shop-options', () => prepare(SHOP_OPTIONS_SQL).all().map((row) => ({ ...row })))
  }

  function getItem(id, viewerInput = null) {
    const viewer = normalizeViewer(viewerInput)
    const cacheKey = `item:${id}:${viewer.actorKey ?? ''}`
    return cachedRead(cacheKey, () => {
      const byRecommendation = prepare(
        "SELECT shop_id FROM recommendations WHERE id = ? AND status = 'published'",
      ).get(id)
      let shopId = byRecommendation?.shop_id ?? id
      for (let depth = 0; depth < 8; depth += 1) {
        const merged = prepare(
          "SELECT merged_into FROM shops WHERE id = ? AND status = 'merged'",
        ).get(shopId)
        if (!merged?.merged_into) break
        shopId = merged.merged_into
      }

      const row = prepare(`${BASE_CTE} SELECT * FROM base WHERE shop_id = ?`).get(shopId)
      if (!row) return null

      const recVotes = recommendationVoteCountMap([shopId])
      const viewerVotes = viewerRecommendationVotes(viewer, shopId)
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

      const relatedConditions = ['shop_id <> ?', 'category = ?']
      const relatedValues = [shopId, row.category]
      if (row.district) {
        relatedConditions.push('district = ?')
        relatedValues.push(row.district)
      }
      const relatedRows = prepare(`
        ${BASE_CTE}
        SELECT * FROM base
        WHERE ${relatedConditions.join(' AND ')}
        ORDER BY ${SORT_SQL.default}
        LIMIT 4
      `).all(...relatedValues)

      const checkedShops = viewerCheckinSet(viewer, [shopId, ...relatedRows.map((r) => r.shop_id)])
      const summary = toSummary(row, { checkedIn: checkedShops.has(shopId) })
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
          site: row.site_like_count ?? 0,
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

      const myReviewRow = viewer.userId
        ? prepare(`
            SELECT id, content, status, created_at, updated_at
            FROM shop_reviews
            WHERE shop_id = ? AND user_id = ?
          `).get(shopId, viewer.userId)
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

      return {
        item,
        warnings: reportRows.map(toWarningReport),
        recommendations,
        related: relatedRows.map((relatedRow) => toSummary(relatedRow, {
          checkedIn: checkedShops.has(relatedRow.shop_id),
        })),
        reviews,
        myReview,
        sourceReviews,
      }
    })
  }

  function suggest(q, limit = 6) {
    return cachedRead(`suggest:${normalizeQuery(q)}:${limit ?? 6}`, () => {
      const built = buildSuggestQuery(q, limit)
      if (!built) return { suggestions: [] }
      const rows = prepare(built.sql).all(...built.params)
      const recsByShop = recommendationsByShop(rows.map((row) => row.shop_id))
      return { suggestions: buildSuggestionsFromRows(rows, recsByShop, built.query, built.size) }
    })
  }

  function listWarnings(q = '') {
    return cachedRead(`warnings:${normalizeQuery(q)}`, () => {
      const rows = prepare(WARNINGS_LIST_SQL).all()
      const filtered = filterWarningRows(rows, q)
      const groups = groupWarnings(filtered)
      return {
        groups,
        totalReports: filtered.length,
        totalGroups: groups.length,
      }
    })
  }

  function listTips() {
    return cachedRead('tips', () => {
      const tips = prepare(TIPS_LIST_SQL).all().map((row) => ({
        id: row.id,
        sourceRow: row.source_row,
        method: row.method || '',
        name: row.name,
        icon: row.icon || '',
        example: row.example || '',
        description: row.description || '',
      }))
      return { tips, total: tips.length }
    })
  }

  function getMeta() {
    return cachedRead('meta', () => {
      const metaMap = Object.fromEntries(prepare('SELECT key, value FROM app_meta').all().map((row) => [row.key, row.value]))
      return buildMetaResponse({
        metaMap,
        shopTotals: prepare(SHOP_TOTALS_SQL).get(),
        warningTotals: prepare(WARNING_TOTALS_SQL).get(),
        tipsCount: count('SELECT COUNT(*) AS n FROM tips'),
        contributorTotal: count(CONTRIBUTOR_COUNT_SQL),
        categoryRows: prepare(CATEGORIES_SQL).all(),
        districtRows: prepare(DISTRICTS_SQL).all(),
        tabs: prepare('SELECT id, name, kind, cells, rows FROM source_tabs ORDER BY rowid ASC').all(),
        recommenders: prepare(RECOMMENDERS_SQL).all(),
      })
    })
  }

  function getStats() {
    return cachedRead('stats', () => {
      const metaMap = Object.fromEntries(prepare('SELECT key, value FROM app_meta').all().map((row) => [row.key, row.value]))
      return buildStatsResponse({
        metaMap,
        aboutRows: prepare('SELECT kind, position, payload FROM about_notes ORDER BY kind, position').all(),
        shopTotals: prepare(SHOP_TOTALS_SQL).get(),
        warningTotals: prepare(WARNING_TOTALS_SQL).get(),
        contributorTotal: count(CONTRIBUTOR_COUNT_SQL),
        tipsCount: count('SELECT COUNT(*) AS n FROM tips'),
        actionsCount: count('SELECT COUNT(*) AS n FROM actions'),
        categoryRows: prepare(CATEGORIES_SQL).all(),
        districtRows: prepare(DISTRICTS_SQL).all(),
        topContributors: prepare(TOP_CONTRIBUTORS_SQL).all(),
        topLikedRows: prepare(TOP_LIKED_SQL).all(),
        recentActionRows: prepare(RECENT_ACTIONS_SQL).all(),
      })
    })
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
