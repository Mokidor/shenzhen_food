/**
 * Generate Cloudflare D1-safe upgrade SQL (ZERO PRAGMA/BEGIN/COMMIT) to migrate
 * an existing D1 database to the Route 2 schema (upstream d038e1e + guest
 * per-recommendation votes + shop check-ins) without losing users, invite_codes,
 * sessions, submissions, shops, recommendations, or reports.
 *
 * Modes (`--from`):
 *   - `pre-d038e1e` (default): upgrades an earlier 19-table Cloudflare D1
 *     database that has legacy `votes` and `guest_votes` tables, migrating
 *     single-recommendation votes into `recommendation_votes` /
 *     `guest_recommendation_votes`, multi-recommendation votes into
 *     `legacy_shop_votes`, dropping `votes` / `guest_votes`, adding all
 *     upstream `d038e1e` tables (`auth_identities`, `oauth_states`,
 *     `shop_reviews`, `source_commenter_accounts`, `source_reviews`), and
 *     rebuilding `shop_stats`.
 *   - `upstream-d038e1e`: additive-only upgrade for a DB already at upstream
 *     `d038e1e`, creating `guest_recommendation_votes` and `shop_checkins`,
 *     adding covering indexes, and rebuilding `shop_stats`.
 *
 * Usage:
 *   node database/scripts/d1-upgrade-sql.mjs --from pre-d038e1e --out /tmp/upgrade.sql
 *   npx wrangler d1 execute <DB_NAME> --remote --file=/tmp/upgrade.sql
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { hasFlag, parseFlag } from '../lib/cli-args.mjs'
import { assertD1StatementSafe } from '../lib/sql-format.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const D1_INIT_PATH = resolve(HERE, '../d1/0001_init.sql')

function extractShopStatsD1View() {
  const initSql = readFileSync(D1_INIT_PATH, 'utf8')
  const match = initSql.match(/CREATE VIEW IF NOT EXISTS shop_stats[\s\S]*?;(?:\r?\n|$)/)
  if (!match) throw new Error('database/d1/0001_init.sql 中找不到 shop_stats 视图定义')
  return match[0].trim()
}

/**
 * Generate D1-safe upgrade SQL statements.
 * @param {{ from?: 'pre-d038e1e' | 'upstream-d038e1e', outPath?: string | null }} [options]
 */
