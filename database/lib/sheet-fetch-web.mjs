/**
 * Pure Web Standard Tencent Docs fetcher (zero `node:*` imports).
 *
 * Uses standard `fetch` + `database/lib/sheet-codec-web.mjs`
 * (`DecompressionStream('deflate')` + safe BigInt varint decoding) so it runs
 * identically in Cloudflare Workers, Pages Functions, and Node.js 22+/24.
 *
 * Strict integrity invariant: every requested tab must return a matching
 * `padSubId === tab.id`; if ANY tab fails, `fetchSheetWeb()` throws immediately
 * and never yields a partial/corrupted snapshot.
 */

import { parseSheetPayloadAsync, stripJsonp } from './sheet-codec-web.mjs'

export const DEFAULT_DOC_ID = 'DR1h3c3drWVZIUkN3'
export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
export const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Decode HTML entities in the embedded tab list.
 * `&amp;` MUST be replaced last to prevent double-unescaping.
 */
export function decodeEntities(value) {
  return String(value ?? '')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

/** Extract the tab descriptor array embedded in a Tencent Docs sheet HTML page. */
export function parseTabList(html) {
  const match = String(html ?? '').match(/id="footerDomStr"[^>]*>([\s\S]*?)<\/div>/)
  if (!match) return null
  const parsed = JSON.parse(decodeEntities(match[1]))
  return Array.isArray(parsed) ? parsed : null
}

/**
 * Merge Cookie header strings by cookie name; later strings override earlier ones
 * so caller-supplied `TENCENT_DOCS_COOKIE` always overrides anonymous cookies.
 * @param {...(string | undefined | null)} cookieStrings
 */
export function mergeCookies(...cookieStrings) {
  const jar = new Map()
  for (const raw of cookieStrings) {
    if (!raw) continue
    for (const part of String(raw).split(';')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const eq = trimmed.indexOf('=')
      if (eq <= 0) continue
      const name = trimmed.slice(0, eq).trim()
      const value = trimmed.slice(eq + 1).trim()
      if (name) jar.set(name, value)
    }
  }
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

export function buildApiUrl(docId, tabId, endRow = 2000) {
  const query = new URLSearchParams({
    tab: tabId,
    u: '',
    noEscape: '1',
    enableSmartsheetSplit: '1',
    startrow: '0',
    endrow: String(endRow),
    needSheetState: '1',
    sliceStates: '1',
    block_end_col: '60',
    block_end_row: String(endRow),
    block_start_col: '0',
    block_start_row: '0',
    id: docId,
    normal: '1',
    outformat: '1',
    wb: '1',
    nowb: '0',
    callback: 'clientVarsCallback',
    xsrf: '',
    t: String(Date.now()),
  })
  return `https://docs.qq.com/dop-api/opendoc?${query}`
}

export function toPlainRows(parsed) {
  const rows = []
  for (let r = 0; r <= parsed.maxR; r += 1) {
    const row = []
    for (let c = 0; c <= parsed.maxC; c += 1) {
      const cell = parsed.grid.get(`${r},${c}`)
      row.push(cell ? { v: cell.value, ...(cell.link ? { l: cell.link } : {}) } : null)
    }
    rows.push(row)
  }
  return rows
}

export function validateTabResponse(parsed, expectedTabId) {
  if (!parsed?.padSub) {
    throw new Error(`返回内容缺少 padSubId（期望 ${expectedTabId}，可能需要登录 Cookie）`)
  }
  if (parsed.padSub !== expectedTabId) {
    throw new Error(`匿名读取返回了 ${parsed.padSub}，而不是请求的 ${expectedTabId}（可能需要登录 Cookie）`)
  }
}

function readResponseCookies(headers) {
  if (!headers) return ''
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ')
  }
  const single = typeof headers.get === 'function' ? headers.get('set-cookie') : null
  if (!single) return ''
  return single.split(';')[0]
}

function timeoutSignal(timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs)
  }
  return undefined
}

