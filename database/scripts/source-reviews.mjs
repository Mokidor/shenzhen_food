/**
 * Extract named follow-up comments from source feedback columns.
 *
 * Follow-ups are the comments in the source's feedback columns (including the
 * merged columns after a "反馈" header). The main recommendation text in the
 * "备注" columns is never extracted. Only nicknames explicitly mapped to a
 * site account are moved; unnamed or unapproved follow-ups remain on the
 * recommendation.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_SOURCE_PATH = resolve(HERE, '../source/sheet-data.json')

const FEEDBACK_HEADER = /反馈|夯|孬|好评|踩|差/
const COLON_COMMENT = /^\s*([^：:]{1,30})[：:]\s*(.+)$/su
const QUOTE_COMMENT = /^\s*([^“”"'：:【】[\]）)（(]{1,30})\s*[“"](.+)[”"]\s*$/su
const BRACKET_COMMENT = /^\s*([^【】[\]：:]{1,30})\s*【(.+)】\s*$/su

function parseNamedComment(line) {
  const colon = COLON_COMMENT.exec(line)
  if (colon) return { name: colon[1].trim(), content: colon[2].trim() }
  const quoted = QUOTE_COMMENT.exec(line)
  if (quoted) return { name: quoted[1].trim(), content: quoted[2].trim() }
  const bracketed = BRACKET_COMMENT.exec(line)
  if (bracketed) return { name: bracketed[1].trim(), content: bracketed[2].trim() }
  return null
}

export function normalizeCommenterName(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase()
}

function cellText(cell) {
  const value = cell?.v
  if (value === null || value === undefined) return ''
  return String(value).replace(/\u00a0/g, ' ').trim()
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function sourceSheetIndex(sourcePath) {
  const data = JSON.parse(readFileSync(sourcePath, 'utf8'))
  const index = new Map()
  for (const sheet of data.sheets ?? []) {
    const rows = Array.isArray(sheet?.rows) ? sheet.rows : []
    const headerRow = rows.findIndex((row) => (row ?? []).some((cell) => {
      const text = cellText(cell)
      return text === '店名' || text === '品牌'
    }))
    if (headerRow < 0) continue
    const header = rows[headerRow] ?? []
    let feedbackStart = -1
    for (let column = 5; column < header.length; column++) {
      if (FEEDBACK_HEADER.test(cellText(header[column]))) {
        feedbackStart = column
        break
      }
    }
    index.set(sheet.name, { feedbackStart })
  }
  return index
}

function removeLines(value, removeSet) {
  const entries = parseJsonArray(value)
  const next = []
  let changed = false
  for (const entry of entries) {
    if (typeof entry !== 'string') {
      next.push(entry)
      continue
    }
    const lines = entry.split(/\r?\n/)
    const kept = lines.filter((line) => !removeSet.has(line.trim()))
    if (kept.length !== lines.length) changed = true
    const text = kept.join('\n').trim()
    if (text) next.push(text)
  }
  return { changed, value: JSON.stringify(next) }
}

/**
 * Rebuild source_reviews from the current recommendations and the approved
 * commenter mapping. Must run inside the caller's transaction.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{sourcePath?: string}} options
 */
