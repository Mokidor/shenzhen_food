/**
 * Async read-only repository operating on any DbAdapter (Cloudflare D1 or Node SQLite).
 * Zero node:* imports — safe for Cloudflare Workers and Pages Functions.
 *
 * When backed by Node SQLite (`adapter.dataVersion` present), uses upstream's
 * PRAGMA data_version read cache with automatic invalidation on any DB write.
 * On Cloudflare D1 (`adapter.dataVersion === null`), executes directly without PRAGMA.
 */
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

const MAX_READ_CACHE = 128

/**
 * @param {ReturnType<import('./db-adapter.mjs').createD1Adapter>} adapter
 */
export function createAsyncRepository(adapter) {
  const readCache = new Map()
  let readCacheVersion = null

  async function cachedRead(key, compute) {
    if (typeof adapter.dataVersion !== 'function') {
      return compute()
    }
    const version = adapter.dataVersion()
    if (readCacheVersion !== version) {
      readCache.clear()
      readCacheVersion = version
    }
    const cached = readCache.get(key)
    if (cached !== undefined) return cached
    const value = await compute()
    // Re-check version before caching so a concurrent write mid-await never poisons cache.
    if (adapter.dataVersion() === version) {
      if (readCache.size >= MAX_READ_CACHE) {
        readCache.delete(readCache.keys().next().value)
      }
      readCache.set(key, value)
    }
    return value
  }

  async function ping() {
    const row = await adapter.first('SELECT 1 AS ok')
    return row?.ok === 1
  }

  async function recommendationsByShop(shopIds) {
    const result = new Map()
    const uniqueIds = [...new Set(shopIds.filter(Boolean))]
    if (uniqueIds.length === 0) return result

    const statements = chunkArray(uniqueIds, QUERY_CHUNK_SIZE).map((chunk) => ({
      sql: `
        SELECT ${RECOMMENDATION_SELECT}
        FROM recommendations
        WHERE status = 'published' AND shop_id IN (${chunk.map(() => '?').join(',')})
        ORDER BY sort_order ASC, id ASC
      `,
      params: chunk,
      mode: 'all',
    }))
    const batchResults = await adapter.batch(statements)
    for (const part of batchResults) {
      for (const row of part.results) {
        const group = result.get(row.shop_id) ?? []
        group.push(row)
        result.set(row.shop_id, group)
      }
    }
    return result
  }

  async function recommendationVoteCountMap(shopIds) {
    const result = new Map()
    const uniqueIds = [...new Set(shopIds.filter(Boolean))]
    if (uniqueIds.length === 0) return result

    const statements = []
    for (const chunk of chunkArray(uniqueIds, QUERY_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',')
      statements.push(
        {
          sql: `
            SELECT rv.recommendation_id,
                   SUM(CASE WHEN rv.value = 1 THEN 1 ELSE 0 END) AS likes,
                   SUM(CASE WHEN rv.value = -1 THEN 1 ELSE 0 END) AS dislikes
            FROM recommendation_votes rv
            JOIN recommendations r ON r.id = rv.recommendation_id
            WHERE r.status = 'published' AND r.shop_id IN (${placeholders})
            GROUP BY rv.recommendation_id
          `,
          params: chunk,
          mode: 'all',
        },
        {
          sql: `
            SELECT gv.recommendation_id,
                   SUM(CASE WHEN gv.value = 1 THEN 1 ELSE 0 END) AS likes,
                   SUM(CASE WHEN gv.value = -1 THEN 1 ELSE 0 END) AS dislikes
            FROM guest_recommendation_votes gv
            JOIN recommendations r ON r.id = gv.recommendation_id
            WHERE r.status = 'published' AND r.shop_id IN (${placeholders})
            GROUP BY gv.recommendation_id
          `,
          params: chunk,
          mode: 'all',
        },
      )
    }

    const batchResults = await adapter.batch(statements)
    for (const part of batchResults) {
      for (const row of part.results) {
        const entry = result.get(row.recommendation_id) ?? { likes: 0, dislikes: 0 }
        entry.likes += Number(row.likes ?? 0)
        entry.dislikes += Number(row.dislikes ?? 0)
        result.set(row.recommendation_id, entry)
      }
    }
    return result
  }

  async function viewerCheckinSet(viewerInput, shopIds) {
    const checked = new Set()
    const viewer = normalizeViewer(viewerInput)
    const uniqueIds = [...new Set(shopIds.filter(Boolean))]
    if (!viewer.actorKey || uniqueIds.length === 0) return checked

    const statements = chunkArray(uniqueIds, QUERY_CHUNK_SIZE).map((chunk) => ({
      sql: `SELECT shop_id FROM shop_checkins WHERE actor_key = ? AND shop_id IN (${chunk.map(() => '?').join(',')})`,
      params: [viewer.actorKey, ...chunk],
      mode: 'all',
    }))
    const batchResults = await adapter.batch(statements)
    for (const part of batchResults) {
      for (const row of part.results) checked.add(row.shop_id)
    }
    return checked
  }

  async function viewerRecommendationVotes(viewerInput, shopId) {
    const votes = new Map()
    const viewer = normalizeViewer(viewerInput)
    if (!viewer.actorKey) return votes

    const rows = viewer.userId
      ? await adapter.all(`
          SELECT rv.recommendation_id, rv.value
          FROM recommendation_votes rv
          JOIN recommendations r ON r.id = rv.recommendation_id
          WHERE rv.user_id = ? AND r.shop_id = ? AND r.status = 'published'
        `, [viewer.userId, shopId])
      : await adapter.all(`
          SELECT gv.recommendation_id, gv.value
          FROM guest_recommendation_votes gv
          JOIN recommendations r ON r.id = gv.recommendation_id
          WHERE gv.guest_hash = ? AND r.shop_id = ? AND r.status = 'published'
        `, [viewer.guestHash, shopId])

    for (const row of rows) votes.set(row.recommendation_id, row.value)
    return votes
  }

  async function listItems(params = {}, viewerInput = null) {
    const viewer = normalizeViewer(viewerInput)
    const cacheKey = `items:${viewer.actorKey ?? ''}:${JSON.stringify(params ?? {})}`
    return cachedRead(cacheKey, () => listItemsUncached(params, viewer))
  }

  async function listItemsUncached(params = {}, viewer = { userId: null, guestHash: null, actorKey: null }) {
    const { q, where, values, sort, pageSize, requestedPage } = buildListItemsQuery(params)
    const totalRow = await adapter.first(`${COUNT_BASE_CTE} SELECT COUNT(*) AS n FROM base ${where}`, values)
    const total = Number(totalRow?.n ?? 0)
    const totalPages = Math.ceil(total / pageSize)
    const page = Math.min(requestedPage, Math.max(1, totalPages))
    const offset = (page - 1) * pageSize

    const rows = await adapter.all(`
      ${BASE_CTE}
      SELECT * FROM base
      ${where}
      ORDER BY ${sort}
      LIMIT ? OFFSET ?
    `, [...values, pageSize, offset])

    const shopIds = rows.map((row) => row.shop_id)
    const [recsByShop, recVotes, checkedShops] = await Promise.all([
      recommendationsByShop(shopIds),
      recommendationVoteCountMap(shopIds),
      viewerCheckinSet(viewer, shopIds),
    ])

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
  }

  async function randomItem(params = {}) {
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

    async function pick(withExclude) {
      const conditions = [...baseConditions]
      const values = [...baseValues]
      if (withExclude && exclude) {
        conditions.push('shop_id <> ?')
        values.push(exclude)
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
      const row = await adapter.first(`${BASE_CTE} SELECT * FROM base ${where} ORDER BY RANDOM() LIMIT 1`, values)
      if (!row) return null
      return toSummary(row, { primaryRecommendationId: row.recommendation_id })
    }

    const item = (await pick(true)) ?? (await pick(false))
    return { item }
  }

  async function listShopOptions() {
    return cachedRead('shop-options', async () => {
      const rows = await adapter.all(SHOP_OPTIONS_SQL)
      return rows.map((row) => ({ ...row }))
    })
  }

  async function getItem(id, viewerInput = null) {
    const viewer = normalizeViewer(viewerInput)
    const cacheKey = `item:${id}:${viewer.actorKey ?? ''}`
    return cachedRead(cacheKey, () => getItemUncached(id, viewer))
  }

  async function getItemUncached(id, viewer = { userId: null, guestHash: null, actorKey: null }) {
    const byRecommendation = await adapter.first(
      "SELECT shop_id FROM recommendations WHERE id = ? AND status = 'published'",
      [id],
    )
    let shopId = byRecommendation?.shop_id ?? id
    for (let depth = 0; depth < 8; depth += 1) {
      const merged = await adapter.first(
        "SELECT merged_into FROM shops WHERE id = ? AND status = 'merged'",
        [shopId],
      )
      if (!merged?.merged_into) break
      shopId = merged.merged_into
    }

    const detailStatements = [
      { sql: `${BASE_CTE} SELECT * FROM base WHERE shop_id = ?`, params: [shopId], mode: 'all' },
      {
        sql: `
          SELECT ${RECOMMENDATION_SELECT}
          FROM recommendations
          WHERE shop_id = ? AND status = 'published'
          ORDER BY sort_order ASC, id ASC
        `,
        params: [shopId],
        mode: 'all',
      },
      {
        sql: `
          SELECT id, target_kind, shop_id, target_label, target_normalized,
                 name, normalized_name, address, avoid_dishes, reporter_name,
                 image, feedback, extra, source_row
          FROM reports
          WHERE shop_id = ? AND status = 'published'
          ORDER BY source_row ASC, id ASC
        `,
        params: [shopId],
        mode: 'all',
      },
      {
        sql: `
          SELECT r.id, r.content, r.created_at, r.updated_at, u.display_name AS user_name
          FROM shop_reviews r
          JOIN users u ON u.id = r.user_id
          WHERE r.shop_id = ? AND r.status = 'visible'
          ORDER BY r.updated_at DESC, r.id DESC
          LIMIT 100
        `,
        params: [shopId],
        mode: 'all',
      },
      {
        sql: `
          SELECT sr.id, sr.content, sr.recommendation_id, sr.author_name, sr.created_at,
                 u.display_name AS user_name, r.sort_order AS recommendation_sort
          FROM source_reviews sr
          JOIN users u ON u.id = sr.user_id
          JOIN recommendations r ON r.id = sr.recommendation_id
          WHERE sr.shop_id = ? AND r.status = 'published'
          ORDER BY r.sort_order ASC, sr.id ASC
        `,
        params: [shopId],
        mode: 'all',
      },
    ]

    if (viewer.userId) {
      detailStatements.push({
        sql: `
          SELECT id, content, status, created_at, updated_at
          FROM shop_reviews
          WHERE shop_id = ? AND user_id = ?
        `,
        params: [shopId, viewer.userId],
        mode: 'all',
      })
    }

    const detailResults = await adapter.batch(detailStatements)
    const row = detailResults[0].results[0]
    if (!row) return null

    const recRows = detailResults[1].results
    const reportRows = detailResults[2].results
    const reviewRows = detailResults[3].results
    const sourceReviewRows = detailResults[4].results
    const myReviewRow = viewer.userId ? (detailResults[5]?.results[0] ?? null) : null

    const relatedConditions = ['shop_id <> ?', 'category = ?']
    const relatedValues = [shopId, row.category]
    if (row.district) {
      relatedConditions.push('district = ?')
      relatedValues.push(row.district)
    }

    const [relatedRows, recVotes, viewerVotes] = await Promise.all([
      adapter.all(`
        ${BASE_CTE}
        SELECT * FROM base
        WHERE ${relatedConditions.join(' AND ')}
        ORDER BY ${SORT_SQL.default}
        LIMIT 4
      `, relatedValues),
      recommendationVoteCountMap([shopId]),
      viewerRecommendationVotes(viewer, shopId),
    ])

    const checkedShops = await viewerCheckinSet(viewer, [shopId, ...relatedRows.map((r) => r.shop_id)])

    const recommendations = recRows.map((rec) => toRecommendation(rec, {
      siteLikes: recVotes.get(rec.id)?.likes ?? 0,
      siteDislikes: recVotes.get(rec.id)?.dislikes ?? 0,
      myVote: viewerVotes.get(rec.id) ?? 0,
    }))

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

    const reviews = reviewRows.map((review) => ({
      id: review.id,
      content: review.content,
      userName: review.user_name,
      createdAt: review.created_at,
      updatedAt: review.updated_at,
    }))

    const myReview = myReviewRow
      ? {
          id: myReviewRow.id,
          content: myReviewRow.content,
          status: myReviewRow.status,
          createdAt: myReviewRow.created_at,
          updatedAt: myReviewRow.updated_at,
        }
      : null

    const sourceReviews = sourceReviewRows.map((review) => ({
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
  }

  async function suggest(q, limit = 6) {
    return cachedRead(`suggest:${normalizeQuery(q)}:${limit ?? 6}`, async () => {
      const built = buildSuggestQuery(q, limit)
      if (!built) return { suggestions: [] }
      const rows = await adapter.all(built.sql, built.params)
      const recsByShop = await recommendationsByShop(rows.map((row) => row.shop_id))
      return { suggestions: buildSuggestionsFromRows(rows, recsByShop, built.query, built.size) }
    })
  }

  async function listWarnings(q = '') {
    return cachedRead(`warnings:${normalizeQuery(q)}`, async () => {
      const rows = await adapter.all(WARNINGS_LIST_SQL)
      const filtered = filterWarningRows(rows, q)
      const groups = groupWarnings(filtered)
      return {
        groups,
        totalReports: filtered.length,
        totalGroups: groups.length,
      }
    })
  }

  async function listTips() {
    return cachedRead('tips', async () => {
      const rows = await adapter.all(TIPS_LIST_SQL)
      const tips = rows.map((row) => ({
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

  async function getMeta() {
    return cachedRead('meta', async () => {
      const [
        metaBatch,
        shopTotalsBatch,
        warningTotalsBatch,
        tipsBatch,
        contributorsBatch,
        categoriesBatch,
        districtsBatch,
        tabsBatch,
        recommendersBatch,
      ] = await adapter.batch([
        { sql: 'SELECT key, value FROM app_meta', mode: 'all' },
        { sql: SHOP_TOTALS_SQL, mode: 'all' },
        { sql: WARNING_TOTALS_SQL, mode: 'all' },
        { sql: 'SELECT COUNT(*) AS n FROM tips', mode: 'all' },
        { sql: CONTRIBUTOR_COUNT_SQL, mode: 'all' },
        { sql: CATEGORIES_SQL, mode: 'all' },
        { sql: DISTRICTS_SQL, mode: 'all' },
        { sql: 'SELECT id, name, kind, cells, rows FROM source_tabs ORDER BY rowid ASC', mode: 'all' },
        { sql: RECOMMENDERS_SQL, mode: 'all' },
      ])

      const metaMap = Object.fromEntries(metaBatch.results.map((row) => [row.key, row.value]))
      return buildMetaResponse({
        metaMap,
        shopTotals: shopTotalsBatch.results[0],
        warningTotals: warningTotalsBatch.results[0],
        tipsCount: Number(tipsBatch.results[0]?.n ?? 0),
        contributorTotal: Number(contributorsBatch.results[0]?.n ?? 0),
        categoryRows: categoriesBatch.results,
        districtRows: districtsBatch.results,
        tabs: tabsBatch.results,
        recommenders: recommendersBatch.results,
      })
    })
  }

  async function getStats() {
    return cachedRead('stats', async () => {
      const [
        metaBatch,
        aboutBatch,
        shopTotalsBatch,
        warningTotalsBatch,
        contributorsBatch,
        tipsBatch,
        actionsCountBatch,
        categoriesBatch,
        districtsBatch,
        topContributorsBatch,
        topLikedBatch,
        recentActionsBatch,
      ] = await adapter.batch([
        { sql: 'SELECT key, value FROM app_meta', mode: 'all' },
        { sql: 'SELECT kind, position, payload FROM about_notes ORDER BY kind, position', mode: 'all' },
        { sql: SHOP_TOTALS_SQL, mode: 'all' },
        { sql: WARNING_TOTALS_SQL, mode: 'all' },
        { sql: CONTRIBUTOR_COUNT_SQL, mode: 'all' },
        { sql: 'SELECT COUNT(*) AS n FROM tips', mode: 'all' },
        { sql: 'SELECT COUNT(*) AS n FROM actions', mode: 'all' },
        { sql: CATEGORIES_SQL, mode: 'all' },
        { sql: DISTRICTS_SQL, mode: 'all' },
        { sql: TOP_CONTRIBUTORS_SQL, mode: 'all' },
        { sql: TOP_LIKED_SQL, mode: 'all' },
        { sql: RECENT_ACTIONS_SQL, mode: 'all' },
      ])

      const metaMap = Object.fromEntries(metaBatch.results.map((row) => [row.key, row.value]))
      return buildStatsResponse({
        metaMap,
        aboutRows: aboutBatch.results,
        shopTotals: shopTotalsBatch.results[0],
        warningTotals: warningTotalsBatch.results[0],
        contributorTotal: Number(contributorsBatch.results[0]?.n ?? 0),
        tipsCount: Number(tipsBatch.results[0]?.n ?? 0),
        actionsCount: Number(actionsCountBatch.results[0]?.n ?? 0),
        categoryRows: categoriesBatch.results,
        districtRows: districtsBatch.results,
        topContributors: topContributorsBatch.results,
        topLikedRows: topLikedBatch.results,
        recentActionRows: recentActionsBatch.results,
      })
    })
  }

  return {
    close: () => adapter.close(),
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
