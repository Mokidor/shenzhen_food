# 部署：Cloudflare Workers / Pages + D1 + R2

> **产品名称澄清**：Cloudflare 的对象存储服务真实名称为 **Cloudflare R2**（Cloudflare 不存在名为 “S2” 的产品）。本文档与代码统一面向 **Cloudflare Workers / Pages + D1 + R2**；各项免费额度请以 Cloudflare 官方实时文档为准。

本项目采用**双运行时、零第三方运行时依赖**架构：

- **本地 / VPS 运行时（保留）**：Node.js 22.13+ / 24 内置 `node:http` + `node:sqlite`（详见 [DEPLOY.md](DEPLOY.md)）。
- **Cloudflare 运行时（新增）**：纯 Web Standard ESM + Web Crypto（`crypto.subtle` / `crypto.getRandomValues` / `crypto.randomUUID`）+ **D1** + **R2**（`R2` 为可选绑定，未配置时自动降级跳过 R2 备份与 R2 缓存），零 `node:*` 导入，无需 `nodejs_compat`。

---

## 与原单运行时规则的变更说明

1. **新增 Cloudflare D1 / R2 双运行时**：原有 `node:sqlite` + 本地 `database/data/szms.sqlite`（含 ETag/304 与 `PRAGMA data_version` 读缓存）完整保留；Cloudflare 模式改用异步 `DbAdapter`（[backend/src/db-adapter.mjs](../backend/src/db-adapter.mjs)）对接 D1，不发 `PRAGMA`/`VACUUM`/`BEGIN`，依赖 D1 原子 `batch()`、CAS 守卫与 R2 逻辑 JSON 备份。
2. **保留上游 `d038e1e` 全部能力并开放游客打卡与推荐评价**：
   - 完整保留按推荐投票（`POST /api/recommendations/:id/vote`、`recommendation_votes` + `legacy_shop_votes`）、店铺文字评价（`shop_reviews`，登录用户可用）、原表追评分拣（`source_reviews`）、微信双通道 OAuth（`backend/src/wechat.mjs` 纯 Web 实现）、官方服务端 `/api/random` + 懒加载 `randomPicker.js`、审核员与管理员均可自审、`BRAND_ALIASES` 品牌合并与 `TIP_NAME_CORRECTIONS`；
   - 新增匿名游客免登录**按推荐投「夯/拉」**（`guest_recommendation_votes`）与**独立整店「打卡」**（`POST /api/shops/:id/checkin` + `shop_checkins`，登录用户与游客均可用；黑榜-only 仍返回 404）；
   - **反馈口径**：单条推荐维持 `夯 = 原表点赞 + 原表夯 + 网站夯`、`拉 = 原表拉 + 网站拉`；整店总计为 `打卡 = 夯 + 拉 + 网站打卡`（「网站打卡」为独立「去过打卡」计数，与单菜夯/拉独立统计并已在界面注明）；
   - **游客防刷与限流**：`szms_guest` Cookie 采用 Web Crypto **HMAC-SHA256 签名**（`v1.<32B>.<hmac>`，数据库只存 `SHA-256` 哈希，伪造 Cookie 拒认）；内置每 IP 内存滑动窗口限流（默认每 IP 10 分钟最多签发 3 个新游客标识、每分钟最多 20 次游客写请求，超限返回 `429 rate_limited` 且 **0 次 D1 写入**）；支持可选服务端 Cloudflare Turnstile 校验（`SZMS_TURNSTILE_SECRET_KEY`）。
     > **生产限流建议**：单 Worker isolate 内存限流无法跨全球 PoP 共享。生产部署建议务必设置强随机 Secret `SZMS_GUEST_SECRET`，并在 Cloudflare Dashboard 为 `/api/recommendations/*/vote` 与 `/api/shops/*/checkin` 配置 **WAF Rate Limiting 规则**（或按需开启 Turnstile；开启前端 Turnstile 小部件时需在 CSP `script-src` 中放行 `https://challenges.cloudflare.com`）。