/**
 * Fetch all tabs from a public (or cookie-authenticated) Tencent Docs sheet
 * using pure Web Standard APIs. Throws immediately if any tab fails so callers
 * never receive a partial snapshot.
 *
 * @param {{
 *   docId?: string,
 *   cookie?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   delayMs?: number,
 *   endRow?: number,
 *   userAgent?: string,
 *   onTab?: (info: { tab: any, sheet: any, index: number, total: number }) => void
 * }} [options]
 */
export async function fetchSheetWeb(options = {}) {
  const docId = options.docId || DEFAULT_DOC_ID
  const userCookie = options.cookie ?? ''
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new Error('当前运行环境缺少标准 fetch 实现')
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const delayMs = options.delayMs ?? 0
  const endRow = options.endRow ?? 2000
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT
  const pageUrl = `https://docs.qq.com/sheet/${docId}`

  const pageSignal = timeoutSignal(timeoutMs)
  const pageResponse = await fetchImpl(pageUrl, {
    headers: {
      'User-Agent': userAgent,
      Accept: 'text/html',
      ...(userCookie ? { Cookie: mergeCookies(userCookie) } : {}),
    },
    ...(pageSignal ? { signal: pageSignal } : {}),
  })
  if (!pageResponse.ok) {
    throw new Error(`文档页面请求失败：HTTP ${pageResponse.status}`)
  }
  const html = await pageResponse.text()
  const anonCookies = readResponseCookies(pageResponse.headers)
  const combinedCookie = mergeCookies(anonCookies, userCookie)
  const tabs = parseTabList(html)
  if (!tabs || tabs.length === 0) {
    throw new Error('没有在页面里找到子表列表（文档可能需要登录或结构已变化）')
  }

  const sheets = []
  let title = '深圳焚诀'

  for (let index = 0; index < tabs.length; index += 1) {
    const tab = tabs[index]
    const tabSignal = timeoutSignal(timeoutMs)
    let tabResponse
    try {
      tabResponse = await fetchImpl(buildApiUrl(docId, tab.id, endRow), {
        headers: {
          'User-Agent': userAgent,
          Accept: '*/*',
          Referer: `${pageUrl}?tab=${tab.id}`,
          ...(combinedCookie ? { Cookie: combinedCookie } : {}),
        },
        ...(tabSignal ? { signal: tabSignal } : {}),
      })
    } catch (error) {
      throw new Error(`拉取子表「${tab.name}」(${tab.id}) 失败：${error?.message ?? error}`, { cause: error })
    }
    if (!tabResponse.ok) {
      throw new Error(`拉取子表「${tab.name}」(${tab.id}) 失败：HTTP ${tabResponse.status}`)
    }
    const text = await tabResponse.text()
    if (!text.includes('clientVarsCallback')) {
      throw new Error(`拉取子表「${tab.name}」(${tab.id}) 失败：返回内容不是 opendoc JSONP`)
    }
    let parsed
    try {
      parsed = await parseSheetPayloadAsync(stripJsonp(text))
      validateTabResponse(parsed, tab.id)
    } catch (error) {
      throw new Error(`解析子表「${tab.name}」(${tab.id}) 失败：${error?.message ?? error}`, { cause: error })
    }

    if (parsed.title) title = parsed.title
    const rows = toPlainRows(parsed)
    const sheet = {
      id: tab.id,
      name: tab.name,
      hidden: Boolean(tab.hidden),
      padSub: parsed.padSub,
      maxR: parsed.maxR,
      maxC: parsed.maxC,
      cells: parsed.grid.size,
      rows,
    }
    sheets.push(sheet)
    options.onTab?.({ tab, sheet, index, total: tabs.length })

    if (delayMs > 0 && index + 1 < tabs.length) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs))
    }
  }

  return {
    title,
    docId,
    exportedAt: new Date().toISOString(),
    tabs,
    sheets,
  }
}

export const fetchSheetSnapshot = fetchSheetWeb

