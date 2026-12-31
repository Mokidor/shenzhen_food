# 🍜 深圳焚诀

**深圳本地美食检索 · 群友共创**

把一张包含 20 个子表的腾讯文档，变成可以搜索、筛选、避雷和共创的网页。

[![在线站点：szms.agentloom.cn](https://img.shields.io/badge/online-szms.agentloom.cn-d6532b?style=flat-square)](https://szms.agentloom.cn) ![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square&logo=node.js&logoColor=white) ![SQLite WAL / Cloudflare D1](https://img.shields.io/badge/SQLite%20WAL%20%7C%20Cloudflare-D1%20%2B%20R2-003B57?style=flat-square&logo=sqlite&logoColor=white) ![运行时依赖 0](https://img.shields.io/badge/runtime%20deps-0-2f7a5b?style=flat-square)

---

## 在线体验

**线上站点：** [szms.agentloom.cn](https://szms.agentloom.cn) · **工作台：** [登录 / 投稿 / 审核](https://szms.agentloom.cn/workspace)

首页、检索页另有只读静态快照：[首页快照](docs/preview-home.html)、[检索页快照](docs/preview-explore.html)。

## 亮点

- **276 → 262**：推荐归并为规范店铺，保留同店的多条推荐；已确认的 `1点点` 并入 `一点点`、`瑞星咖啡` 并入 `瑞幸咖啡`（具体数值随源表实时同步）。
- **独立区域分布页 `/districts`**：按需动态懒加载，实时呈现深圳 10 个行政区收录分布块与拓展区，不影响首页首屏 90KB 性能预算。
- **黑榜独立**：黑榜-only 店铺只在避雷榜出现，不进入普通搜索、打卡和反馈展示入口。
- **原表保真**：推荐人的原文昵称、备注、夯/拉反馈、来源子表和行号都保留。
- **原表追评分拣**：按原表列位置区分推荐正文和追评；已批准账号的命名追评迁到「用户评价」，与网站评价合并展示，不在页面标记来源；来源和所属推荐仍记录在数据库。推荐正文和无名/未批准追评留在推荐卡。
- **多条推荐分得清**：同店多道推荐分别列出并各自计数；搜索/联想会指向真正命中的那条推荐，而不是永远显示第一条。
- **今天吃什么**：首页与 `/districts`「今天吃什么」支持全选或按一个类别、一个区域由服务端 `/api/random` 随机抽店；弹层按需加载，结果显示推荐菜、夯数和避雷提醒，可再抽一次或直接去详情。
- **群友共创**：邀请码或微信登录后可投稿新店、补充推荐、提交避雷；审核员与管理员均可审核，通过后公开并写审计日志。
- **免登录打卡与按推荐评价**：每条推荐卡片上直接点“夯”或“拉”（`POST /api/recommendations/:id/vote`），整店可独立点「打卡」（`POST /api/shops/:id/checkin`）；**登录用户与匿名游客均可用**（游客经 HMAC-SHA256 签名 `szms_guest` HttpOnly Cookie 标识，内置每 IP 滑动窗口防刷限流与可选 Turnstile）。
- **品牌别名合并**：已确认的别名在构建与同步时合并，例如 `1点点` 并入 `一点点`、`瑞星咖啡` 并入 `瑞幸咖啡`；旧店铺保留 `merged` 跳转，未确认的其他写法不自动合并。
- **微信登录**：已接好服务号网页授权和网站应用扫码登录两套框架（纯 Web 实现，兼容 Cloudflare Workers）；微信自动注册默认成员，可选填邀请码绑定预建角色账号；未配置 AppID/AppSecret 时入口自动隐藏。登录码可由账号本人生成，也可由管理员在用户列表里生成或重置。
- **文字评价**：登录用户每家店可写一条文字评价，立即公开；可修改或撤回，管理员可在工作台隐藏/恢复。原表已批准账号的追评与网站评价合并在同一个分页评价列表里，输入区固定在顶部。
- **反馈口径统一**：单条推荐 **夯 = 原表点赞 + 原表夯 + 网站夯；拉 = 原表拉 + 网站拉**；整店 **打卡 = 夯 + 拉 + 网站打卡**（网站打卡为独立的「去过打卡」计数）。
- **双运行时 & 自动同步**：同时支持本地/Docker Node（SQLite WAL）与 **Cloudflare Workers / Pages + D1 + 可选 R2**（详见 [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md)），并提供腾讯文档内容哈希增量同步能力（无变更 0 写库、保留社区与游客数据）；Node 定时自动同步默认关闭，可手动触发；Cloudflare 的 GitHub Actions 同步工作流暂未纳入仓库，启用 Cloudflare 时再添加。
- **地图定位**：地图按钮先解析百度首条搜索结果坐标，再居中到店铺附近（Cloudflare 模式支持 R2 持久缓存）；解析失败时退回城市中心。
- **移动端顺手**：安全区、底部导航、首页标题换行、详情页信息顺序和表单防缩放都已按窄屏处理。
- **数据安全**：运行库、备份和 `.env` 等本地数据不进入 Git；源快照可增量同步，不会清空社区/游客数据；Node 服务启动自动校验旧库 Schema 防止缺表 500。
- **性能**：路由页面按需加载，首屏 JS 保持在 90KB 预算内；静态资源带 ETag/Last-Modified，重复访问返回 304；Node 侧 SQLite 读结果按 `data_version` 缓存。实测见 [docs/PERFORMANCE.md](docs/PERFORMANCE.md)。

## 数据口径

| 指标 | 初始基线参考值（实时值以线上 `/api/meta` 为准） |
| --- | ---: |
| 来源子表 | 20 |
| 推荐记录 | 276+ |
| 可检索店铺 | 262+ |
| 黑榜-only 店铺 | 24 |
| 避雷报告 | 27 条，26 组；其中 2 条为品牌/范围级提醒 |
| 省钱攻略 | 7 条 |

> 饮品/零食无地址的记录按品牌归并；当前已确认 `1点点` 与 `一点点`、`瑞星咖啡` 与 `瑞幸咖啡` 是同一家，旧店铺保留为 `status='merged'` 的跳转记录。

数据来自群友共创的腾讯文档 [「深圳焚诀」](https://docs.qq.com/sheet/DR1h3c3drWVZIUkN3)。这些名字和记录先以原表形态保留；原表贡献人与后来用邀请码/微信登录的网站用户是两种身份。

页面反馈展示口径：单条推荐 **夯 = 原表点赞 + 原表夯 + 网站夯；拉 = 原表拉 + 网站拉**；整店 **打卡 = 夯 + 拉 + 网站打卡**（原表独立打卡字段不参与计算；网站打卡为独立的「去过打卡」计数）。网页评价按钮在每条推荐卡片上（`POST /api/recommendations/:id/vote`，`{ value: 1 | -1 }`，一人一道一票），整店详情卡另提供独立「打卡」按钮（`POST /api/shops/:id/checkin`），**登录用户与匿名游客均可直接操作**。

## 架构

```text
浏览器（原生 ES Modules）
        │ HTTPS
        ▼
Caddy（TLS / 反向代理）
        │
        ▼
Node.js 24 · node:http
├─ 静态前端（frontend/）
├─ /api/*（读取、登录、投稿、审核、评价 API）
├─ /go/map/:id（解析百度首条结果并跳转地图）
└─ SQLite（WAL）
        ▲
        │ pnpm build:db / pnpm sync:db
        │
Tencent Docs 快照 → 归一化 → v2 运行库
```

**技术栈：** Node.js 22.13+/24（`node:http`、`node:sqlite`）与 Cloudflare Workers/Pages（D1 + 可选 R2）、原生 ES Modules。**运行时零第三方依赖**，没有打包步骤。

## 快速开始

要求：Node.js 22.13+（推荐 24+）、pnpm。

```bash
# 0. 拉取公开原表快照（原始快照不随仓库提交）
pnpm fetch:sheet

# 1. 首次生成 v2 运行库
pnpm build:db

# 2. 创建第一个管理员（邀请码明文只显示一次）
node database/scripts/create-user.mjs --name 管理员 --role admin --label 初始管理员

# 3. 启动服务，默认 http://127.0.0.1:43118
pnpm dev
```

打开页面后点击右上角「登录 / 工作台」，输入管理员邀请码。之后管理员可以在工作台里为成员、审核员生成各自的邀请码；**每个用户一个码，服务只保存哈希**。

> `pnpm dev` 不会自动重建运行库，避免覆盖已有账号和投稿。完整重建仅用于全新空库。

## 部署（Docker Compose + 宿主机 Caddy）

> **必须先有宿主机 Caddy。** `docker-compose.yml` 只启动 Node 应用，不包含 Caddy，也不负责域名和 TLS 证书。它把容器端口只发布到宿主机 `127.0.0.1:43118`；如果没有宿主机 Caddy（或等价反向代理），服务无法通过公网域名访问。

宿主机 Caddy 的站点块见 [deploy/Caddyfile](deploy/Caddyfile)，核心是：

```caddy
szms.agentloom.cn {
    encode zstd gzip
    reverse_proxy 127.0.0.1:43118
}
```

### 已有数据库

如果项目已经有 `database/data/szms.sqlite`，直接启动：

```bash
docker compose up -d
docker compose ps
docker compose logs -f szms
curl -sS http://127.0.0.1:43118/api/health
```

### 首次空库

先在 Compose 的数据卷里生成数据库和管理员，再启动：

```bash
docker compose run --rm szms node database/scripts/build-v2.mjs
docker compose run --rm szms node database/scripts/create-user.mjs --name 管理员 --role admin --label 初始管理员
docker compose up -d
```

首次从旧的临时 Node 进程切换时：

1. 先停掉旧 Node，确认 `43118` 不再被其他进程监听；
2. 启动 Compose；
3. 把宿主机 Caddy 的上游指向 `127.0.0.1:43118` 并 reload；
4. 检查 `https://szms.agentloom.cn/api/health`。

如果宿主机没有 Node/pnpm，也可以用 Compose 运行数据维护脚本：

```bash
docker compose run --rm szms node database/scripts/fetch-sheet.mjs
docker compose run --rm szms node database/scripts/import-source.mjs
docker compose run --rm szms node database/scripts/backup-db.mjs
```

**地图定位说明：** 首次打开某家店的地图时，容器需要能访问 `map.baidu.com` 以解析首条搜索结果；解析失败会自动退回城市中心链接，站点其他功能不依赖这次请求。

**不要同时启动两个应用实例写同一个 SQLite。** 容器以 UID `1000` 运行，`database/data` 和 `database/backups` 需要可写；如果宿主机目录属主不是 1000，调整 `docker-compose.yml` 的 `user` 或目录属主。Compose 不包含 Caddy；如果你之后想把 Caddy 也容器化，需要另加 Caddy 服务并改用内部网络，不要把两者混在这个“宿主机反代”配置里。

## 数据更新与备份

已有用户/社区数据后，更新源表要用增量同步；旧版本运行库还需要执行结构迁移（幂等、默认先备份）：

```bash
# 旧库按需执行；幂等，默认先备份（migrate:votes 把旧整店票迁到推荐级或 legacy_shop_votes）
pnpm migrate:votes
pnpm migrate:reviews
pnpm migrate:wechat
pnpm migrate:source-reviews

# 批准原表昵称并抽取其追评（幂等；示例名单，可替换为管理员确认过的名字）
pnpm approve:commenters yui yuxiao DWBH 熬夜冠军 撒地方 苏幕遮 兽医 华董 DROSS 木南 珊瑚 星野 火鸡味锅巴 山海可平

# 原表昵称和现有账号不同名时用 --alias；CROW、晫荦 等按管理员确认名单直接加
node database/scripts/approve-source-commenters.mjs --alias 牛蛙刺身=牛蛙 CROW 晫荦
```

```bash
# 抓取公开腾讯文档快照
node database/scripts/fetch-sheet.mjs

# 增量同步到运行库：更新源行，移除的源行标记 hidden；默认先备份
pnpm sync:db

# 手动在线备份（服务进程内也会按间隔自动备份）
pnpm backup:db

# 运行测试
pnpm test
```

- `pnpm build:db` 只用于**全新空库**；检测到真实用户/社区数据会拒绝覆盖。
- 运行库使用 WAL；备份文件默认放在 `database/backups/`，服务内默认每 24 小时自动备份。
- 备份、运行库和源数据快照的取舍见 [.gitignore](.gitignore)；线上部署时建议把运行数据目录移到代码目录之外，并用 `SZMS_DB_PATH` 指定。
- `pnpm sync:db` 会保留 `users`、`invite_codes`、`auth_identities`、`oauth_states`、`sessions`、`submissions`、`recommendation_votes`、`legacy_shop_votes`、`shop_reviews`、`source_commenter_accounts`、`moderation_log` 以及用户自己投稿的店铺、推荐和避雷；`source_reviews` 会按已批准映射从源数据重建。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SZMS_PORT` | `43118` | 监听端口 |
| `SZMS_HOST` | `127.0.0.1` | 监听地址；对外时改为 `0.0.0.0` 或交给反向代理 |
| `SZMS_DB_PATH` | `database/data/szms.sqlite` | v2 运行库路径 |
| `SZMS_FRONTEND_DIR` | `frontend/` | 前端静态目录 |
| `SZMS_BACKUP_DIR` | `database/backups/` | 在线备份目录 |
| `SZMS_BACKUP_INTERVAL_HOURS` | `24` | 服务内自动备份间隔；`0` 关闭 |
| `SZMS_BACKUP_KEEP_DAYS` | `30` | 备份保留天数 |
| `SZMS_SYNC_INTERVAL_HOURS` | `0` | Node 定时自动同步腾讯文档间隔（小时）；`0` 关闭 |
| `SZMS_SYNC_DOC_ID` | `DR1h3c3drWVZIUkN3` | 自动同步目标腾讯文档 ID |
| `SZMS_GUEST_SECRET` | 空（开发兜底） | 生产环境强烈建议配置：用于 HMAC-SHA256 签名游客 `szms_guest` Cookie |
| `SZMS_TURNSTILE_SECRET_KEY` | 空 | 可选：Cloudflare Turnstile 服务端校验秘钥 |
| `SZMS_PUBLIC_ORIGIN` | `https://szms.agentloom.cn`（Compose 默认值） | 微信 OAuth 回调来源 |
| `SZMS_WECHAT_SERVICE_APP_ID` / `SZMS_WECHAT_SERVICE_APP_SECRET` | 空 | 已认证服务号的 AppID/AppSecret；微信客户端内网页授权 |
| `SZMS_WECHAT_WEBSITE_APP_ID` / `SZMS_WECHAT_WEBSITE_APP_SECRET` | 空 | 微信开放平台网站应用的 AppID/AppSecret；PC 扫码登录 |

## 测试

```bash
pnpm test
# 包含数据库、D1/R2 管线、后端 API/社区/Cloudflare、前端单测与性能预算共 11 个测试文件
```

覆盖范围包括：

- v1 源表归一化与 20 个子表的字段提取、点赞合并和避雷归组；
- v2 店铺归并、品牌别名合并（`1点点` → `一点点`、`瑞星咖啡` → `瑞幸咖啡`）与旧店铺/旧推荐 ID 兼容、推荐/避雷迁移、黑榜-only 隔离；
- 源数据增量同步（含 `hidden` 源店恢复复活、跨进程 CAS 守卫、绝对 `sort_order`、大面积隐藏保护、跨 locale 码点稳定 `contentHash`）、WAL、在线备份、自动备份和社区/游客数据保护；
- 邀请码登录/退出、角色权限、审核员和管理员均可自审、投稿审核入库及审计日志；
- 微信登录：服务号/网站应用两通道、unionid 互认、首次微信登录自动注册成员、邀请码绑定预建账号、绑定微信、备用登录码按需生成与轮换，管理员可为其他用户生成或重置登录码；
- 免登录打卡与按推荐夯/拉评价 API：登录用户与 HMAC 签名游客均可用、每 IP 滑动窗口防刷限流（429 零写库）、可选 Turnstile、一人一道一票可改选取消、黑榜-only 返回 404；
- 搜索/联想命中具体推荐（多条推荐不只剩第一条）、每条推荐独立计数；
- 用户文字评价 API 与原表追评分拣（`shop_reviews`、`source_reviews`）；
- 前端反馈口径（单条推荐独立计数，整店 打卡 = 夯 + 拉 + 网站打卡）、地图链接与百度首条结果解析、分页窗口、高亮、Explore URL 状态（含非法 `district` 校验）与 `/districts` 区域分布；
- 今天吃什么随机接口（`/api/random`）、首屏 JS 90KB 依赖预算与路由按需加载（含 `/districts` 与 `adminSyncCard`）、静态资源 ETag/304、Node 侧读缓存随 `data_version` 失效；
- Cloudflare Workers / Pages + 严格 Mock D1 / R2、25 表事务一致逻辑备份、旧库启动 Schema 校验与升级 SQL。

## 安全与隐私

- **不要把运行库提交到 GitHub。** `database/data/` 含真实用户、邀请码哈希、会话、投稿、夯/拉和用户评价；`database/backups/` 含其副本。两者已加入 `.gitignore`。
- 邀请码是登录凭证，只在创建时显示一次明文，数据库只存 SHA-256 哈希；会话与游客标识均使用 HttpOnly Cookie（游客 Cookie 附 HMAC-SHA256 签名，数据库只存哈希），写接口检查同源 CSRF 标记和 Origin，游客写接口内置每 IP 限流。
- 管理员可见所有投稿并生成邀请码；审核员和管理员都可以审核自己的投稿，审核动作（包括自审）都会写入 `moderation_log`。
- 微信登录的 AppSecret、`SZMS_GUEST_SECRET`、`TENCENT_DOCS_COOKIE` 只通过环境变量/Cloudflare Secret 注入，不写入仓库。
- 原表贡献人昵称、地址和反馈来自公开腾讯文档。原始快照包含个人备注和联系方式，仓库默认通过 `.gitignore` 排除；首次构建前用 `pnpm fetch:sheet` 重新拉取。

## 文档

- [Cloudflare 部署说明](docs/CLOUDFLARE.md) — Workers / Pages + D1 + R2 部署、自动同步、游客防刷与逻辑备份恢复
- [设计说明](docs/DESIGN.md) — 产品、数据模型、API、界面与验证
- [性能记录](docs/PERFORMANCE.md) — 优化前后实测、热读缓存边界与剩余空间
- [v2 迁移记录](docs/MIGRATION-V2.md) — 店铺/推荐/避雷的迁移决定与阶段状态
- [Docker / VPS 部署说明](docs/DEPLOY.md) — Docker Compose、宿主机 Caddy、旧库升级（`pnpm migrate:all`）与备份
- [数据库说明](database/README.md) — 数据管线、25 表结构和更新命令