3. **独立「区域分布」标签页 `/districts`**：首页保留原有 Hero、检索入口与官方懒加载「今天吃什么」，同时新增独立动态懒加载路由 `/districts` 展示基于 `/api/meta` 实时数据的深圳 10 个行政区分布块与拓展区（不破坏 90KB 首屏性能预算）。
4. **支持腾讯文档更新后自动增量同步**：腾讯文档无官方 Webhook 推送机制，采用**定时轮询 + 跨 locale 码点稳定的规范化 SHA-256 哈希比对（`app_meta.source_content_hash`）+ 精准增量 Diff**。无变更时严格 **0 次 D1 写入**；有变更时第 0 句执行原子 CAS 守卫防并发覆盖，`sort_order` 写绝对值，自动复活重现的 `hidden` 源店铺（仅保留 `merged` 状态），拦截大面积异常隐藏，并清理源表已删除的 `app_meta` 键。

---

## 架构拓扑

```text
浏览器
  │ HTTPS
  ▼
Cloudflare Edge
  ├── 静态资源与 SPA 壳
  │     ├── Workers 模式：Static Assets（wrangler.jsonc -> assets.directory = "./frontend", not_found_handling = "none"）
  │     │     · 已存在静态文件边缘直出（0 Worker 调用 + 自动应用 frontend/_headers）
  │     │     · 未命中路径回落 worker/index.mjs：带扩展名缺失资源与控制文件严返 404；无扩展名 SPA 路由回落 / (index.html) 补 CSP 返回 200
  │     └── Pages 模式：Pages 静态输出目录（frontend/ + frontend/_headers + src/assets 404.html）
  └── 动态路由（/api、/api/*、/go/map/:id）
        ├── Workers 入口：worker/index.mjs（fetch + scheduled Cron Trigger）
        └── Pages Functions 入口：functions/api/[[path]].js 与 functions/go/map/[id].js
              │
              ▼ 共享核心 backend/src/cloudflare.mjs -> app.mjs / repository-core.mjs / community-core.mjs / sheet-sync.mjs / rate-limit.mjs / wechat.mjs
              ├── D1 绑定 env.DB（database/d1/0001_init.sql，25 张 v2 表 + 2 个视图）
              └── R2 绑定 env.R2（可选，私有桶，绝不开启公开访问）
                    ├── backups/szms-<UTC>.json   25 表逻辑 JSON 备份（单批事务一致快照 + SHA-256）
                    ├── map-cache/<sha256>.json   百度地图解析结果持久化缓存
                    └── snapshots/                腾讯文档快照归档与 latest-meta.json 状态
```

---

## R2 私有存储约定（可选绑定）

> **安全要求**：`szms-r2` 必须保持**私有**，**不要**开启 `r2.dev` 公开域名或绑定公开自定义域名。如果账号尚未开通 R2 或 API Token 未授 R2 权限，可移除 `wrangler.jsonc` 中的 `r2_buckets` 块，站点、D1、API、地图跳转（退回内存缓存）与自动同步均正常运行。

| 前缀 | 用途 | 写入方 | 清理策略 |
| --- | --- | --- | --- |
| `backups/` | D1 25 张表逻辑 JSON 备份（常规规模单次 `batch()` 事务一致快照，超大单表自动退回分页并在元数据 `consistency` 字段标明） | Worker Cron `0 3 * * *` / 管理员 `POST /api/admin/backups` | 超过 `SZMS_BACKUP_KEEP_DAYS`（默认 30 天）自动清理 |
| `map-cache/` | `/go/map/:id` 百度移动搜索首条解析坐标（BD09MC） | Worker / Pages Function（经 `ctx.waitUntil` 异步写入） | 读取时按 `expiresAt`（默认 30 天）判定过期 |
| `snapshots/` | 腾讯文档自动同步快照与 `latest-meta.json` 状态元数据 | GitHub Actions / Worker Cron / 管理员 `POST /api/admin/sync` | 按需人工/生命周期管理 |

---

## 方案 A（推荐）：Cloudflare Workers + Static Assets + D1 + R2

### 1. 创建 D1 数据库与私有 R2 桶（可选）

```bash
wrangler d1 create szms-db
wrangler r2 bucket create szms-r2   # 可选；未开通 R2 时可跳过并移除 wrangler.jsonc 中 r2_buckets
```

将输出的 `database_id` 填入项目根目录 [wrangler.jsonc](../wrangler.jsonc) 的 `d1_databases[0].database_id`。

### 2. 配置生产 Secret（强烈建议）

```bash
# 为游客 szms_guest Cookie 设置强随机 HMAC 签名秘钥（不会写入数据库或备份）
wrangler secret put SZMS_GUEST_SECRET

# 可选：若启用微信登录或 Turnstile，通过 secret 注入（绝不写入 wrangler.jsonc）
# wrangler secret put SZMS_WECHAT_SERVICE_APP_SECRET
# wrangler secret put SZMS_WECHAT_WEBSITE_APP_SECRET
# wrangler secret put SZMS_TURNSTILE_SECRET_KEY
```

