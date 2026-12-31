/**
 * Pure Web Standard decoder for Tencent Docs opendoc JSONP payloads.
 *
 * Zero `node:*` imports (no `node:zlib`, no `Buffer`) — works identically in
 * Cloudflare Workers (without `nodejs_compat`) and Node.js 22+/24.
 */

const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

const FONT_NAMES = new Set([
  'Microsoft YaHei', 'Calibri', 'Calibri Light', 'Arial', 'Times New Roman',
  '宋体', '黑体', '微软雅黑',
])
const COLOR_RE = /^#?[0-9A-Fa-f]{6,8}$/
const DROPDOWN_RE = /\["[^"]+","([^"]+)"/
const URL_RE = /https?:\/\/[^\s"<>]+/

/**
 * Decode an unsigned protobuf varint safely using BigInt so values >= 2^31
 * never overflow or become negative under JS 32-bit bitwise ops.
 * @param {Uint8Array} data
 * @param {number} offset
 * @returns {[bigint, number]}
 */
export function decodeVarintBigInt(data, offset) {
  let shift = 0n
  let value = 0n
  let i = offset
  while (true) {
    if (i >= data.length) throw new Error('truncated varint')
    const b = data[i++]
    value |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) return [value, i]
    shift += 7n
    if (shift > 70n) throw new Error('bad varint')
  }
}

function toSafeNumber(big) {
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(big)
  }
  return Number(big)
}

/**
 * Walk a raw protobuf-like byte slice into `[fieldNumber, wireType, value]` tuples.
 * Rejects negative/overflowing lengths to prevent backwards cursor loops.
 * @param {Uint8Array} data
 */
export function walk(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  const fields = []
  let i = 0
  const n = bytes.length
  while (i < n) {
    let keyBig
    try {
      [keyBig, i] = decodeVarintBigInt(bytes, i)
    } catch {
      break
    }
    const fnBig = keyBig >> 3n
    const wt = Number(keyBig & 7n)
    if (fnBig <= 0n || fnBig > 0x1fffffffn) break
    const fn = Number(fnBig)
    try {
      if (wt === 0) {
        let valBig
        ;[valBig, i] = decodeVarintBigInt(bytes, i)
        fields.push([fn, wt, toSafeNumber(valBig)])
      } else if (wt === 1) {
        if (i + 8 > n) break
        const v = bytes.subarray(i, i + 8)
        i += 8
        fields.push([fn, wt, v])
      } else if (wt === 5) {
        if (i + 4 > n) break
        const v = bytes.subarray(i, i + 4)
        i += 4
        fields.push([fn, wt, v])
      } else if (wt === 2) {
        let lenBig
        ;[lenBig, i] = decodeVarintBigInt(bytes, i)
        if (lenBig < 0n || lenBig > BigInt(n - i)) break
        const ln = Number(lenBig)
        const v = bytes.subarray(i, i + ln)
        i += ln
        fields.push([fn, wt, v])
      } else {
        break
      }
    } catch {
      break
    }
  }
  return fields
}

function utf8(bytes) {
  try {
    return utf8Decoder.decode(bytes)
  } catch {
    return ''
  }
}

function readDoubleLE(bytes, offset = 0) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8)
  return view.getFloat64(0, true)
}

function isStyleToken(s) {
  if (!s) return true
  if (FONT_NAMES.has(s)) return true
  if (COLOR_RE.test(s)) return true
  if (s.length === 8 && s.startsWith('FF') && /^[0-9A-Fa-f]+$/.test(s)) return true
  return false
}

function looksText(s) {
  if (!s || isStyleToken(s)) return false
  if (s.startsWith('http://') || s.startsWith('https://')) return true
  if (/[\u4e00-\u9fff]/.test(s)) return true
  let printable = 0
  for (const ch of s) {
    if ((ch >= ' ' && ch <= '~') || ch === '\n' || ch === '\r' || ch === '\t' || ch >= '\u00a0') {
      printable += 1
    }
  }
  return printable / Math.max(s.length, 1) > 0.85 && /[A-Za-z0-9]/.test(s)
}

