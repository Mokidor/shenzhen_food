# 项目规则

动手前先读本文件。项目现有规则与用户当次要求冲突时，以用户当次要求为准，并把冲突说清楚。

## 职责与数据流

- `database/source/sheet-data.json` 是唯一原始输入；`database/data/szms.sqlite` 是从它生成的 v2 运行库（25 张表 + 2 个视图），**不手改数据库**。`database/data/shenzhen-food.sqlite` 是保留的 v1 legacy 构建产物。
- 变更数据口径时：先改快照、`database/scripts/build-db.mjs`（归一化）、`database/scripts/build-v2.mjs`（店铺/推荐/报告投影）或纯 Web 镜像 `database/lib/sheet-normalize.mjs`，再更新运行库，最后跑测试。全新空库才用 `pnpm build:db`；已有社区/用户数据的库必须用 `pnpm sync:db`（源数据增量 upsert，自动先做备份，保留 `users`/`invite_codes`/`sessions`/`submissions`/`recommendation_votes`/`legacy_shop_votes`/`guest_recommendation_votes`/`shop_checkins`/`shop_reviews`/`source_commenter_accounts`/`auth_identities`/`oauth_states`/`moderation_log` 和用户内容；`source_reviews` 按批准映射重建）。旧库升级一键执行 `pnpm migrate:all`（含 `migrate:votes`、`migrate:reviews`、`migrate:wechat`、`migrate:source-reviews` 及 `guest_recommendation_votes`/`shop_checkins` 补齐）；批准原表昵称并抽取追评使用 `pnpm approve:commenters ...`，源昵称和账号不同名时加 `--alias 源昵称=账号显示名`。
- 源数据里消失的行只能标记 `hidden`，不能物理删除；源表恢复已 `hidden` 的源店铺时自动复活为 `active`（仅保留 `status = 'merged'` 不被覆写）；`build-v2.mjs` 遇到已有社区/游客数据的库必须拒绝覆盖。
- 双运行时、零第三方运行时依赖：
  - **本地 / VPS 运行时**：Node.js 22.13+ / 24 内置模块（`node:sqlite`、`node:http`）；运行库使用 WAL，启动时校验 schema 完整性；服务进程默认每 24 小时自动在线备份（`SZMS_BACKUP_INTERVAL_HOURS` 可调，`0` 关闭），支持可选定时自动同步（`SZMS_SYNC_INTERVAL_HOURS`，默认 `0` 关闭，有变更先备份再增量同步）；也提供 `pnpm backup:db`。
  - **Cloudflare 运行时**：纯 Web Standard ESM（零 `node:*` 导入）支持 Workers（`worker/index.mjs` + `wrangler.jsonc`）与 Pages Functions（`functions/**`），对接 **Cloudflare D1**（`database/d1/0001_init.sql`）与可选私有 **Cloudflare R2**（25 表逻辑 JSON 备份、地图解析缓存、源快照归档）；无 `PRAGMA`/`VACUUM`/`BEGIN` 语句，依赖 D1 原子 `batch()` 与 CAS 守卫；自动增量同步在 Workers 免费层（10ms CPU 限制）建议使用 GitHub Actions 工作流；该工作流当前未纳入仓库，启用 Cloudflare 时再添加；Node 侧自动同步默认关闭，详见 `docs/CLOUDFLARE.md`。
- `backend/` 向浏览器提供 `/api/*` 与 `/go/map/:id`，Node 模式下同时托管 `frontend/` 静态文件；`frontend/` 不直接读取 SQLite，也不在页面里硬编码统计数字。地图跳转 `/go/map/:id` 解析百度移动搜索首条结果并缓存（可选 R2 持久化），失败退回城市中心，不写数据库。
- 引入任何第三方运行时依赖前必须先征得用户确认。

## 检查

```bash
pnpm test
# node --test database/test/import.test.mjs database/test/v2.test.mjs database/test/backup.test.mjs database/test/import-source.test.mjs database/test/source-reviews.test.mjs database/test/d1.test.mjs backend/test/api.test.mjs backend/test/community.test.mjs backend/test/cloudflare.test.mjs frontend/test/helpers.test.mjs frontend/test/performance.test.mjs
```

改动要报告实际运行结果，优先贴出失败/通过的断言或命令输出。前端交互改动除了工具函数测试，还要用临时 DOM 烟测或真实浏览器走一遍相关路由（`happy-dom` 只在临时目录使用，不是项目依赖）。

## 规则 ↔ 强制它的检查

