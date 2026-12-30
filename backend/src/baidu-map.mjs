import { getMapCityCode, getMapQuery, hasExplicitMapLink } from '../../frontend/src/lib/map.js'

const MOBILE_USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36'
const DEFAULT_TTL_SECONDS = 30 * 24 * 60 * 60
const DEFAULT_MAX_MEMORY_ENTRIES = 500

function decodeHtml(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function isValidPlace(place) {
  if (!place || typeof place !== 'object') return false
  const x = Number(place.x)
  const y = Number(place.y)
  return Number.isFinite(x) && Number.isFinite(y) && x >= 100000 && y >= 100000
}

/**
 * Find the enclosing JSON object slice around `"uid":"..."` so coordinates
 * belonging to a different neighboring POI are never picked up, while also
 * supporting `"x"/"y"` appearing either before or after `"uid"`.
 */
function findPoiObjectSlice(text, markerIndex) {
  const minStart = Math.max(0, markerIndex - 600)
  const maxEnd = Math.min(text.length, markerIndex + 600)

  let start = markerIndex
  let depth = 0
  let foundStart = false
  for (let i = markerIndex; i >= minStart; i -= 1) {
    const ch = text[i]
    if (ch === '}') depth += 1
    else if (ch === '{') {
      if (depth === 0) {
        start = i
        foundStart = true
        break
      }
      depth -= 1
    }
  }

  let end = maxEnd
  if (foundStart) {
    depth = 0
    for (let i = start; i < maxEnd; i += 1) {
      const ch = text[i]
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          end = i + 1
          break
        }
      }
    }
  }

  return text.slice(foundStart ? start : minStart, end)
}

/**
 * Extract the first search result from Baidu's mobile search page.
 */
export function parseBaiduMobileSearch(html) {
  const text = String(html ?? '')
  const card = text.match(/<[^>]*data-uid="[^"]+"[^>]*>/)?.[0]
  if (!card) return null

  const uid = card.match(/data-uid="([^"]+)"/)?.[1]
  if (!uid) return null
  const name = decodeHtml(card.match(/data-poiname="([^"]*)"/)?.[1] ?? '')

  const marker = `"uid":"${uid}"`
  const index = text.indexOf(marker)
  if (index < 0) return null

  const slice = findPoiObjectSlice(text, index)
  const xMatch = slice.match(/"x"\s*:\s*(\d+(?:\.\d+)?)/)
  const yMatch = slice.match(/"y"\s*:\s*(\d+(?:\.\d+)?)/)
  if (!xMatch || !yMatch) return null

  let x = Number(xMatch[1])
  let y = Number(yMatch[1])
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  if (x > 100000000) x /= 100
  if (y > 100000000) y /= 100
  if (x < 100000 || y < 100000) return null
  return { uid, name, x, y }
}

/**
 * Best-effort resolver for a shop's first Baidu search result.
 * Stores only resolved plain data objects in a bounded TTL memory cache
 * (never caching in-flight Promises across requests).
 */
export function createBaiduMapResolver({
  fetchImpl = globalThis.fetch,
  cache = new Map(),
  ttlSeconds = DEFAULT_TTL_SECONDS,
  maxCacheEntries = DEFAULT_MAX_MEMORY_ENTRIES,
  timeoutMs = 5000,
} = {}) {
  const ttlMs = Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds * 1000 : DEFAULT_TTL_SECONDS * 1000
  const maxEntries = Number.isFinite(maxCacheEntries) && maxCacheEntries > 0
    ? Math.trunc(maxCacheEntries)
    : DEFAULT_MAX_MEMORY_ENTRIES

  function getFromMemory(key) {
    const entry = cache.get(key)
    if (!entry) return null
    if (entry.expiresAt <= Date.now()) {
      cache.delete(key)
      return null
    }
    cache.delete(key)
    cache.set(key, entry)
    return entry.place
  }

  function putInMemory(key, place, expiresAt) {
    if (cache.has(key)) cache.delete(key)
    while (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined) break
      cache.delete(oldestKey)
    }
    cache.set(key, { place, expiresAt })
  }

  return async function resolve(item) {
    if (!item || hasExplicitMapLink(item)) return null
    const query = getMapQuery(item)
    if (!query) return null
    const cityCode = getMapCityCode(item)
    const key = `${cityCode ?? ''}|${query}`

    const memoryHit = getFromMemory(key)
    if (memoryHit) return memoryHit

    let result = null
    try {
      const url = `https://map.baidu.com/mobile/webapp/search/search/qt=s&wd=${encodeURIComponent(query)}${cityCode ? `&c=${cityCode}` : ''}`
      const response = await fetchImpl(url, {
        headers: {
          'user-agent': MOBILE_USER_AGENT,
          'accept-language': 'zh-CN,zh;q=0.9',
          referer: 'https://map.baidu.com/',
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (response.ok) {
        result = parseBaiduMobileSearch(await response.text())
      }
    } catch {
      return null
    }

    if (!isValidPlace(result)) return null
    putInMemory(key, result, Date.now() + ttlMs)
    return result
  }
}
