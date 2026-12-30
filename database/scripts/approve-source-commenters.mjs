/**
 * Approve source-sheet nicknames as site accounts and extract their named
 * follow-up comments into source_reviews.
 *
 * Usage:
 *   node database/scripts/approve-source-commenters.mjs 星野 火鸡味锅巴 ...
 *   node database/scripts/approve-source-commenters.mjs --db path/to/szms.sqlite 星野
 *   node database/scripts/approve-source-commenters.mjs --alias 牛蛙刺身=牛蛙 CROW 晫荦
 *
 * Existing accounts with the same display name are reused; new accounts are
 * created as members without a login code. The admin can generate/reset their
 * login code later from the user list.
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { backupDatabase } from './backup-db.mjs'
import { DEFAULT_SOURCE_PATH, extractSourceFollowups, normalizeCommenterName } from './source-reviews.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')

export function approveSourceCommenters({
  dbPath = DEFAULT_DB,
  sourcePath = DEFAULT_SOURCE_PATH,
  names = [],
  aliases = {},
  backup = true,
  backupDir,
} = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let db = new DatabaseSync(resolved)
  let hasTables = false
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
    hasTables = tables.has('source_commenter_accounts') && tables.has('source_reviews')
  } finally {
    db.close()
  }
  if (!hasTables) throw new Error('缺少 source_reviews 表，请先运行 pnpm migrate:source-reviews')

  const backupPath = backup ? backupDatabase({ dbPath: resolved, backupDir }).path : null
  db = new DatabaseSync(resolved)
  const stats = { createdUsers: 0, reusedUsers: 0, existingMappings: 0, addedMappings: 0 }
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('BEGIN IMMEDIATE')
    const now = new Date().toISOString()
    const findMapping = db.prepare('SELECT user_id FROM source_commenter_accounts WHERE normalized_name = ?')
    const findUser = db.prepare('SELECT id FROM users WHERE display_name = ? ORDER BY created_at LIMIT 2')
    const insertUser = db.prepare(`
      INSERT INTO users(id, display_name, role, status, created_at, updated_at)
      VALUES (?, ?, 'member', 'active', ?, ?)
    `)
    const insertMapping = db.prepare(`
      INSERT INTO source_commenter_accounts(normalized_name, author_name, user_id, created_at)
      VALUES (?, ?, ?, ?)
    `)
    const aliasByName = new Map(Object.entries(aliases).map(([sourceName, targetName]) => [
      normalizeCommenterName(sourceName),
      String(targetName ?? '').trim(),
    ]))
    const allNames = [...new Set([
      ...names.map((name) => String(name ?? '').trim()).filter(Boolean),
      ...Object.keys(aliases).map((name) => String(name).trim()).filter(Boolean),
    ])]

    for (const name of allNames) {
      const normalized = normalizeCommenterName(name)
      if (findMapping.get(normalized)) {
        stats.existingMappings += 1
        continue
      }
      const aliasTarget = aliasByName.get(normalized)
      const targetName = aliasTarget || name
      const matches = findUser.all(targetName)
      if (matches.length > 1) {
        throw new Error(`有多个显示名称为「${targetName}」的用户，无法安全映射`)
      }
      let userId
      if (matches.length === 1) {
        userId = matches[0].id
        stats.reusedUsers += 1
      } else if (aliasTarget) {
        throw new Error(`别名目标账号不存在：${aliasTarget}`)
      } else {
        userId = `user-${randomUUID()}`
        insertUser.run(userId, name, now, now)
        stats.createdUsers += 1
      }
      insertMapping.run(normalized, name, userId, now)
      stats.addedMappings += 1
    }

    // Incremental: keep previously extracted follow-ups. A full source sync
    // restores the source text and rebuilds the source reviews from scratch.
    const extraction = extractSourceFollowups(db, { sourcePath, clear: false })
    db.exec('COMMIT')
    return { ...stats, ...extraction, backup: backupPath }
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* no active transaction */ }
    throw error
  } finally {
    db.close()
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    const args = process.argv.slice(2)
    let dbPath = process.env.SZMS_DB_PATH ?? DEFAULT_DB
    let sourcePath = process.env.SZMS_SOURCE_PATH ?? DEFAULT_SOURCE_PATH
    let backup = true
    const names = []
    const aliases = {}
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]
      if (arg === '--db') {
        dbPath = args[++index]
      } else if (arg === '--source') {
        sourcePath = args[++index]
      } else if (arg === '--alias') {
        const spec = args[++index] ?? ''
        const separator = spec.indexOf('=')
        if (separator <= 0 || separator === spec.length - 1) {
          throw new Error('--alias 需要写成 原表昵称=账号显示名')
        }
        aliases[spec.slice(0, separator).trim()] = spec.slice(separator + 1).trim()
      } else if (arg === '--no-backup') {
        backup = false
      } else {
        names.push(arg)
      }
    }
    if (names.length === 0 && Object.keys(aliases).length === 0) throw new Error('请至少提供一个原表昵称')
    const result = approveSourceCommenters({ dbPath, sourcePath, names, aliases, backup })
    console.log(`已批准原表昵称：新建账号 ${result.createdUsers}，复用账号 ${result.reusedUsers}，新增映射 ${result.addedMappings}`)
    console.log(`本次提取追评 ${result.reviews} 条，共 ${result.totalReviews} 条（更新推荐 ${result.recommendations} 条）；备份：${result.backup ?? '未备份'}`)
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
