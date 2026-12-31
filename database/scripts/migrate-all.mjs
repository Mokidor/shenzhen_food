/**
 * Run all v2 additive & vote/interaction schema migrations idempotently in one
 * command with a single pre-migration backup.
 *
 * Usage:
 *   node database/scripts/migrate-all.mjs [--db path/to/szms.sqlite] [--no-backup]
 */
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { backupDatabase } from './backup-db.mjs'
import { migrateWechat } from './migrate-wechat.mjs'
import { migrateReviews } from './migrate-reviews.mjs'
import { migrateSourceReviews } from './migrate-source-reviews.mjs'
import { migrateVotes } from './migrate-votes.mjs'
import { hasFlag, parseFlag } from '../lib/cli-args.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')

export function migrateAll({ dbPath = process.env.SZMS_DB_PATH ?? DEFAULT_DB, backup = true, backupDir } = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  // Run each migration dry-check or take a single upfront backup before any step changes.
  let backupPath = null
  const ensureBackup = () => {
    if (backup && !backupPath) {
      backupPath = backupDatabase({ dbPath: resolved, backupDir }).path
    }
  }

  const results = {}
  const steps = [
    ['wechat', migrateWechat],
    ['reviews', migrateReviews],
    ['sourceReviews', migrateSourceReviews],
    ['votes', migrateVotes],
  ]

  // Check sequentially; create one shared backup lazily on first actual change
  // by letting the first mutating step use backup: true if no backup yet.
  for (const [name, fn] of steps) {
    const res = fn({
      dbPath: resolved,
      backup: backup && !backupPath,
      backupDir,
    })
    if (res.backup && !backupPath) backupPath = res.backup
    results[name] = res.changed
  }

  const changed = Object.values(results).some(Boolean)
  void ensureBackup
  return { changed, backup: backupPath, steps: results }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    const argv = process.argv.slice(2)
    const flagDb = parseFlag(argv, '--db', undefined)
    const positionalDb = argv.find((token) => !token.startsWith('--'))
    const dbPath = flagDb ?? positionalDb ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB
    const result = migrateAll({
      dbPath,
      backup: !hasFlag(argv, '--no-backup'),
    })
    if (!result.changed) {
      console.log('数据库所有 v2 结构均已最新，无需迁移')
    } else {
      console.log('数据库一键升级完成：')
      console.log(`  wechat=${result.steps.wechat} reviews=${result.steps.reviews} sourceReviews=${result.steps.sourceReviews} votes=${result.steps.votes}`)
      console.log(`  备份：${result.backup ?? '已跳过'}`)
    }
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
