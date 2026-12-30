/**
 * Refresh database/source/sheet-data.json from a public Tencent Docs sheet.
 *
 * Usage:
 *   node database/scripts/fetch-sheet.mjs [docId] [outputPath]
 *
 * Public sheets may be readable anonymously. Some documents ignore the `tab`
 * parameter for anonymous readers; each tab response is checked against the
 * requested tab id so a wrong tab is never silently saved as another one.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseSheetPayload, stripJsonp } from './sheet-codec.mjs'

const DEFAULT_DOC_ID = 'DR1h3c3drWVZIUkN3'
const DEFAULT_OUTPUT = resolve(dirname(fileURLToPath(import.meta.url)), '../source/sheet-data.json')
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Decode HTML entities in the embedded tab list.
 * `&amp;` MUST be replaced last to avoid double-unescaping `&amp;lt;` etc.
 */
export function decodeEntities(value) {
  return String(value ?? '')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

export function parseTabList(html) {
  const match = String(html ?? '').match(/id="footerDomStr"[^>]*>([\s\S]*?)<\/div>/)
  if (!match) return null
  const parsed = JSON.parse(decodeEntities(match[1]))
  return Array.isArray(parsed) ? parsed : null
}

/**
 * Merge Cookie header strings by cookie name; later strings override earlier
 * ones so `TENCENT_DOCS_COOKIE` takes precedence over anonymous cookies.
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

function writeJsonAtomic(target, payload) {
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(payload, null, 2))
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

export async function fetchSheet(options = {}) {
  const docId = options.docId || DEFAULT_DOC_ID
  const output = resolve(options.output || DEFAULT_OUTPUT)
  const userCookie = options.cookie ?? process.env.TENCENT_DOCS_COOKIE ?? ''
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const delayMs = options.delayMs ?? 120
  const fetchImpl = options.fetchImpl ?? fetch
  const logger = options.logger ?? console
  const pageUrl = `https://docs.qq.com/sheet/${docId}`

  const pageHeaders = {
    'User-Agent': UA,
    Accept: 'text/html',
    ...(userCookie ? { Cookie: mergeCookies(userCookie) } : {}),
  }
  const response = await fetchImpl(pageUrl, {
    headers: pageHeaders,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`文档页面请求失败：HTTP ${response.status}`)
  const html = await response.text()
  const anonCookies = (response.headers.getSetCookie?.() ?? []).map((cookie) => cookie.split(';')[0]).join('; ')
  const combinedCookie = mergeCookies(anonCookies, userCookie)
  const tabs = parseTabList(html)
  if (!tabs) throw new Error('没有在页面里找到子表列表（文档可能需要登录或结构已变化）')

  logger.log(`文档：${pageUrl}`)
  logger.log(`子表：${tabs.length} 个`)

  const sheets = []
  let title = '深圳焚诀'
  let failures = 0

  for (const tab of tabs) {
    try {
      const tabResponse = await fetchImpl(buildApiUrl(docId, tab.id), {
        headers: {
          'User-Agent': UA,
          Accept: '*/*',
          Referer: `${pageUrl}?tab=${tab.id}`,
          ...(combinedCookie ? { Cookie: combinedCookie } : {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!tabResponse.ok) throw new Error(`HTTP ${tabResponse.status}`)
      const text = await tabResponse.text()
      if (!text.includes('clientVarsCallback')) throw new Error('返回内容不是 opendoc JSONP')
      const parsed = parseSheetPayload(stripJsonp(text))
      validateTabResponse(parsed, tab.id)
      if (parsed.title) title = parsed.title
      const rows = toPlainRows(parsed)
      sheets.push({
        id: tab.id,
        name: tab.name,
        hidden: Boolean(tab.hidden),
        padSub: parsed.padSub,
        maxR: parsed.maxR,
        maxC: parsed.maxC,
        cells: parsed.grid.size,
        rows,
      })
      logger.log(`  ok  ${tab.name}  cells=${parsed.grid.size} rows=${rows.length} cols=${parsed.maxC + 1}`)
    } catch (error) {
      failures += 1
      sheets.push({ id: tab.id, name: tab.name, hidden: Boolean(tab.hidden), error: error.message })
      logger.error(`  fail ${tab.name}: ${error.message}`)
    }
    if (delayMs > 0) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs))
    }
  }

  const payload = {
    title,
    docId,
    exportedAt: new Date().toISOString(),
    tabs,
    sheets,
  }
  mkdirSync(dirname(output), { recursive: true })
  if (failures > 0) {
    const partial = `${output.replace(/\.json$/i, '')}.partial.json`
    writeJsonAtomic(partial, payload)
    logger.error(`有 ${failures} 个子表未取到；已保留现有快照，部分结果写到 ${partial}`)
    return { ok: false, failures, output: partial, payload }
  }
  writeJsonAtomic(output, payload)
  logger.log(`已写入 ${output}`)
  return { ok: true, failures: 0, output, payload }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const result = await fetchSheet({
    docId: process.argv[2] || DEFAULT_DOC_ID,
    output: process.argv[3] || DEFAULT_OUTPUT,
  })
  if (!result.ok) process.exitCode = 1
}