export function extractSourceFollowups(db, { sourcePath = DEFAULT_SOURCE_PATH, clear = true } = {}) {
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
  )
  if (!tables.has('source_commenter_accounts') || !tables.has('source_reviews')) {
    throw new Error('缺少 source_reviews / source_commenter_accounts 表，请先运行 pnpm migrate:source-reviews')
  }

  if (clear) db.exec('DELETE FROM source_reviews')
  const existingTotal = db.prepare('SELECT COUNT(*) AS count FROM source_reviews').get().count
  const mappings = db.prepare(`
    SELECT normalized_name, author_name, user_id FROM source_commenter_accounts
  `).all()
  if (mappings.length === 0) {
    return { reviews: 0, totalReviews: existingTotal, recommendations: 0, mappings: 0 }
  }
  const byName = new Map(mappings.map((row) => [row.normalized_name, row]))

  const sheets = sourceSheetIndex(sourcePath)
  const recommendations = db.prepare(`
    SELECT id, shop_id, recommender_name, source_tab, source_row,
           notes, good_notes, bad_notes, extra_notes, raw
    FROM recommendations
    WHERE origin = 'sheet' AND status = 'published'
  `).all()
  const insertReview = db.prepare(`
    INSERT OR IGNORE INTO source_reviews(
      id, user_id, shop_id, recommendation_id, author_name, content,
      source_tab, source_row, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const updateRecommendation = db.prepare(`
    UPDATE recommendations
    SET notes = ?, good_notes = ?, bad_notes = ?, extra_notes = ?, updated_at = ?
    WHERE id = ?
  `)

  let reviewCount = 0
  let updatedRecommendations = 0
  const now = new Date().toISOString()

  for (const recommendation of recommendations) {
    const sheet = sheets.get(recommendation.source_tab)
    if (!sheet || sheet.feedbackStart < 0) continue
    let raw
    try {
      raw = JSON.parse(recommendation.raw ?? '[]')
    } catch {
      continue
    }
    if (!Array.isArray(raw)) continue

    const recommender = normalizeCommenterName(recommendation.recommender_name)
    const removeSet = new Set()
    const extracted = []
    const fieldLines = new Set()
    for (const field of ['notes', 'good_notes', 'bad_notes', 'extra_notes']) {
      for (const entry of parseJsonArray(recommendation[field])) {
        if (typeof entry !== 'string') continue
        for (const line of entry.split(/\r?\n/)) fieldLines.add(line.trim())
      }
    }
    for (let column = sheet.feedbackStart; column < raw.length; column++) {
      const value = cellText(raw[column])
      if (!value) continue
      const lines = value.split(/\r?\n/)
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex].trim()
        if (!line || !fieldLines.has(line)) continue
        const match = parseNamedComment(line)
        if (!match) continue
        const authorName = match.name
        const normalized = normalizeCommenterName(authorName)
        if (normalized === recommender) continue
        const mapping = byName.get(normalized)
        if (!mapping) continue
        const content = match.content
        if (!content) continue
        removeSet.add(line)
        const digest = createHash('sha256')
          .update([
            recommendation.id,
            normalized,
            content,
            recommendation.source_tab ?? '',
            recommendation.source_row ?? '',
            column,
            lineIndex,
          ].join('\u001f'))
          .digest('hex')
          .slice(0, 24)
        extracted.push({
          id: `source-review-${digest}`,
          userId: mapping.user_id,
          authorName: mapping.author_name || authorName,
          content,
        })
      }
    }
    if (extracted.length === 0) continue

    const fields = ['notes', 'good_notes', 'bad_notes', 'extra_notes']
    const nextValues = {}
    let changed = false
    for (const field of fields) {
      const result = removeLines(recommendation[field], removeSet)
      nextValues[field] = result.value
      if (result.changed) changed = true
    }
    if (changed) {
      updateRecommendation.run(
        nextValues.notes,
        nextValues.good_notes,
        nextValues.bad_notes,
        nextValues.extra_notes,
        now,
        recommendation.id,
      )
      updatedRecommendations += 1
    }
    for (const review of extracted) {
      insertReview.run(
        review.id,
        review.userId,
        recommendation.shop_id,
        recommendation.id,
        review.authorName,
        review.content,
        recommendation.source_tab ?? null,
        recommendation.source_row ?? null,
        now,
      )
      reviewCount += 1
    }
  }

  const totalReviews = db.prepare('SELECT COUNT(*) AS count FROM source_reviews').get().count
  return {
    reviews: reviewCount,
    totalReviews,
    recommendations: updatedRecommendations,
    mappings: mappings.length,
  }
}