function extractRichText(blob) {
  const parts = []
  let url = ''
  const takeString = (buf) => {
    for (const [fn, wt, v] of walk(buf)) {
      if (fn === 1 && wt === 2) return utf8(v)
    }
    const s = utf8(buf)
    return looksText(s) ? s : ''
  }
  const walkRun = (buf) => {
    const fields = walk(buf)
    if (fields.length === 0) {
      const s = utf8(buf)
      if (looksText(s)) parts.push(s)
      return
    }
    for (const [fn, wt, v] of fields) {
      if (wt !== 2) continue
      if (fn === 3) {
        const text = takeString(v)
        if (looksText(text)) {
          if (text.startsWith('http')) url ||= text
          else parts.push(text)
        } else {
          walkRun(v)
        }
      } else if (fn === 7) {
        walkRun(v)
      } else if (fn === 11) {
        const href = takeString(v)
        if (href.startsWith('http')) url ||= href
      }
    }
  }
  walkRun(blob)
  const body = parts.join('')
  if (url && !body) return url
  if (url && !body.includes(url)) return body ? `${body}\n${url}` : url
  return body
}

function sstPlainString(blob) {
  for (const [fn, wt, v] of walk(blob)) {
    if (fn === 1 && wt === 2) return utf8(v)
  }
  return utf8(blob)
}

function decodeNumber(blob) {
  const fields = walk(blob)
  for (const [, wt, v] of fields) {
    if (wt === 1 && v.length === 8) return readDoubleLE(v, 0)
    if (wt === 0) return v
  }
  if (blob.length === 9 && blob[0] === 9) return readDoubleLE(blob, 1)
  if (blob.length === 8) return readDoubleLE(blob, 0)
  return null
}

function excelSerialToValue(n) {
  if (n == null) return null
  if (n > 20000 && n < 80000 && Math.abs(n - Math.round(n)) < 1e-6) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000)
    return d.toISOString().slice(0, 10)
  }
  if (Math.abs(n - Math.round(n)) < 1e-9) return Math.round(n)
  return n
}

function parseSst(sstBlob) {
  const strings = []
  const rich = []
  const numbers = []
  const extras = []
  for (const [fn, wt, v] of walk(sstBlob)) {
    if (wt !== 2) continue
    if (fn === 1) strings.push(sstPlainString(v))
    else if (fn === 2) rich.push(extractRichText(v))
    else if (fn === 3) numbers.push(decodeNumber(v))
    else if (fn === 6) extras.push(extractRichText(v))
    else strings.push(sstPlainString(v))
  }
  return { strings, rich, numbers, extras }
}

function parseIdx(blob) {
  if (!blob || blob.length === 0) return null
  for (const [fn, wt, v] of walk(blob)) {
    if (fn === 1 && wt === 0) return v
  }
  return null
}

function parseCells(cellRoot, strings, rich, numbers) {
  const grid = new Map()
  let maxR = 0
  let maxC = 0
  for (const [fn, wt, v] of walk(cellRoot)) {
    if (fn !== 6 || wt !== 2) continue
    const inner = walk(v)
    let row = 0
    let col = 0
    let payload = null
    for (const [a, b, d] of inner) {
      if (a === 1 && b === 0) row = d
      else if (a === 2 && b === 0) col = d
      else if (a === 3 && b === 2) payload = d
    }
    if (!payload) continue
    maxR = Math.max(maxR, row)
    maxC = Math.max(maxC, col)
    let cellType = null
    let idx = null
    let extra = null
    for (const [a, b, d] of walk(payload)) {
      if (a === 1 && b === 0) cellType = d
      else if (a === 2 && b === 2) {
        idx = parseIdx(d)
        if (idx == null && d.length === 0) idx = 0
      } else if (a === 17 && b === 2) {
        extra = extractRichText(d)
      }
    }
    let value = null
    let link = null
    if (cellType === 4) {
      if (idx != null && idx >= 0 && idx < strings.length) value = strings[idx]
      else if (extra) {
        const m = extra.match(DROPDOWN_RE)
        value = m ? m[1] : extra
      }
    } else if (cellType === 6) {
      if (idx != null && idx >= 0 && idx < rich.length) value = rich[idx]
      else if (idx != null && idx >= 0 && idx < strings.length) value = strings[idx]
      if (typeof value === 'string') {
        if (value.startsWith('http')) link = value
        else {
          const m = value.match(URL_RE)
          if (m) link = m[0]
        }
      }
    } else if (cellType === 2) {
      if (idx == null) value = null
      else if (idx >= 129 && (idx - 129) < numbers.length) {
        const n = numbers[idx - 129]
        value = excelSerialToValue(n)
        if (typeof value === 'number' && !(value >= 0 && value <= 5000) && !(n > 20000 && n < 80000)) {
          value = null
        }
      } else {
        value = idx
      }
    } else if (extra) {
      const m = extra.match(DROPDOWN_RE)
      value = m ? m[1] : extra
    }
    if (value == null && extra) {
      const m = extra.match(DROPDOWN_RE)
      if (m) value = m[1]
    }
    if (value != null && value !== '') grid.set(`${row},${col}`, { value, link })
  }
  return { grid, maxR, maxC }
}

