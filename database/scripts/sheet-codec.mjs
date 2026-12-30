/**
 * Decoder for the Tencent Docs opendoc JSONP payload used by the snapshot.
 *
 * Keeps the synchronous Node API (`parseSheetPayload`) using `node:zlib`, while
 * delegating protobuf-like walking and cell decoding to the shared pure-Web
 * implementation in `../lib/sheet-codec-web.mjs` (which fixes 32-bit varint
 * truncation/negative-length loops and handles multi-block sheets).
 */

import zlib from 'node:zlib'
import {
  decodeRelatedSheetBytes,
  extractSheetEnvelope,
  parseSheetPayloadAsync,
  stripJsonp,
  walk,
} from '../lib/sheet-codec-web.mjs'

function parseSheetPayload(obj) {
  const { title, tabs, padSub, blocks } = extractSheetEnvelope(obj)
  const grid = new Map()
  let maxR = 0
  let maxC = 0
  for (const block of blocks) {
    if (!block?.related_sheet) continue
    const rel = zlib.inflateSync(Buffer.from(block.related_sheet, 'base64'))
    const decoded = decodeRelatedSheetBytes(rel)
    for (const [k, val] of decoded.grid) grid.set(k, val)
    if (decoded.maxR > maxR) maxR = decoded.maxR
    if (decoded.maxC > maxC) maxC = decoded.maxC
  }
  return { title, tabs, padSub, grid, maxR, maxC }
}

export { walk, parseSheetPayload, parseSheetPayloadAsync, stripJsonp }
