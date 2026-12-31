/**
 * Create a consistent online backup of the runtime database.
 *
 * Uses SQLite's VACUUM INTO (works with WAL and a live server). Backups are
 * written to a unique temporary file, verified with PRAGMA integrity_check,
 * atomically renamed into place, and old matching files are pruned by age.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { parseFlag, parseNonNegativeInt } from '../lib/cli-args.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')
const DEFAULT_BACKUP_DIR = resolve(HERE, '../backups')

function stamp() {
  return new Date().toISOString().replace(/[-:.]/g, '')
}

function nextBackupPath(backupDir) {
  const base = `szms-${stamp()}`
  let candidate = join(backupDir, `${base}.sqlite`)
  if (!existsSync(candidate)) return candidate
  for (let index = 1; index < 100; index += 1) {
    candidate = join(backupDir, `${base}-${index}.sqlite`)
    if (!existsSync(candidate)) return candidate
  }
  throw new Error('无法生成唯一的备份文件名')
}

function pruneBackups(backupDir, keepDays, keepPath) {
  if (!Number.isFinite(keepDays) || keepDays <= 0) return []
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000
  const removed = []
  for (const name of readdirSync(backupDir)) {
    if (!name.startsWith('szms-') || !name.endsWith('.sqlite')) continue
    const path = join(backupDir, name)
    if (path === keepPath) continue
    try {
      if (statSync(path).mtimeMs < cutoff) {
        rmSync(path, { force: true })
        removed.push(path)
      }
    } catch {
      // A file disappearing during cleanup is harmless.
    }
  }
  return removed
}

/**
 * @param {{dbPath?: string, backupDir?: string, keepDays?: number}} options
 */
export function backupDatabase(options = {}) {
  const dbPath = resolve(options.dbPath ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB)
  const backupDir = resolve(options.backupDir ?? process.env.SZMS_BACKUP_DIR ?? DEFAULT_BACKUP_DIR)
  const envKeepDays = parseNonNegativeInt(process.env.SZMS_BACKUP_KEEP_DAYS, 'SZMS_BACKUP_KEEP_DAYS', 30)
  const keepDays = options.keepDays !== undefined
    ? parseNonNegativeInt(options.keepDays, 'keepDays', 30)
    : envKeepDays

  if (!existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}`)
  mkdirSync(backupDir, { recursive: true })
  const target = nextBackupPath(backupDir)
  const tempPath = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`

  try {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA busy_timeout = 10000')
      db.exec(`VACUUM INTO '${tempPath.replace(/'/g, "''")}'`)
    } finally {
      db.close()
    }

    const check = new DatabaseSync(tempPath, { readOnly: true })
    try {
      const integrity = check.prepare('PRAGMA integrity_check').get()?.integrity_check
      if (integrity !== 'ok') throw new Error(`备份完整性检查失败：${integrity}`)
    } finally {
      check.close()
    }

    renameSync(tempPath, target)
  } catch (error) {
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${tempPath}${suffix}`, { force: true })
    }
    throw error
  }

  const removed = pruneBackups(backupDir, keepDays, target)
  const bytes = statSync(target).size
  return { path: target, bytes, removed }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const argv = process.argv.slice(2)
  const defaultKeepDays = process.env.SZMS_BACKUP_KEEP_DAYS ?? '30'
  const keepDays = parseNonNegativeInt(parseFlag(argv, '--keep-days', defaultKeepDays), '--keep-days', 30)
  const result = backupDatabase({
    dbPath: parseFlag(argv, '--db', process.env.SZMS_DB_PATH ?? DEFAULT_DB),
    backupDir: parseFlag(argv, '--dir', process.env.SZMS_BACKUP_DIR ?? DEFAULT_BACKUP_DIR),
    keepDays,
  })
  console.log(`备份完成：${result.path}`)
  console.log(`大小：${(result.bytes / 1024).toFixed(1)} KB；旧备份清理：${result.removed.length} 个`)
}
