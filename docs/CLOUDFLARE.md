# 部署：Cloudflare Workers / Pages + D1 + R2

> **产品名称澄清**：Cloudflare 的对象存储服务真实名称为 **Cloudflare R2**（Cloudflare 不存在名为 “S2” 的产品）。本文档与代码统一面向 **Cloudflare Workers / Pages + D1 + R2**；各项免费额度请以 Cloudflare 官方实时文档为准。

本项目采用**双运行时、零第三方运行时依赖**架构：

- **本地 / VPS 运行时（保留）**：Node.js 22.13+ / 24 内置 `node:http` + `node:sqlite`（详见 [DEPLOY.md](DEPLOY.md)）。
- **Cloudflare 运行时（新增）**：纯 Web Standard ESM + Web Crypto（`crypto.subtle` / `crypto.getRandomValues` / `crypto.randomUUID`）+ **D1** + **R2**（`R2` 为可选绑定，未配置时自动降级跳过 R2 备份与 R2 缓存），零 `node:*` 导入，无需 `nodejs_compat`。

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
              ▼ 共享核心 backend/src/cloudflare.mjs -> app.mjs / repository-core.mjs / community-core.mjs / wechat.mjs
              ├── D1 绑定 env.DB（database/d1/0001_init.sql，23 张 v2 表 + 2 个视图）
              └── R2 绑定 env.R2（可选，私有桶，绝不开启公开访问）
                    ├── backups/szms-<UTC>.json   23 表逻辑 JSON 备份（单批事务一致快照 + SHA-256）
                    └── map-cache/<sha256>.json   百度地图解析结果持久化缓存
```

---

## R2 私有存储约定（可选绑定）

> **安全要求**：`szms-r2` 必须保持**私有**，**不要**开启 `r2.dev` 公开域名或绑定公开自定义域名。如果账号尚未开通 R2，可移除 `wrangler.jsonc` 中的 `r2_buckets` 块，站点、D1、API 与地图跳转（退回内存缓存）均正常运行。

| 前缀 | 用途 | 写入方 | 清理策略 |
| --- | --- | --- | --- |
| `backups/` | D1 23 张表逻辑 JSON 备份（常规规模单次 `batch()` 事务一致快照，超大单表自动退回分页并在元数据 `consistency` 字段标明） | Worker Cron `0 3 * * *` / 管理员 `POST /api/admin/backups` | 超过 `SZMS_BACKUP_KEEP_DAYS`（默认 30 天）自动清理 |
| `map-cache/` | `/go/map/:id` 百度移动搜索首条解析坐标（BD09MC） | Worker / Pages Function（经 `ctx.waitUntil` 异步写入） | 读取时按 `expiresAt`（默认 30 天）判定过期 |

---

## 方案 A（推荐）：Cloudflare Workers + Static Assets + D1 + R2

### 1. 创建 D1 数据库与私有 R2 桶（可选）

```bash
wrangler d1 create szms-db
wrangler r2 bucket create szms-r2   # 可选；未开通 R2 时可跳过并移除 wrangler.jsonc 中 r2_buckets
```

将输出的 `database_id` 填入项目根目录 [wrangler.jsonc](../wrangler.jsonc) 的 `d1_databases[0].database_id`。

### 2. 应用 D1 Schema 迁移

```bash
wrangler d1 migrations apply szms-db --remote
```

### 3. 首次同步腾讯文档到 D1

```bash
# 1) 拉取最新腾讯文档快照到本地 database/source/sheet-data.json（已在 .gitignore 中）
pnpm fetch:sheet

# 2) 生成 D1 幂等同步 SQL（无 BEGIN/COMMIT/PRAGMA，单条 < 80KB，保留社区数据）
pnpm d1:export

# 3) 导入远端 D1
wrangler d1 execute szms-db --remote --file=database/data/d1-sync.sql
```

### 4. 初始化首位管理员账号

```bash
# 明文邀请码仅输出到 stderr 显示一次，生成的 SQL 文件只含 SHA-256 哈希
pnpm d1:create-user -- --name 管理员 --role admin --label 初始管理员 > /tmp/szms-init-admin.sql
wrangler d1 execute szms-db --remote --file=/tmp/szms-init-admin.sql
rm -f /tmp/szms-init-admin.sql
```

### 5. 本地预览与上线部署

```bash
wrangler d1 migrations apply szms-db --local
wrangler d1 execute szms-db --local --file=database/data/d1-sync.sql
wrangler dev

# 正式部署 Workers
wrangler deploy
```

> **线上自定义命名提示**：仓库内置 [wrangler.jsonc](../wrangler.jsonc) 使用通用示例名 `shenzhen-fenjue` 与占位 `database_id`；如部署独立预发或测试站（如 `shenzhen-fenjue-staging`），请在仓库外临时目录或独立本地配置中覆盖 `name` 与真实 `database_id`，切勿将账号私有资源 ID 提交到公开仓库。

---

## 方案 B：Cloudflare Pages + Pages Functions

1. **构建配置**：Framework preset `None`，Build command 留空，Build output directory `frontend`。
2. **Functions 路由**：内置 `functions/api/[[path]].js` 与 `functions/go/map/[id].js`；静态头由 `frontend/_headers` 提供，缺失静态资源由 `frontend/src/404.html` / `frontend/assets/404.html` 返回 404，不放根 `404.html` 与 `_redirects`。
3. **绑定配置**：D1 `DB -> szms-db`，可选 R2 `R2 -> szms-r2`。
4. **定时任务差异**：Pages Functions 不支持 `scheduled` Cron Triggers；D1 备份请使用管理员 `POST /api/admin/backups`、独立 Cron Worker 或本地 `pnpm d1:backup`。

---

## R2 逻辑备份与离线恢复

- `GET /api/admin/backups`（仅 `admin`）：列出 `backups/szms-*.json` 及其 `customMetadata`（无 R2 时返回 `{ configured: false, backups: [] }`）。
- `POST /api/admin/backups`（仅 `admin` + `X-SZMS-CSRF: 1`）：立即写入 23 表逻辑备份并按 `SZMS_BACKUP_KEEP_DAYS` 清理过期备份。
- `GET /api/admin/backups/:name`（仅 `admin`）：下载备份 JSON（白名单正则防路径穿越）。

```bash
# 校验下载的 R2 备份 JSON（23 表行数与 tablesSha256）
pnpm d1:backup -- verify --in /path/to/szms-20261230T030000000Z.json

# 生成可导入 D1 的无事务恢复 SQL（含 shops.merged_into 二阶段处理）
pnpm d1:backup -- to-sql --in /path/to/szms-20261230T030000000Z.json --out /tmp/d1-restore.sql
wrangler d1 execute szms-db --remote --file=/tmp/d1-restore.sql
rm -f /tmp/d1-restore.sql
```
