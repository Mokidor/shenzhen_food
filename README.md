# 🍜 深圳焚诀

**深圳本地美食检索 · 群友共创**

把一张包含 20 个子表的腾讯文档，变成可以搜索、筛选、避雷和共创的网页。

[![在线站点：szms.agentloom.cn](https://img.shields.io/badge/online-szms.agentloom.cn-d6532b?style=flat-square)](https://szms.agentloom.cn) ![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=node.js&logoColor=white) ![SQLite WAL](https://img.shields.io/badge/SQLite-WAL-003B57?style=flat-square&logo=sqlite&logoColor=white) ![运行时依赖 0](https://img.shields.io/badge/runtime%20deps-0-2f7a5b?style=flat-square) ![测试 52 通过](https://img.shields.io/badge/tests-52%20passing-2f7a5b?style=flat-square)

---

## 在线体验

**线上站点：** [szms.agentloom.cn](https://szms.agentloom.cn) · **工作台：** [登录 / 投稿 / 审核](https://szms.agentloom.cn/workspace)

首页、检索页另有只读静态快照：[首页快照](docs/preview-home.html)、[检索页快照](docs/preview-explore.html)。

## 亮点

- **276 → 262**：276 条推荐归并为 262 家可检索店铺，保留同店的多条推荐；已确认的 `1点点` 并入 `一点点`、`瑞星咖啡` 并入 `瑞幸咖啡`。
- **黑榜独立**：24 家黑榜-only 店铺只在避雷榜出现，不进入普通搜索和反馈展示入口。
- **原表保真**：推荐人的原文昵称、备注、夯/拉反馈、来源子表和行号都保留。
- **原表追评分拣**：按原表列位置区分推荐正文和追评；已批准账号的命名追评迁到「用户评价」，与网站评价合并展示，不在页面标记来源；来源和所属推荐仍记录在数据库。推荐正文和无名/未批准追评留在推荐卡。
- **多条推荐分得清**：同店多道推荐分别列出并各自计数；搜索/联想会指向真正命中的那条推荐，而不是永远显示第一条。
- **今天吃什么**：首页「今天吃什么」支持全选或按一个类别、一个区域随机抽店；结果显示推荐菜、夯数和避雷提醒，可再抽一次或直接去详情。
- **群友共创**：邀请码登录后可投稿新店、补充推荐、提交避雷；审核通过后才会公开。
- **按推荐评价**：每条推荐卡片上直接点“夯”或“拉”，一人一道一票，可改选或取消；同一家店的多道推荐可以分别评价。
- **品牌别名合并**：已确认的别名在构建时合并，例如 `1点点` 并入 `一点点`、`瑞星咖啡` 并入 `瑞幸咖啡`；旧店铺保留跳转，未确认的其他写法不自动合并。
- **微信登录**：已接好服务号网页授权和网站应用扫码登录两套框架；微信自动注册默认成员，可选填邀请码绑定预建角色账号；未配置 AppID/AppSecret 时入口自动隐藏。登录码可由账号本人生成，也可由管理员在用户列表里生成或重置；成员列表每页显示 10 人。
- **文字评价**：登录用户每家店可写一条文字评价，立即公开；可修改或撤回，管理员可在工作台隐藏/恢复。原表已批准账号的追评与网站评价合并在同一个分页评价列表里，输入区固定在顶部。
- **反馈口径统一**：夯 = 原表点赞 + 原表夯 + 网站夯；拉 = 原表拉 + 网站拉；打卡 = 夯 + 拉。
- **地图定位**：地图按钮先解析百度首条搜索结果坐标，再居中到店铺附近；解析失败时退回城市中心。
- **移动端顺手**：安全区、底部导航、首页标题换行、详情页信息顺序和表单防缩放都已按窄屏处理。
- **数据安全**：运行库、备份和 `.env` 等本地数据不进入 Git；源快照可增量同步，不会清空社区数据。
- **性能**：路由页面按需加载，首屏 JS 从 184KB 降到约 69–80KB（视路由）；静态资源带 ETag/Last-Modified，重复访问返回 304；SQLite 读结果按 data_version 缓存。实测见 [docs/PERFORMANCE.md](docs/PERFORMANCE.md)。

## 数据口径

| 指标 | 数值 |
| --- | ---: |
| 来源子表 | 20 |
| 推荐记录 | 276 |
| 可检索店铺 | 262（美食 219 / 饮品 17 / 零食 24 / 休闲娱乐 2） |
| 黑榜-only 店铺 | 24 |
| 品牌级店铺 | 41（饮品/零食无地址的记录） |
| 避雷报告 | 27 条，26 组；其中 2 条为品牌/范围级提醒 |
| 原表点赞 / 原表夯 | 15（子表 6 + 登记 9）/ 16 |
| 页面夯（合并展示） | 31 |
| 页面拉 | 4 |

> 饮品/零食无地址的记录按品牌归并；当前已确认 `1点点` 与 `一点点`、`瑞星咖啡` 与 `瑞幸咖啡` 是同一家。`1点点` 的 2 条推荐并入 `一点点`（合并后 6 条），`瑞星咖啡` 的 2 条推荐并入 `瑞幸咖啡`（合并后 5 条）。旧店铺保留为 `status='merged'` 的跳转记录。
| 页面打卡（夯 + 拉） | 35 |
| 推荐人 | 82 位（原表文本，不自动视为网站账号） |
| 省钱攻略 | 7 条 |

数据来自群友共创的腾讯文档 [「深圳焚诀」](https://docs.qq.com/sheet/DR1h3c3drWVZIUkN3)。这些名字和记录先以原表形态保留；原表贡献人与后来用邀请码登录的网站用户是两种身份。

页面反馈展示口径：**夯 = 原表点赞 + 原表夯 + 网站夯；拉 = 原表拉 + 网站拉；打卡 = 夯 + 拉**。原表独立的打卡字段不参与页面打卡计算。列表和详情按每条推荐分别显示这些计数，整店合计另行标明，避免分不清是哪道菜带来的夯/拉。网页评价按钮在每条推荐卡片上，未登录时点击会引导登录；后台接口为 `POST /api/recommendations/:id/vote`，body 为 `{ value: 1 | -1 }`，一人一道一票。整店不再单独投票，整店数字为各条推荐相加。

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

**技术栈：** Node.js 24、`node:http`、`node:sqlite`、原生 ES Modules。**运行时零第三方依赖**，没有打包步骤。

## 快速开始

要求：Node.js 24+、pnpm。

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
| `SZMS_PUBLIC_ORIGIN` | `https://szms.agentloom.cn`（Compose 默认值） | 微信 OAuth 回调来源 |
| `SZMS_WECHAT_SERVICE_APP_ID` / `SZMS_WECHAT_SERVICE_APP_SECRET` | 空 | 已认证服务号的 AppID/AppSecret；微信客户端内网页授权 |
| `SZMS_WECHAT_WEBSITE_APP_ID` / `SZMS_WECHAT_WEBSITE_APP_SECRET` | 空 | 微信开放平台网站应用的 AppID/AppSecret；PC 扫码登录 |

## 测试

```bash
pnpm test
# 52 tests, 52 pass
```

覆盖范围包括：

- v1 源表归一化与 20 个子表的字段提取、点赞合并和避雷归组；
- v2 店铺归并、品牌别名合并（`1点点` → `一点点`）与旧店铺/旧推荐 ID 兼容、推荐/避雷迁移、黑榜-only 隔离；
- 源数据增量同步、WAL、在线备份、自动备份和社区数据保护；
- 邀请码登录/退出、角色权限、审核员和管理员均可自审、投稿审核入库及审计日志；
- 微信登录：服务号/网站应用两通道、unionid 互认、首次微信登录自动注册成员、邀请码绑定预建账号、绑定微信、备用登录码按需生成与轮换，管理员可为其他用户生成或重置登录码；
- 按推荐的夯/拉评价 API：一人一道一票、可改选/取消、同店多道可分别投票、旧整店票迁移保留、黑榜-only 无推荐不可评价；
- 搜索/联想命中具体推荐（多条推荐不只剩第一条）、每条推荐独立计数；
- 用户文字评价 API：一店一人一条、立即公开、可编辑/撤回、管理员可隐藏/恢复；
- 原表追评分拣：推荐正文与追评按来源列区分、批准昵称建号并抽取追评、昵称别名映射到已有账号、无名/未批准追评保留、源同步重建追评并保留映射；
- 前端反馈口径（原表与网站评价合并，打卡 = 夯 + 拉；单条推荐独立计数）、地图链接与地图首条结果解析、分页窗口、高亮和 Explore URL 状态；
- 今天吃什么随机接口：按类别/区域筛选、可排除上一家、单候选时不会死路、空结果安全。
- 首屏 JS 依赖预算与路由按需加载、静态资源 ETag/304、读缓存随 SQLite data_version 失效。

另有临时 `happy-dom` 烟测覆盖首页、检索、详情、避雷、看板、省钱、数据说明、工作台和 404，以及从列表进入详情后浏览器返回时恢复原滚动位置；`happy-dom` 只用于临时验证，不是项目依赖。详见 [docs/DESIGN.md](docs/DESIGN.md#8-验证)。

## 安全与隐私

- **不要把运行库提交到 GitHub。** `database/data/` 含真实用户、邀请码哈希、会话、投稿、夯/拉和用户评价；`database/backups/` 含其副本。两者已加入 `.gitignore`。
- 邀请码是登录凭证，只在创建时显示一次明文，数据库只存 SHA-256 哈希；会话使用 HttpOnly Cookie，写接口检查同源 CSRF 标记和 Origin。
- 管理员可见所有投稿并生成邀请码；审核员和管理员都可以审核自己的投稿，审核动作（包括自审）都会写入 `moderation_log`。
- 微信登录的 AppSecret 只通过宿主机环境变量进入服务端，不写入仓库；`.env.example` 只提供空变量名。微信身份只保存 OpenID/UnionID 和必要的昵称/头像快照。
- 原表贡献人昵称、地址和反馈来自公开腾讯文档。原始快照包含个人备注和联系方式，仓库默认通过 `.gitignore` 排除；首次构建前用 `pnpm fetch:sheet` 重新拉取。
- `deploy/` 和 `docs/DEPLOY.md` 只保留公开域名、`127.0.0.1` 上游和通用路径，不包含真实主机 IP、容器 IP 或证书；`.env`、证书和运行时数据仍必须保持本地。

## 项目结构

```text
.
├── frontend/                 # 原生 ES Modules SPA
│   ├── index.html
│   ├── assets/favicon.svg
│   └── src/
│       ├── main.js / router.js / api.js / session.js
│       ├── components/       # 导航、搜索联想、卡片、分页、骨架屏等
│       ├── pages/            # home / explore / place / warnings / tips / dashboard / about / workspace
│       ├── lib/              # 分页、高亮、地图、URL 状态、格式化、图标等
│       └── styles/           # tokens / base / layout / components / pages / workspace
├── backend/
│   ├── src/server.mjs        # node:http 服务与 /api/* 路由
│   ├── src/repository.mjs    # 读取、统计与搜索
│   ├── src/community.mjs     # 邀请码、会话、投稿、审核、投票和审计
│   └── test/                 # API 与社区流程集成测试
├── database/
│   ├── schema-v2.sql         # v2 运行库 schema
│   ├── schema.sql            # v1 legacy staging schema
│   ├── scripts/              # fetch / normalize / build / sync / backup / create-user
│   ├── source/sheet-data.json # 当前数据快照（构建输入）
│   ├── data/                 # 运行库（gitignore）
│   ├── backups/              # 备份（gitignore）
│   └── test/
├── deploy/                   # Caddy / systemd 示例
├── docs/                     # 设计、迁移、部署与静态预览
├── docker-compose.yml        # 应用 Compose（宿主机 Caddy 反代）
├── AGENTS.md                 # 项目规则与规则↔检查
└── package.json
```

## 路线图

- [ ] 邀请码轮换/吊销入口、修改既有用户角色
- [ ] 差评/避雷的编辑、撤回和完整生命周期
- [ ] 可信贡献者标识（基于审核通过记录，不只看夯/拉数）
- [ ] 宿主机常驻服务与独立备份定时器
- [ ] 多个服务实例或高并发时评估 PostgreSQL；当前单实例 SQLite 足够

## 文档

- [设计说明](docs/DESIGN.md) — 产品、数据模型、API、界面与验证
- [性能记录](docs/PERFORMANCE.md) — 优化前后实测、热读缓存边界与剩余空间
- [v2 迁移记录](docs/MIGRATION-V2.md) — 店铺/推荐/避雷的迁移决定与阶段状态
- [部署说明](docs/DEPLOY.md) — Docker Compose、宿主机 Caddy、数据持久化和备份
- [数据库说明](database/README.md) — 数据管线、表结构和更新命令