| 规则 | 强制检查 |
| --- | --- |
| 快照里的有效行进入 v1 staging；纯空行/纯序号行跳过；缺店名有兜底；分类与区域计数正确；点赞合并登记；避雷归组保留全部报告；省钱攻略展示名修正（原表 `x` → 美团外卖宝藏券，raw 保留原值） | `database/test/import.test.mjs` |
| v2 店铺归并、推荐记录保真、品牌级店铺、已确认品牌别名合并与旧店铺跳转、黑榜-only 分类、品牌/范围级避雷、源表复制、旧整店 votes 迁移到推荐级或 `legacy_shop_votes` 且不丢票、含社区/游客数据的库拒绝被整库重建（含锁冲突 fail-closed） | `database/test/v2.test.mjs` |
| D1 25 表迁移零 `PRAGMA`/`BEGIN`、`sheet-normalize` 与 `build-v2` 11 表逐行等价、跨 locale 码点稳定 `contentHash`、缺失 `PLACE_TABS` 中止、大面积隐藏阈值保护、`hidden` 源店恢复复活、已删 `app_meta` 清理、25 表逻辑备份 SHA-256 往返校验、旧试点库无损升级 SQL | `database/test/d1.test.mjs`、`database/test/import-source.test.mjs` |
| `/api/items` 返回规范店铺；普通搜索/联想排除黑榜-only；详情兼容旧推荐 id 与 `merged_into` 链；多条推荐分别返回且搜索/联想指向实际命中的推荐；避雷按店铺/品牌/范围分组；省钱攻略、联想与看板统计同源；SPA 路由回退、控制文件屏蔽与缺失资源 404 | `backend/test/api.test.mjs`、`backend/test/cloudflare.test.mjs` |
| 邀请码登录/退出/会话、管理员生成账号邀请码、成员/审核员/管理员权限、管理员改角色与最后管理员保护、微信双通道 OAuth/unionid/邀请码认领/绑定/备用登录码按需生成、管理员为其他用户生成/重置登录码且旧码失效、审核员和管理员均可自审、新店/推荐/避雷投稿审核后入库、登录才能投稿、审核审计日志、按推荐夯/拉（登录用户与 HMAC 签名游客均可用，附每 IP 滑动窗口防刷限流与可选 Turnstile）、独立店铺打卡（登录与游客均可用，黑榜-only 404）、用户文字评价一店一条/可改撤回/管理员隐藏与恢复 | `backend/test/community.test.mjs`、`backend/test/cloudflare.test.mjs` |
| 源快照增量同步会 upsert 源行、隐藏被移除的源行、恢复重现的 `hidden` 源店、保留社区/游客表和用户内容、统一 `search_text` 拼法；导入默认先备份且可重复执行；跨进程 CAS 防并发覆盖且 `sort_order` 写绝对值；未变更 0 写库 | `database/test/import-source.test.mjs`、`backend/test/cloudflare.test.mjs` |
| 原表推荐正文与追评按来源列区分；只有批准昵称的命名追评迁入 `source_reviews` 并从推荐备注移除，无名/未批准追评留在推荐卡；源同步会重建追评并保留批准映射；`source_reviews` 表迁移幂等 | `database/test/source-reviews.test.mjs` |
| 运行库为 WAL；在线备份完整可用、包含社区数据、按保留期清理旧备份；服务可定时自动备份；启动校验旧库 schema 并给出清晰迁移提示 | `database/test/backup.test.mjs`、`backend/test/cloudflare.test.mjs` |
| 页面反馈展示：详情页在每条推荐上提供夯/拉评价按钮（登录与游客均可直接点击），整店提供独立「打卡」按钮；单条推荐 夯 = 原表点赞 + 原表夯 + 网站夯，拉 = 原表拉 + 网站拉；整店 打卡 = 夯 + 拉 + 网站打卡（网站打卡为独立「去过打卡」计数）；`夯最多` 排序包含原表点赞与网站夯 | `frontend/test/helpers.test.mjs`、`backend/test/api.test.mjs`、`backend/test/community.test.mjs` |
| 地图按钮通过 `/go/map/:id` 解析百度首条结果坐标并居中，失败退回百度墨卡托（BD09MC）城市中心链接（或直接打开源表显式短链并保 ASCII 安全），避免海上空白中心和额外中心标记；分页窗口始终包含当前页；搜索高亮不区分大小写；Explore 的 URL 状态可往返并丢弃非法参数（含非法 `district`） | `backend/test/api.test.mjs`、`frontend/test/helpers.test.mjs` |
| 首屏静态 JS 依赖图不超过 90KB 预算，路由页面（含独立 `/districts` 区域分布页）必须动态加载，今天吃什么弹层（`randomPicker.js`）与管理员同步卡片（`adminSyncCard.js`）必须按需加载，不能塞回入口模块 | `frontend/test/performance.test.mjs` |
| 静态资源提供 ETag/Last-Modified，条件请求返回 304 且不重传响应体；Cloudflare `_headers` 与 `app.mjs` `CSP` 精确一致 | `backend/test/api.test.mjs`、`frontend/test/helpers.test.mjs` |
| 读缓存（meta、stats、列表、详情、联想等）在 SQLite `data_version` 变化后失效，投票/打卡等写入后能读到新数据 | `backend/test/community.test.mjs` |
| 今天吃什么随机接口按类别/区域筛选，能排除上一家；只有唯一候选时回退，空结果安全 | `backend/test/api.test.mjs`、`backend/test/cloudflare.test.mjs` |
| Cloudflare 运行时闭包零 `node:*` 导入；Workers `not_found_handling: "none"` 缺失资源严格 404 + SPA 回退；D1 单句 ≤100 参数与同步写预算 ≤37；R2 25 表事务级一致快照与 `customMetadata` 列出 | `backend/test/cloudflare.test.mjs`、`database/test/d1.test.mjs` |

## 操作边界

- 提交、安装依赖、对外部署、DNS/Caddy/边缘代理或常驻进程变更：先征得用户确认，不自行操作；当前部署状态与选项见 `docs/DEPLOY.md` 与 `docs/CLOUDFLARE.md`。
