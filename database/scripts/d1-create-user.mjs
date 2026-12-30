/**
 * Generate Cloudflare D1 SQL to bootstrap a user and invite-code credential.
 *
 * Security invariants:
 * - Generated SQL contains ONLY the SHA-256 hex digest of the invite code,
 *   never the plaintext code.
 * - No BEGIN / COMMIT / PRAGMA statements (D1 compatible).
 * - In CLI mode, the one-time plaintext invite code is printed strictly to
 *   `stderr`, so redirecting `stdout` to a `.sql` file never leaks plaintext.
 *
 * Usage:
 *   node database/scripts/d1-create-user.mjs --name 管理员 --role admin --out database/data/d1-admin.sql
 *   npx wrangler d1 execute <DB_NAME> --remote --file=database/data/d1-admin.sql
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseFlag } from '../lib/cli-args.mjs'
import { assertD1StatementSafe, sqlLiteral } from '../lib/sql-format.mjs'

const ROLES = new Set(['member', 'reviewer', 'admin'])

function cleanText(value, max = 4000) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value).trim()
  return text ? text.slice(0, max) : null
}

/**
 * Generate one user + invite-code hash pair and its D1-compatible INSERT SQL.
 * @param {{ displayName?: string, role?: string, label?: string, expiresAt?: string | null }} [options]
 */
export function generateCreateUserSql(options = {}) {
  const displayName = cleanText(options.displayName ?? '管理员', 80)
  if (!displayName) throw new Error('请填写显示名称')
  const role = options.role ?? 'admin'
  if (!ROLES.has(role)) throw new Error('角色只能是 member、reviewer 或 admin')
  const label = cleanText(options.label ?? (role === 'admin' ? '初始管理员' : '邀请码'), 200) || ''

  let expiry = null
  if (options.expiresAt) {
    const parsed = Date.parse(options.expiresAt)
    if (!Number.isFinite(parsed)) throw new Error('邀请码过期时间格式无效')
    if (parsed <= Date.now()) throw new Error('邀请码过期时间必须晚于现在')
    expiry = new Date(parsed).toISOString()
  }

  const userId = `user-${randomUUID()}`
  const inviteId = `invite-${randomUUID()}`
  const inviteCode = `szms-${randomBytes(24).toString('base64url')}`
  const codeHash = createHash('sha256').update(inviteCode).digest('hex')
  const createdAt = new Date().toISOString()

  const insertUser = assertD1StatementSafe(
    'INSERT INTO "users" ("id", "display_name", "role", "status", "created_at", "updated_at") VALUES ('
    + `${sqlLiteral(userId)}, ${sqlLiteral(displayName)}, ${sqlLiteral(role)}, 'active', ${sqlLiteral(createdAt)}, ${sqlLiteral(createdAt)});`,
  )
  const insertInvite = assertD1StatementSafe(
    'INSERT INTO "invite_codes" ("id", "user_id", "code_hash", "label", "expires_at", "created_by_user_id", "created_at") VALUES ('
    + `${sqlLiteral(inviteId)}, ${sqlLiteral(userId)}, ${sqlLiteral(codeHash)}, ${sqlLiteral(label)}, ${sqlLiteral(expiry)}, NULL, ${sqlLiteral(createdAt)});`,
  )

  const sql = [
    '-- szms Cloudflare D1 user bootstrap SQL (contains SHA-256 hash only; no plaintext invite code)',
    insertUser,
    insertInvite,
    '',
  ].join('\n')

  return {
    user: { id: userId, displayName, role, status: 'active' },
    invite: { id: inviteId, label, expiresAt: expiry, createdAt, codeHash },
    inviteCode,
    sql,
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const argv = process.argv.slice(2)
  const name = parseFlag(argv, '--name', '管理员')
  const role = parseFlag(argv, '--role', 'admin')
  const label = parseFlag(argv, '--label', role === 'admin' ? '初始管理员' : '邀请码')
  const expiresAt = parseFlag(argv, '--expires-at', null)
  const outPath = parseFlag(argv, '--out', null)

  const created = generateCreateUserSql({ displayName: name, role, label, expiresAt })

  if (outPath) {
    const resolvedOut = resolve(outPath)
    mkdirSync(dirname(resolvedOut), { recursive: true })
    writeFileSync(resolvedOut, created.sql, 'utf8')
    console.error(`已写入 D1 引导 SQL：${resolvedOut}（仅含 SHA-256 哈希，不含明文邀请码）`)
  } else {
    process.stdout.write(created.sql)
  }

  console.error('D1 用户引导凭据已生成：')
  console.error(`  用户 ID：${created.user.id}`)
  console.error(`  显示名：${created.user.displayName}`)
  console.error(`  角色：${created.user.role}`)
  console.error(`  邀请码：${created.inviteCode}`)
  console.error('邀请码只显示这一次且未写入 SQL 文件；请立即保存，并在 D1 执行该 SQL 后登录。')
}
