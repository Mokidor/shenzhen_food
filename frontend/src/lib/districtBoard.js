const EXTENDED_NAMES = new Set(['深圳市外', '深汕合作区'])

function safeCount(value) {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

function isUrbanDistrict(district) {
  if (typeof district?.kind === 'string' && district.kind) {
    return district.kind === 'district'
  }
  return !EXTENDED_NAMES.has(district?.name)
}

function densityLevel(count, maxCount) {
  if (count <= 0 || maxCount <= 0) return 'empty'
  const ratio = count / maxCount
  if (ratio >= 0.65) return 'high'
  if (ratio >= 0.3) return 'mid'
  return 'low'
}

function extendedNote(district, count) {
  if (count === 0) return '暂无收录'
  if (district?.kind === 'outside' || district?.name === '深圳市外') return '市外延伸'
  if (district?.kind === 'empty' || district?.name === '深汕合作区') return '合作区'
  return '周边延伸'
}

/**
 * Derive live district distribution metrics from /api/meta districts without
 * hard-coding counts or area names.
 */
export function summarizeDistrictBoard(districts = []) {
  const list = Array.isArray(districts) ? districts : []
  const urbanRaw = []
  const extendedRaw = []

  for (const district of list) {
    if (!district || !district.name) continue
    const entry = {
      name: String(district.name),
      kind: district.kind ?? (EXTENDED_NAMES.has(district.name) ? 'outside' : 'district'),
      sortOrder: Number.isFinite(Number(district.sort_order)) ? Number(district.sort_order) : 0,
      count: safeCount(district.count),
    }
    if (isUrbanDistrict(entry)) urbanRaw.push(entry)
    else extendedRaw.push(entry)
  }

  const totalUrbanPlaces = urbanRaw.reduce((sum, item) => sum + item.count, 0)
  const totalExtendedPlaces = extendedRaw.reduce((sum, item) => sum + item.count, 0)
  const totalMappedPlaces = totalUrbanPlaces + totalExtendedPlaces
  const maxUrbanCount = urbanRaw.reduce((max, item) => Math.max(max, item.count), 0)
  const maxAllCount = Math.max(
    maxUrbanCount,
    extendedRaw.reduce((max, item) => Math.max(max, item.count), 0),
  )

  const urban = urbanRaw.map((item) => {
    const share = totalUrbanPlaces > 0 ? Math.round((item.count / totalUrbanPlaces) * 100) : 0
    const ratio = maxUrbanCount > 0 && item.count > 0
      ? Math.max(8, Math.round((item.count / maxUrbanCount) * 100))
      : 0
    return {
      ...item,
      share,
      ratio,
      density: densityLevel(item.count, maxUrbanCount),
      isTop: maxUrbanCount > 0 && item.count === maxUrbanCount,
    }
  })

  const extended = extendedRaw.map((item) => {
    const share = totalMappedPlaces > 0 ? Math.round((item.count / totalMappedPlaces) * 100) : 0
    const ratio = maxAllCount > 0 && item.count > 0
      ? Math.max(8, Math.round((item.count / maxAllCount) * 100))
      : 0
    return {
      ...item,
      share,
      ratio,
      density: densityLevel(item.count, maxAllCount),
      note: extendedNote(item, item.count),
    }
  })

  const coveredUrbanCount = urban.filter((item) => item.count > 0).length
  const coveredTotalCount = coveredUrbanCount + extended.filter((item) => item.count > 0).length

  return {
    urban,
    extended,
    totalUrbanPlaces,
    totalExtendedPlaces,
    totalMappedPlaces,
    maxUrbanCount,
    coveredUrbanCount,
    coveredTotalCount,
  }
}