### 3. 应用 D1 Schema 迁移（或升级已有旧试点 D1 库）

- **全新 D1 库**：

```bash
wrangler d1 migrations apply szms-db --remote
```

- **已有旧版 D1 试点库升级**（无损升级到 25 表结构并保留既有账号/数据）：

```bash
pnpm d1:upgrade -- --out /tmp/d1-upgrade.sql
wrangler d1 execute szms-db --remote --file=/tmp/d1-upgrade.sql
rm -f /tmp/d1-upgrade.sql
```

### 4. 首次同步腾讯文档到 D1

```bash
# 1) 拉取最新腾讯文档快照到本地 database/source/sheet-data.json（已在 .gitignore 中）
pnpm fetch:sheet

# 2) 生成 D1 幂等增量同步 SQL（无 BEGIN/COMMIT/PRAGMA，单条 < 80KB，先主店后品牌别名存根，保留社区/游客数据）
pnpm d1:export

# 3) 导入远端 D1
wrangler d1 execute szms-db --remote --file=database/data/d1-sync.sql
```

### 5. 初始化首位管理员账号

```bash
# 明文邀请码仅输出到 stderr 显示一次，生成的 SQL 文件只含 SHA-256 哈希
pnpm d1:create-user -- --name 管理员 --role admin --label 初始管理员 > /tmp/szms-init-admin.sql
wrangler d1 execute szms-db --remote --file=/tmp/szms-init-admin.sql
rm -f /tmp/szms-init-admin.sql
```

### 6. 本地预览与上线部署

```bash
wrangler d1 migrations apply szms-db --local
wrangler d1 execute szms-db --local --file=database/data/d1-sync.sql
wrangler dev

# 正式部署 Workers
wrangler deploy
```

> **线上自定义命名提示**：仓库内置 [wrangler.jsonc](../wrangler.jsonc) 使用通用示例名 `shenzhen-fenjue` 与占位 `database_id`；如部署独立预发或测试站（如 `shenzhen-fenjue-staging`），请在仓库外临时目录或独立本地配置中覆盖 `name` 与真实 `database_id`，切勿将账号私有资源 ID 提交到公开仓库。

---

## 腾讯文档自动更新同步（4 种通道与真实资源限制）

> **诚实说明（CPU 与推送限制）**：
> 1. 腾讯文档没有官方 Webhook 推送机制，所有自动更新均基于**定时轮询 + 内容规范化 SHA-256 哈希检测**（未变时 0 写库）。
> 2. **Cloudflare Workers 免费层限制**：免费层单次请求仅 **10ms CPU 时间**，而解压并归一化腾讯文档 20 个子表实测约需 **70–80ms+ CPU**，因此 **Workers 免费层无法直接通过 Worker Cron 完成 20 子表在线同步**（会在写库前因 CPU 超限中止，不留脏数据）。**免费层请务必使用下方的通道 1（GitHub Actions）**；Workers Cron 仅适用于 **Workers Paid 付费计划**。
> 3. **禁止同时开启 GitHub Actions 与 Worker Cron**；`wrangler.jsonc` 默认 `SZMS_AUTO_SYNC = "0"` 且仅保留每日 R2 备份 Cron（`"0 3 * * *"`），同时避免占用 Free 账号 5 条 Cron 配额。

### 通道 1（Cloudflare 免费层 & Pages 首选）：GitHub Actions 同步（启用 Cloudflare 时添加）

仓库当前暂未包含 `.github/workflows/sync-sheet.yml`，因此不会自动同步；启用 Cloudflare 时再添加该工作流。建议添加后先只保留 `workflow_dispatch` 与 `force` 手动触发，确认无误后再恢复 `schedule` 的 `0 */6 * * *`。工作流应做最小权限加固（`TENCENT_DOCS_COOKIE` 仅注入 fetch 步骤、`CLOUDFLARE_*` 仅注入 Cloudflare 步骤、固定 `wrangler@4.177.0` 与 Action commit SHA）：

