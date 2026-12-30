/**
 * Page-level feedback semantics: 夯 (positive) includes the original sheet's
 * likes/praise and positive site votes; 拉 includes source criticism and
 * negative site votes; 打卡 is 夯 + 拉 + 网站去过打卡 (siteCheckins defaults to 0).
 * Site votes are stored per recommendation, and shop totals are the sum across
 * recommendations plus independent shop check-ins.
 */
function toCount(value) {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

export function feedbackTotals(item = {}) {
  const target = item ?? {}
  const positive = toCount(target.sourceLikes) + toCount(target.praise) + toCount(target.siteLikes)
  const negative = toCount(target.criticism) + toCount(target.siteDislikes)
  const siteCheckins = toCount(target.siteCheckins)
  return {
    positive,
    negative,
    checkins: positive + negative + siteCheckins,
  }
}

/**
 * Per-recommendation totals. Every 夯/拉 cast on the site can be tagged to one
 * recommendation, so these counts explain which dish the shop total came from.
 */
export function recommendationFeedback(recommendation = {}) {
  const target = recommendation ?? {}
  const positive = toCount(target.likes) + toCount(target.praise) + toCount(target.siteLikes)
  const negative = toCount(target.criticism) + toCount(target.siteDislikes)
  return {
    positive,
    negative,
    checkins: positive + negative,
  }
}