/** Decode an already-inflated `related_sheet` byte buffer into sparse cells. */
export function decodeRelatedSheetBytes(relBytes) {
  const bytes = relBytes instanceof Uint8Array ? relBytes : new Uint8Array(relBytes)
  const grid = new Map()
  let maxR = 0
  let maxC = 0
  const outer = walk(bytes)
  if (outer.length === 0 || outer[0][1] !== 2) return { grid, maxR, maxC }
  const inner = walk(outer[0][2])
  const cellBlobs = []
  for (const [fn, wt, v] of inner) {
    if (fn !== 5 || wt !== 2) continue
    let typeId = null
    let payload = null
    for (const [a, b, d] of walk(v)) {
      if (a === 1 && b === 0) typeId = d
      else if (b === 2) payload = d
    }
    if (typeId === 18 && payload && payload.length > 0) cellBlobs.push(payload)
  }
  for (const cellBlob of cellBlobs) {
    let sheetData = null
    for (const [fn, wt, v] of walk(cellBlob)) {
      if (fn === 19 && wt === 2) sheetData = v
    }
    if (!sheetData) sheetData = cellBlob
    let sstBlob = null
    for (const [fn, wt, v] of walk(sheetData)) {
      if (fn === 5 && wt === 2) sstBlob = v
    }
    const { strings, rich, numbers } = parseSst(sstBlob || new Uint8Array(0))
    const { grid: cells, maxR: r, maxC: c } = parseCells(sheetData, strings, rich, numbers)
    for (const [k, val] of cells) grid.set(k, val)
    if (r > maxR) maxR = r
    if (c > maxC) maxC = c
  }
  return { grid, maxR, maxC }
}

/** Strip a JSONP callback wrapper and parse JSON. */
export function stripJsonp(raw) {
  const trimmed = String(raw ?? '').trim()
  const m = trimmed.match(/^[^(]+\(([\s\S]*)\);?\s*$/)
  if (!m) throw new Error('not jsonp')
  return JSON.parse(m[1])
}

/** Decode base64 text to Uint8Array using pure Web `atob`. */
export function base64ToBytes(base64) {
  const bin = atob(String(base64 ?? ''))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i)
  }
  return bytes
}

/** Inflate an RFC 1950 zlib (`deflate`) byte array using Web `DecompressionStream`. */
export async function inflateDeflateWeb(bytes) {
  const ds = new DecompressionStream('deflate')
  const writer = ds.writable.getWriter()
  const writePromise = writer.write(bytes).then(() => writer.close())
  const readPromise = new Response(ds.readable).arrayBuffer()
  const [, arrayBuffer] = await Promise.all([writePromise, readPromise])
  return new Uint8Array(arrayBuffer)
}

/** Extract top-level metadata & block list safely from a parsed opendoc object. */
export function extractSheetEnvelope(obj) {
  const ccv = obj?.clientVars?.collab_client_vars
  if (!ccv || typeof ccv !== 'object') {
    throw new Error('opendoc payload 缺少 clientVars.collab_client_vars')
  }
  const tabs = ccv.header?.[0]?.d ?? []
  const text0 = ccv.initialAttributedText?.text?.[0] ?? {}
  const title = obj.clientVars?.title || obj.clientVars?.initialTitle || obj.bodyData?.initialTitle || 'tencent-sheet'
  const padSub = ccv.padSubId ?? null
  const blocks = Array.isArray(text0.block_datas) ? text0.block_datas : []
  return { title, tabs, padSub, blocks }
}

/**
 * Pure Web Standard async Tencent Docs opendoc payload parser.
 * Loops over all `block_datas` entries containing `related_sheet`.
 */
export async function parseSheetPayloadAsync(obj) {
  const { title, tabs, padSub, blocks } = extractSheetEnvelope(obj)
  const grid = new Map()
  let maxR = 0
  let maxC = 0
  for (const block of blocks) {
    if (!block?.related_sheet) continue
    const inflated = await inflateDeflateWeb(base64ToBytes(block.related_sheet))
    const decoded = decodeRelatedSheetBytes(inflated)
    for (const [k, val] of decoded.grid) grid.set(k, val)
    if (decoded.maxR > maxR) maxR = decoded.maxR
    if (decoded.maxC > maxC) maxC = decoded.maxC
  }
  return { title, tabs, padSub, grid, maxR, maxC }
}