1. 在 GitHub 仓库 **Settings → Secrets and variables → Actions** 配置：
   - **Secrets**：`CLOUDFLARE_API_TOKEN`（D1 编辑权限；如需归档再加 R2）、`CLOUDFLARE_ACCOUNT_ID`，可选 `TENCENT_DOCS_COOKIE`；
   - **Variables**：`D1_DATABASE_NAME`（默认 `szms-db`）、`SZMS_SYNC_DOC_ID`（默认 `DR1h3c3drWVZIUkN3`）、可选 `R2_BUCKET_NAME`。
2. 工作流先比对远端 D1 `app_meta.source_content_hash`，未变更时直接退出（0 写库），变更时运行 `export-d1.mjs` + `wrangler d1 execute --remote`。

### 通道 2（Workers Paid 付费计划可选）：Cloudflare Workers Cron Trigger

在 Workers Paid 计划下（且停用 GitHub Actions 定时触发时），可在 `wrangler.jsonc` 的 `triggers.crons` 中追加 `"0 */6 * * *"` 并将 `SZMS_AUTO_SYNC` 设为 `"1"`。增量同步写预算严格控制在 `<= 37` 条写语句（含 CAS 守卫与 `app_meta`，总查询 `<= 50`）；若单次变更过大超预算，会中止并返回 `422 sync_batch_too_large`（0 部分写入），提示改用 GitHub Actions 或本地 `pnpm d1:export`。

### 通道 3：管理员后台一键检查与同步（API & `/workspace`）

管理员在 `/workspace` 的「腾讯文档自动同步」懒加载卡片（仅 `admin` 加载与可见）可手动触发，或调用：

- `GET /api/admin/sync`（仅 `admin`）：返回最近同步状态、短哈希、配置能力（不泄露 Cookie）。
- `POST /api/admin/sync`（仅 `admin` + `X-SZMS-CSRF: 1`）：支持空 body、`{ force: true }` 或上传 `{ snapshot: {...} }`；并发返 `409 sync_in_progress`，CAS 冲突返 `409 sync_conflict`，大面积隐藏拦截返 `422 sync_mass_hide_blocked`，超预算返 `422 sync_batch_too_large`。

### 通道 4：Node / Docker Compose 自建服务定时自动同步（默认关闭）

Node 服务支持 `SZMS_SYNC_INTERVAL_HOURS`（默认 `0` 关闭，需运维在 `.env` 显式设为如 `6` 开启）：检测到内容变化时，先自动调用 `backupDatabase()` 备份 SQLite 再增量同步。

---

## 方案 B：Cloudflare Pages + Pages Functions

1. **构建配置**：Framework preset `None`，Build command 留空，Build output directory `frontend`。
2. **Functions 路由**：内置 `functions/api/[[path]].js` 与 `functions/go/map/[id].js`；静态头由 `frontend/_headers` 提供，缺失静态资源由 `frontend/src/404.html` / `frontend/assets/404.html` 返回 404，不放根 `404.html` 与 `_redirects`。
3. **绑定配置**：D1 `DB -> szms-db`，可选 R2 `R2 -> szms-r2`，Secret `SZMS_GUEST_SECRET`。
4. **定时任务差异**：Pages Functions 不支持 `scheduled` Cron Triggers；启用 Cloudflare 自动同步时再按通道 1 添加 GitHub Actions 工作流，当前仓库暂未包含。D1 备份请使用管理员 `POST /api/admin/backups`、独立 Cron Worker 或本地 `pnpm d1:backup`。

---

## R2 逻辑备份与离线恢复

- `GET /api/admin/backups`（仅 `admin`）：列出 `backups/szms-*.json` 及其 `customMetadata`（无 R2 时返回 `{ configured: false, backups: [] }`）。
- `POST /api/admin/backups`（仅 `admin` + `X-SZMS-CSRF: 1`）：立即写入 25 表逻辑备份并按 `SZMS_BACKUP_KEEP_DAYS` 清理过期备份。
- `GET /api/admin/backups/:name`（仅 `admin`）：下载备份 JSON（白名单正则防路径穿越）。

```bash
# 校验下载的 R2 备份 JSON（25 表行数与 tablesSha256）
pnpm d1:backup -- verify --in /path/to/szms-20261230T030000000Z.json

# 生成可导入 D1 的无事务恢复 SQL（含 shops.merged_into 二阶段处理）
pnpm d1:backup -- to-sql --in /path/to/szms-20261230T030000000Z.json --out /tmp/d1-restore.sql
wrangler d1 execute szms-db --remote --file=/tmp/d1-restore.sql
rm -f /tmp/d1-restore.sql
```
