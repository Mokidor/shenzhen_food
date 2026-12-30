/**
 * Page-level feedback semantics: 夯 (positive) includes the original sheet's
 * likes/praise and positive site votes; 拉 includes source criticism and
 * negative site votes; 打卡 is the sum of both. Site votes are stored per
 * recommendation, and shop totals are the sum across recommendations.
 */
export function feedbackTotals(item = {}) {
  const positive = Number(item.sourceLikes ?? 0) + Number(item.praise ?? 0) + Number(item.siteLikes ?? 0)
  const negative = Number(item.criticism ?? 0) + Number(item.siteDislikes ?? 0)
  return {
    positive,
    negative,
    checkins: positive + negative,
  }
}

/**
 * Per-recommendation totals. Every 拉 cast on the site can be tagged to one
 * recommendation, so these counts explain which dish the shop total came from.
 */
export function recommendationFeedback(recommendation = {}) {
  const positive = Number(recommendation.likes ?? 0) + Number(recommendation.praise ?? 0)
    + Number(recommendation.siteLikes ?? 0)
  const negative = Number(recommendation.criticism ?? 0) + Number(recommendation.siteDislikes ?? 0)
  return {
    positive,
    negative,
    checkins: positive + negative,
  }
}
