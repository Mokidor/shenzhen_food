# 项目规则

动手前先读本文件。项目现有规则与用户当次要求冲突时，以用户当次要求为准，并把冲突说清楚。

## 职责与数据流

- `database/source/sheet-data.json` 是唯一原始输入；`database/data/szms.sqlite` 是从它生成的 v2 运行库，**不手改数据库**。`database/data/shenzhen-food.sqlite` 是保留的 v1 legacy 构建产物。
- 变更数据口径时：先改快照、`database/scripts/build-db.mjs`（归一化）或 `database/scripts/build-v2.mjs`（店铺/推荐/报告投影），再更新运行库，最后跑测试。全新空库才用 `pnpm build:db`；已有社区/用户数据的库必须用 `pnpm sync:db`（源数据增量 upsert，自动先做备份，保留 users/sessions/submissions/recommendation_votes/legacy_shop_votes/shop_reviews/source_commenter_accounts/auth_identities/oauth_states/moderation_log 和用户内容；`source_reviews` 按批准映射重建）。旧库的整店 `votes` 通过 `pnpm migrate:votes` 迁到推荐级投票或 `legacy_shop_votes`。原表追评相关表用 `pnpm migrate:source-reviews`，批准昵称并抽取追评使用 `pnpm approve:commenters ...`，源昵称和账号不同名时加 `--alias 源昵称=账号显示名`。
- 源数据里消失的行只能标记 `hidden`，不能物理删除；`build-v2.mjs` 遇到已有社区数据的库必须拒绝覆盖。
- 运行库使用 WAL；服务进程默认每 24 小时自动在线备份（`SZMS_BACKUP_INTERVAL_HOURS` 可调，`0` 关闭）；也提供 `pnpm backup:db`。
- `backend/` 只读数据库并向浏览器提供 `/api/*` 与 `frontend/` 静态文件；`frontend/` 不直接读取 SQLite，也不在页面里硬编码统计数字。地图跳转 `/go/map/:id` 由后端解析百度移动搜索首条结果并缓存，失败退回城市中心，不写数据库。
- 运行时只依赖 Node 24 内置模块（`node:sqlite`、`node:http`）；引入新依赖属于需要用户确认的操作。

## 检查

```bash
pnpm test
# node --test database/test/import.test.mjs database/test/v2.test.mjs database/test/backup.test.mjs database/test/import-source.test.mjs database/test/source-reviews.test.mjs backend/test/api.test.mjs backend/test/community.test.mjs frontend/test/helpers.test.mjs frontend/test/performance.test.mjs
```

改动要报告实际运行结果，优先贴出失败/通过的断言或命令输出。前端交互改动除了工具函数测试，还要用临时 DOM 烟测或真实浏览器走一遍相关路由（`happy-dom` 只在临时目录使用，不是项目依赖）。

## 规则 ↔ 强制它的检查

| 规则 | 强制检查 |
| --- | --- |
| 快照里的有效行进入 v1 staging；纯空行/纯序号行跳过；缺店名有兜底；分类与区域计数正确；点赞合并登记；避雷归组保留全部报告；省钱攻略展示名修正（原表 `x` → 美团外卖宝藏券，raw 保留原值） | `database/test/import.test.mjs` |
| v2 店铺归并、推荐记录保真、品牌级店铺、已确认品牌别名合并与旧店铺跳转、黑榜-only 分类、品牌/范围级避雷、源表复制、旧整店 votes 迁移到推荐级或 `legacy_shop_votes` 且不丢票、含社区数据的库拒绝被整库重建 | `database/test/v2.test.mjs` |
| `/api/items` 返回规范店铺；普通搜索/联想排除黑榜-only；详情兼容旧推荐 id；多条推荐分别返回且搜索/联想指向实际命中的推荐；避雷按店铺/品牌/范围分组；省钱攻略、联想与看板统计同源；SPA 路由回退与缺失资源 404 | `backend/test/api.test.mjs` |
| 邀请码登录/退出/会话、管理员生成账号邀请码、成员/审核员/管理员权限、管理员改角色与最后管理员保护、微信双通道 OAuth/unionid/邀请码认领/绑定/备用登录码按需生成、管理员为其他用户生成/重置登录码且旧码失效、审核员和管理员均可自审、新店/推荐/避雷投稿审核后入库、登录才能投稿、审核审计日志、按推荐夯/拉 API 一人一道一票可改选取消且同店多道可分别投票、用户文字评价一店一条/可改撤回/管理员隐藏与恢复 | `backend/test/community.test.mjs` |
| 源快照增量同步会 upsert 源行、隐藏被移除的源行、保留社区表和用户内容、保留用户推荐搜索词；导入默认先备份且可重复执行 | `database/test/import-source.test.mjs` |
| 原表推荐正文与追评按来源列区分；只有批准昵称的命名追评迁入 `source_reviews` 并从推荐备注移除，无名/未批准追评留在推荐卡；源同步会重建追评并保留批准映射；`source_reviews` 表迁移幂等 | `database/test/source-reviews.test.mjs` |
| 运行库为 WAL；在线备份完整可用、包含社区数据、按保留期清理旧备份；服务可定时自动备份 | `database/test/backup.test.mjs` |
| 页面反馈展示：详情页在每条推荐上提供夯/拉评价按钮；夯 = 原表点赞 + 原表夯 + 网站夯，拉 = 原表拉 + 网站拉，打卡 = 夯 + 拉；每条推荐独立计数、整店合计相加；`夯最多` 排序包含原表点赞与网站夯 | `frontend/test/helpers.test.mjs`、`backend/test/api.test.mjs` |
| 地图按钮通过 `/go/map/:id` 解析百度首条结果坐标并居中，失败退回百度墨卡托（BD09MC）城市中心链接（或直接打开源表显式短链），避免海上空白中心和额外中心标记；分页窗口始终包含当前页；搜索高亮不区分大小写；Explore 的 URL 状态可往返并丢弃非法参数 | `backend/test/api.test.mjs`、`frontend/test/helpers.test.mjs` |
| 首屏静态 JS 依赖图不超过预算，路由页面必须动态加载，今天吃什么弹层也必须按需加载，不能把全部页面重新塞回入口模块 | `frontend/test/performance.test.mjs` |
| 静态资源提供 ETag/Last-Modified，条件请求返回 304 且不重传响应体 | `backend/test/api.test.mjs` |
| 读缓存（meta、stats、列表、详情、联想等）在 SQLite 数据版本变化后失效，投票等写入后能读到新数据 | `backend/test/community.test.mjs` |
| 今天吃什么随机接口按类别/区域筛选，能排除上一家；只有唯一候选时回退，空结果安全 | `backend/test/api.test.mjs` |

## 操作边界

- 提交、安装依赖、对外部署、DNS/Caddy/边缘代理或常驻进程变更：先征得用户确认，不自行操作；当前部署状态与长期稳定化选项见 `docs/DEPLOY.md`。
