import { h } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { categoryMeta, firstGlyph, formatNumber, headlineExtra } from '../lib/format.js'
import { feedbackTotals, recommendationFeedback } from '../lib/feedback.js'
import { highlightParts } from '../lib/highlight.js'

function placeCover(item) {
  const meta = categoryMeta(item.category)
  return h('div', { class: 'place-cover', 'aria-hidden': 'true', dataset: { category: item.category } },
    h('span', { class: 'cover-glyph' }, firstGlyph(item.name)),
    h('span', { class: 'cover-icon' }, icon(meta.icon, 60)),
    h('span', { class: 'cover-badge cover-badge--category' }, meta.short),
    item.district
      ? h('span', { class: 'cover-badge cover-badge--district' }, icon('mapPin', 12), item.district)
      : null,
  )
}

function placeStats(item, { scoped = false } = {}) {
  const parts = []
  const feedback = feedbackTotals(item)
  if (feedback.positive > 0) {
    parts.push(h('span', { class: 'place-stat place-stat--good', title: '夯（推荐）' }, `夯 ${formatNumber(feedback.positive)}`))
  }
  if (feedback.negative > 0) {
    parts.push(h('span', { class: 'place-stat place-stat--bad', title: '拉（不推荐）' }, `拉 ${formatNumber(feedback.negative)}`))
  }
  if (feedback.checkins > 0) {
    parts.push(h('span', { class: 'place-stat', title: '打卡（夯 + 拉 + 网站去过打卡）' }, `打卡 ${formatNumber(feedback.checkins)}`))
  }
  return parts.length
    ? h('span', { class: 'place-stats', title: scoped ? '整店合计：所有推荐与网站评价相加' : null },
        scoped ? h('span', { class: 'place-stats-scope' }, '整店') : null,
        ...parts,
      )
    : null
}

function highlightedText(text, query) {
  const label = String(text ?? '')
  const parts = highlightParts(label, query)
  if (parts.length === 0) return []
  return parts.map((part) => (part.match ? h('b', {}, part.text) : document.createTextNode(part.text)))
}

function recommendationList(item, query) {
  const recommendations = item.recommendations ?? []
  if (recommendations.length < 2) return null
  const matchedIds = new Set(item.matchedRecommendationIds ?? [])
  return h('ul', { class: 'place-recs', 'aria-label': `${recommendations.length} 条推荐` },
    ...recommendations.map((recommendation) => {
      const name = headlineExtra({
        category: item.category,
        item: recommendation.item,
        dishes: recommendation.dishes,
      }) || '未写品名'
      const feedback = recommendationFeedback(recommendation)
      const matched = matchedIds.has(recommendation.id)
      return h('li', { class: `place-rec${matched ? ' is-match' : ''}` },
        h('span', { class: 'place-rec-main' },
          h('span', { class: 'place-rec-name' }, ...highlightedText(name, query)),
          matched ? h('span', { class: 'place-rec-match' }, '匹配') : null,
          recommendation.recommender
            ? h('span', { class: 'place-rec-by' }, recommendation.recommender)
            : null,
        ),
        h('span', { class: 'place-rec-stats' },
          feedback.positive > 0
            ? h('span', { class: 'place-rec-stat place-rec-stat--good', title: '这条推荐的夯（原表点赞 + 原表夯 + 网站夯）' }, `夯 ${formatNumber(feedback.positive)}`)
            : null,
          feedback.negative > 0
            ? h('span', { class: 'place-rec-stat place-rec-stat--bad', title: '这条推荐的拉（原表拉 + 网站拉）' }, `拉 ${formatNumber(feedback.negative)}`)
            : null,
        ),
      )
    }),
  )
}

/**
 * One place card. Grid and list views share the same DOM; the container class
 * decides the layout so the view toggle can switch without rebuilding data.
 *
 * A shop with several recommendations lists all of them (and highlights the
 * ones a search matched) instead of silently showing only the first row.
 */
export function placeCard(item, { query = '' } = {}) {
  const meta = categoryMeta(item.category)
  const isDrinkOrSnack = item.category === 'drink' || item.category === 'snack'
  const extra = isDrinkOrSnack ? item.item : item.dishes
  const extraLabel = meta.itemLabel
  const recommendations = item.recommendations ?? []
  const multi = recommendations.length > 1
  const matchedRecommendationId = query && multi ? item.matchedRecommendationIds?.[0] ?? null : null
  const href = matchedRecommendationId
    ? `/place/${encodeURIComponent(item.id)}?rec=${encodeURIComponent(matchedRecommendationId)}`
    : `/place/${encodeURIComponent(item.id)}`

  const body = h('div', { class: 'place-body' },
    h('div', { class: 'place-head' },
      h('span', { class: 'place-name' }, item.name),
      item.warned ? h('span', { class: 'badge badge--danger' }, '避雷') : null,
    ),
    multi ? recommendationList(item, query) : (
      extra ? h('div', { class: 'place-extra' },
        h('span', { class: 'place-extra-label' }, extraLabel),
        h('span', { class: 'place-extra-text' }, extra),
      ) : null
    ),
    !multi && isDrinkOrSnack && item.price
      ? h('div', { class: 'place-price' }, h('span', { class: 'place-price-label' }, '原价'), h('strong', {}, item.price))
      : null,
    item.address
      ? h('div', { class: 'place-address' }, icon('mapPin', 14), h('span', { title: item.address }, item.address))
      : null,
    !multi && item.snippet ? h('p', { class: 'place-snippet' }, item.snippet) : null,
    h('div', { class: 'place-footer' },
      multi
        ? h('span', { class: 'place-recommender' }, `${formatNumber(item.recommendationCount ?? recommendations.length)} 条推荐`)
        : item.recommender
          ? h('span', { class: 'place-recommender' }, `${item.recommender} 推荐`)
          : h('span', { class: 'place-recommender place-recommender--muted' }, '群友推荐'),
      placeStats(item, { scoped: multi }),
    ),
  )

  return h('a', {
    class: 'place-card',
    href,
    dataset: { category: item.category },
  }, placeCover(item), body)
}