export function generateD1UpgradeSql(options = {}) {
  const from = options.from ?? 'pre-d038e1e'
  if (from !== 'pre-d038e1e' && from !== 'upstream-d038e1e') {
    throw new Error(`不支持的 --from 模式：${from}（仅支持 pre-d038e1e 或 upstream-d038e1e）`)
  }

  const statements = []
  const push = (sql) => statements.push(assertD1StatementSafe(sql.replace(/\s+/g, ' ').trim()))

  // 1. Ensure all new/upstream tables and indexes exist (100% idempotent IF NOT EXISTS).
  push(`CREATE TABLE IF NOT EXISTS auth_identities (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL DEFAULT 'wechat' CHECK (provider IN ('wechat')),
    channel TEXT NOT NULL CHECK (channel IN ('service_account', 'website_app')),
    app_id TEXT NOT NULL,
    openid TEXT NOT NULL,
    unionid TEXT,
    nickname TEXT,
    avatar_url TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_login_at TEXT,
    UNIQUE (provider, app_id, openid),
    UNIQUE (user_id, channel)
  );`)
  push('CREATE INDEX IF NOT EXISTS idx_auth_identities_user ON auth_identities(user_id);')
  push('CREATE INDEX IF NOT EXISTS idx_auth_identities_unionid ON auth_identities(provider, unionid);')

  push(`CREATE TABLE IF NOT EXISTS oauth_states (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'wechat' CHECK (provider IN ('wechat')),
    channel TEXT NOT NULL CHECK (channel IN ('service_account', 'website_app')),
    mode TEXT NOT NULL CHECK (mode IN ('login', 'bind')),
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    invite_id TEXT REFERENCES invite_codes(id) ON DELETE SET NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`)
  push('CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON oauth_states(expires_at);')

  push(`CREATE TABLE IF NOT EXISTS recommendation_votes (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recommendation_id TEXT NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
    value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, recommendation_id)
  );`)
  push('CREATE INDEX IF NOT EXISTS idx_recommendation_votes_recommendation ON recommendation_votes(recommendation_id);')
  push('CREATE INDEX IF NOT EXISTS idx_recommendation_votes_rec_value ON recommendation_votes(recommendation_id, value);')

  push(`CREATE TABLE IF NOT EXISTS guest_recommendation_votes (
    guest_hash TEXT NOT NULL,
    recommendation_id TEXT NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
    value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (guest_hash, recommendation_id)
  );`)
  push('CREATE INDEX IF NOT EXISTS idx_guest_recommendation_votes_rec ON guest_recommendation_votes(recommendation_id, value);')

  push(`CREATE TABLE IF NOT EXISTS legacy_shop_votes (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, shop_id)
  );`)
  push('CREATE INDEX IF NOT EXISTS idx_legacy_shop_votes_shop ON legacy_shop_votes(shop_id);')
  push('CREATE INDEX IF NOT EXISTS idx_legacy_shop_votes_shop_value ON legacy_shop_votes(shop_id, value);')

  push(`CREATE TABLE IF NOT EXISTS shop_checkins (
    actor_key TEXT NOT NULL,
    shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (actor_key, shop_id),
    CHECK ((user_id IS NOT NULL AND actor_key = 'user:' || user_id)
        OR (user_id IS NULL AND SUBSTR(actor_key, 1, 6) = 'guest:' AND LENGTH(actor_key) > 6))
  );`)
  push('CREATE INDEX IF NOT EXISTS idx_shop_checkins_shop ON shop_checkins(shop_id);')
  push('CREATE INDEX IF NOT EXISTS idx_shop_checkins_user ON shop_checkins(user_id);')

  push(`CREATE TABLE IF NOT EXISTS shop_reviews (
    id TEXT PRIMARY KEY,
    shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content TEXT NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 1000),
    status TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'hidden')),
    hidden_at TEXT,
    hidden_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, shop_id)
  );`)
  push('CREATE INDEX IF NOT EXISTS idx_shop_reviews_shop ON shop_reviews(shop_id, status, updated_at);')
  push('CREATE INDEX IF NOT EXISTS idx_shop_reviews_user ON shop_reviews(user_id);')

  push(`CREATE TABLE IF NOT EXISTS source_commenter_accounts (
    normalized_name TEXT PRIMARY KEY,
    author_name TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`)
  push('CREATE INDEX IF NOT EXISTS idx_source_commenter_accounts_user ON source_commenter_accounts(user_id);')

  push(`CREATE TABLE IF NOT EXISTS source_reviews (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    recommendation_id TEXT REFERENCES recommendations(id) ON DELETE SET NULL,
    author_name TEXT NOT NULL,
    content TEXT NOT NULL,
    source_tab TEXT,
    source_row INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`)
  push('CREATE INDEX IF NOT EXISTS idx_source_reviews_shop ON source_reviews(shop_id);')
  push('CREATE INDEX IF NOT EXISTS idx_source_reviews_recommendation ON source_reviews(recommendation_id);')
  push('CREATE INDEX IF NOT EXISTS idx_source_reviews_user ON source_reviews(user_id);')
  push('CREATE INDEX IF NOT EXISTS idx_submissions_submitter_status ON submissions(submitter_user_id, status);')

  // 2. Migrate and retire pre-d038e1e shop-level `votes` and `guest_votes`.
  if (from === 'pre-d038e1e') {
    push(`INSERT OR IGNORE INTO recommendation_votes (user_id, recommendation_id, value, created_at)
      SELECT v.user_id, r.id, CASE WHEN v.value = -1 THEN -1 ELSE 1 END, COALESCE(v.created_at, CURRENT_TIMESTAMP)
      FROM votes v
      JOIN recommendations r ON r.shop_id = v.shop_id AND r.status = 'published'
      WHERE (SELECT COUNT(*) FROM recommendations r2 WHERE r2.shop_id = v.shop_id AND r2.status = 'published') = 1;`)
    push(`INSERT OR IGNORE INTO legacy_shop_votes (user_id, shop_id, value, created_at)
      SELECT v.user_id, v.shop_id, CASE WHEN v.value = -1 THEN -1 ELSE 1 END, COALESCE(v.created_at, CURRENT_TIMESTAMP)
      FROM votes v
      WHERE (SELECT COUNT(*) FROM recommendations r2 WHERE r2.shop_id = v.shop_id AND r2.status = 'published') <> 1;`)
    push(`INSERT OR IGNORE INTO guest_recommendation_votes (guest_hash, recommendation_id, value, created_at)
      SELECT gv.guest_hash, r.id, CASE WHEN gv.value = -1 THEN -1 ELSE 1 END, COALESCE(gv.created_at, CURRENT_TIMESTAMP)
      FROM guest_votes gv
      JOIN recommendations r ON r.shop_id = gv.shop_id AND r.status = 'published'
      WHERE (SELECT COUNT(*) FROM recommendations r2 WHERE r2.shop_id = gv.shop_id AND r2.status = 'published') = 1;`)
    push('DROP TABLE IF EXISTS votes;')
    push('DROP TABLE IF EXISTS guest_votes;')
  }

  // 3. Ensure status-scoped partial unique indexes and rebuild `shop_stats`.
  push('DROP INDEX IF EXISTS ux_recommendations_sheet_row;')
  push("CREATE UNIQUE INDEX IF NOT EXISTS ux_recommendations_sheet_row ON recommendations(source_tab, source_row) WHERE origin = 'sheet' AND status = 'published';")
  push('DROP INDEX IF EXISTS ux_reports_sheet_row;')
  push("CREATE UNIQUE INDEX IF NOT EXISTS ux_reports_sheet_row ON reports(source_tab, source_row) WHERE origin = 'sheet' AND status = 'published';")
  push('DROP VIEW IF EXISTS shop_stats;')
  push(extractShopStatsD1View())

  const header = [
    `-- szms Cloudflare D1 upgrade SQL (from: ${from} -> Route 2 / upstream d038e1e + guest recommendation votes + shop check-ins)`,
    '-- Preserves users, invite_codes, sessions, submissions, shops, recommendations, and reports.',
    '-- Apply with: npx wrangler d1 execute <DB_NAME> --remote --file=<this-file>',
  ]
  const sql = `${header.join('\n')}\n${statements.join('\n')}\n`

  if (options.outPath) {
    const resolvedOut = resolve(options.outPath)
    mkdirSync(dirname(resolvedOut), { recursive: true })
    writeFileSync(resolvedOut, sql, 'utf8')
  }

  return {
    from,
    sql,
    statements,
    statementCount: statements.length,
    outPath: options.outPath ? resolve(options.outPath) : null,
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const argv = process.argv.slice(2)
  const from = parseFlag(argv, '--from', 'pre-d038e1e')
  const toStdout = hasFlag(argv, '--stdout')
  const outPath = toStdout ? null : parseFlag(argv, '--out', null)
  const result = generateD1UpgradeSql({ from, outPath })
  if (!outPath) {
    process.stdout.write(result.sql)
  } else {
    console.log(`已生成 D1 升级 SQL（from=${result.from}，${result.statementCount} 条语句）：${result.outPath}`)
  }
}
