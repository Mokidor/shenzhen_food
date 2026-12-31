# backend/

双运行时零第三方依赖后端（兼容 Node.js 22.13+/24 与 Cloudflare Workers/Pages + D1/R2）：

- **纯 Web Standard 核心（零 `node:*` 导入，Workers / Pages / Node 共用）**：
  - `src/crypto.mjs`：Web Crypto（SHA-256、随机 Token、UUID、HMAC-SHA256 游客 Cookie 签发/验签）。
  - `src/rate-limit.mjs`：有界内存每 IP 滑动窗口防刷限流与可选 Cloudflare Turnstile 校验（触发 429 时 0 次写库）。
  - `src/db-adapter.mjs`：Cloudflare D1 统一异步适配层（自动把 `undefined` 规范为 `null`）。
  - `src/repository-sql.mjs`、`src/repository-core.mjs`：v2 异步只读查询（按推荐投票汇总、`/api/random`、多推荐匹配、`merged_into` 链、文字评价与原表追评、D1 参数分片、Node 侧 `PRAGMA data_version` 读缓存失效）。
  - `src/community-shared.mjs`、`src/community-core.mjs`：账号会话、微信双通道 OAuth、备用/重置登录码、角色修改、文字评价、投稿审核（D1 `batch()` 条件更新防双审，审核员与管理员均可自审）、登录与签名游客按推荐夯/拉评价与整店打卡。
  - `src/wechat.mjs`：微信服务号与网站应用双通道 OAuth 纯 Web 客户端。
  - `src/baidu-map.mjs`：百度移动搜索解析、有界 TTL 内存缓存与可选 R2 持久缓存（无跨请求 Promise 共享）。
  - `src/r2-backup.mjs`：25 表逻辑 JSON 备份（常规规模单次 `batch()` 事务一致快照）、SHA-256 自检、`include: ['customMetadata']` 列出与保留期清理。
  - `src/sheet-sync.mjs`：腾讯文档内容哈希增量自动同步引擎（0 写库未变更检测、首位原子 CAS 守卫防并发、绝对 `sort_order`、`hidden` 源店复活、大面积隐藏保护、已删 `app_meta` 清理、D1 写预算 `<= 37`）。
  - `src/app.mjs`、`src/cloudflare.mjs`：统一 Fetch API 路由（`/api/*`、`/go/map/:id`）与 Workers/Pages 适配（`not_found_handling: "none"` 缺失资源严格 404 + `/` SPA 回退）。
- **Node 兼容层（本地开发与 Docker Compose）**：
  - `src/node-sqlite-adapter.mjs`：`node:sqlite` 异步适配器（含 `PRAGMA data_version` 钩子与语句缓存）。
  - `src/repository.mjs`、`src/community.mjs`：保留同步导出以兼容既有脚本与测试，同时重导出异步工厂。
  - `src/server.mjs`：Node HTTP 服务，启动时校验 25 表与 `shop_stats` schema，提供 ETag/Last-Modified/304 静态托管、定时本地备份与可选定时自动同步。
- **测试**：
  - `test/api.test.mjs`、`test/community.test.mjs`：Node 服务 API、按推荐投票、游客打卡/防刷、文字评价、微信 OAuth 与缓存失效测试。
  - `test/cloudflare.test.mjs`：Workers + Pages Functions + 严格 Mock D1 + Mock R2 + 自动同步 CAS/复活/预算/旧库校验端到端测试。

```bash
pnpm build:db
node backend/src/server.mjs
# 默认 http://127.0.0.1:43118
```

部署说明见 [docs/DEPLOY.md](../docs/DEPLOY.md) 与 [docs/CLOUDFLARE.md](../docs/CLOUDFLARE.md)。
