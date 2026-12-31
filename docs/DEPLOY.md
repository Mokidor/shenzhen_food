# 部署：Docker Compose + 宿主机 Caddy

> **需要无服务器部署？** 本项目同时支持 **Cloudflare Workers / Pages + D1 + R2**（零第三方依赖），完整步骤见 [docs/CLOUDFLARE.md](CLOUDFLARE.md)。
>
> **宿主机必须有 Caddy（或等价反向代理）。** [docker-compose.yml](../docker-compose.yml) 只启动 Node 应用，不包含 Caddy，也不处理域名解析和 TLS 证书。Compose 只把应用发布到宿主机 `127.0.0.1:43118`，由宿主机 Caddy 对外提供 `https://szms.agentloom.cn`。

## 拓扑

```text
浏览器
  │ HTTPS  szms.agentloom.cn
  ▼
宿主机 Caddy（TLS 终止 + 按 Host 路由，独立于 Compose 运行）
  │ HTTP   127.0.0.1:43118
  ▼
Docker Compose 发布端口（仅宿主机 loopback）
  ▼
Node 容器（backend/src/server.mjs）
  ▼
SQLite（宿主机挂载的 database/data/szms.sqlite）
```

Caddy **不负责输出静态文件**；HTML/JS/CSS 和 `/api/*` 都由 Node 容器提供。Node 服务只处理 HTTP，不负责证书，也不依赖 Host 头里的域名。

宿主机 Caddy 的站点块见 [deploy/Caddyfile](../deploy/Caddyfile)：

```caddy
szms.agentloom.cn {
	encode zstd gzip
	reverse_proxy 127.0.0.1:43118
}
```

如果修改了 `docker-compose.yml` 里的宿主机端口，Caddy 的 `reverse_proxy` 也要同步修改。

## 宿主机前提

- Docker Engine + Compose plugin；
- 宿主机正在运行的 Caddy，监听 80/443；
- 域名 A/AAAA 记录指向宿主机（DNS 生效后 Caddy 才能签出证书）；
- `docker compose` 使用的项目目录中有 `docker-compose.yml`、源代码、数据库目录和备份目录；
- 数据目录 `database/data`、`database/backups`、`database/source` 对容器 UID `1000` 可读写（与 Compose 中的 `user: "1000:1000"` 对应）。

Caddy 不在 `docker-compose.yml` 中：如果你把 Caddy 也放进另一个 Compose 项目，就需要使用 Compose 网络里的服务名访问应用，而不是本文件的 `127.0.0.1` 方案。

**代码更新后必须重启应用容器。** Compose 把源码只读挂载进容器，前端静态文件每次请求都会读到最新文件，但 Node 进程加载的 `backend/src/*.mjs` 不会热更新；只刷新浏览器会出现“新前端调用旧后端”的情况（例如详情接口暂时没有 `sourceReviews`、新管理接口 404）。改完代码后执行 `docker compose restart szms`（或 `docker compose up -d --force-recreate`），再强制刷新页面。

## 启动

```bash
# 已存在 database/data/szms.sqlite 时
docker compose up -d
docker compose ps
docker compose logs -f szms
curl -sS http://127.0.0.1:43118/api/health

# 确认 Caddy 上游指向 127.0.0.1:43118 后 reload
caddy reload --config /etc/caddy/Caddyfile
curl -sS https://szms.agentloom.cn/api/health
```

首次空库时，先通过 Compose 生成数据库和管理员，再启动：

```bash
docker compose run --rm szms node database/scripts/build-v2.mjs
docker compose run --rm szms node database/scripts/create-user.mjs --name 管理员 --role admin --label 初始管理员
docker compose up -d
```

管理员邀请码明文只显示一次，请保存好。

## 从旧的 DSH 后台进程切换

如果当前线上仍由 DSH 会话里的 Node 进程提供服务：

1. 先停掉旧 Node，确认宿主机 `43118` 没有被其他进程监听；
2. 再执行 `docker compose up -d`；
3. 把宿主机 Caddy 的上游改为 `127.0.0.1:43118` 并 reload；
4. 检查 `/api/health`、首页、`/explore` 和 TLS 证书。

**不要同时运行两个应用实例写同一个 SQLite 文件。**

## 数据持久化、旧库升级与源更新

- 运行库是宿主机持久目录里的单个 SQLite 文件；建议通过 `SZMS_DB_PATH` 指向代码目录之外的独立数据目录，避免代码更新时误删。
- 运行库使用 WAL；服务内默认每 24 小时做一次在线备份（`SZMS_BACKUP_INTERVAL_HOURS`，设为 `0` 关闭；备份目录 `SZMS_BACKUP_DIR`）。服务内备份依赖容器存活，宿主级定时备份更稳。
- 手动备份：`pnpm backup:db`（`VACUUM INTO` + 完整性检查 + 保留期清理）。
- **已有旧版 VPS 库升级（必读）**：`backend/src/server.mjs` 启动时会自动校验全部 25 张表与 `shop_stats` 关键列（如 `site_checkin_count`、`legacy_like_count`）；若旧库未迁移会直接报错并拒绝启动，防止运行期 API 报 500。升级代码引入新表时，先停服务，运行一键幂等迁移（默认先自动备份）再启动：
  ```bash
  docker compose stop szms
  docker compose run --rm szms node database/scripts/migrate-all.mjs
  docker compose up -d
  ```
  也可按需单独执行 `migrate-votes.mjs`（含 `guest_recommendation_votes`/`shop_checkins`/`shop_stats` 升级）、`migrate-reviews.mjs`、`migrate-wechat.mjs`、`migrate-source-reviews.mjs`；原表追评还要用 `approve-source-commenters.mjs` 批准昵称（可用 `--no-backup` 跳过额外备份）。
- 更新源数据：`pnpm sync:db`。它默认先备份，再增量 upsert 源店铺/推荐/报告；消失的源行标记 `hidden`，源表恢复时自动复活（仅保留 `merged` 状态），社区/游客表和用户内容完整保留。`pnpm build:db` 只用于全新空库，有管理员/用户/游客数据的库会被保护逻辑拒绝。
- 可选定时自动同步腾讯文档：Node 服务默认关闭自动轮询（`SZMS_SYNC_INTERVAL_HOURS=0`）；如需开启，可在宿主机 `.env` 显式设置 `SZMS_SYNC_INTERVAL_HOURS=6` 并重启容器（内容未变不写库；有变更时先自动备份再增量同步）。同时强烈建议在 `.env` 配置强随机 `SZMS_GUEST_SECRET` 用于签名游客 Cookie。
- 如果宿主机没有 Node/pnpm，可通过 Compose 运行同等脚本：`docker compose run --rm szms node database/scripts/fetch-sheet.mjs`、`docker compose run --rm szms node database/scripts/import-source.mjs`、`docker compose run --rm szms node database/scripts/backup-db.mjs`。原表追评示例：`docker compose run --rm szms node database/scripts/migrate-source-reviews.mjs`，再 `docker compose run --rm szms node database/scripts/approve-source-commenters.mjs 星野 火鸡味锅巴`（昵称按管理员确认的名单替换）；源昵称和已有账号不同名时加 `--alias 牛蛙刺身=牛蛙`。

## 排障

- **TLS 握手报 `internal error`**：通常发生在 Caddy 到 Node 之前。先查 DNS、80/443 可达性和 Caddy 的 ACME 日志。
- **证书正常但返回 502**：Caddy 正常，但 upstream 连不上。检查 `docker compose ps`、`docker compose logs szms`，以及 Caddy 上游是否为 `127.0.0.1:43118`。
- **502 且端口没有监听**：确认 Compose 已启动；检查 43118 是否被旧 Node 占用；检查数据目录权限是否导致容器退出。
- **宿主机 Caddy 写 `127.0.0.1:43118` 却访问不到**：确认 Caddy 在宿主机运行（不是另一个隔离网络的容器）。如果 Caddy 也容器化，应改用 Compose 内部服务名。
- **容器日志报数据库不可写**：容器以 UID 1000 运行；检查 `database/data` 和 `database/backups` 的属主/权限，或调整 Compose 的 `user`。
- **Caddy 返回 308**：很多配置会把 80 重定向到 443；以最终 HTTPS 响应和证书为准。

## 文件

| 文件 | 用途 |
| --- | --- |
| [docker-compose.yml](../docker-compose.yml) | 只启动 Node 应用；发布 `127.0.0.1:43118`；不包含 Caddy |
| [deploy/Caddyfile](../deploy/Caddyfile) | 宿主机 Caddy 站点块（反代到回环端口） |
| [deploy/Caddyfile.local-test](../deploy/Caddyfile.local-test) | 不改 DNS 的本地 Host 路由验证（监听 43119） |
| [deploy/README.md](../deploy/README.md) | 宿主机 Caddy 接入、启动与排障 |
| [deploy/szms.service](../deploy/szms.service) | 不使用 Compose 时的 systemd 备选示例 |

## 微信登录配置（可选）

代码已经支持两条通道；没有配置时，登录页不会显示微信登录按钮。两条通道可以只开一条，也可以同时开启：

- **服务号网页授权**（用户在微信客户端内打开网页）：需要已认证的服务号；在服务号后台把 `szms.agentloom.cn` 加到「网页授权域名」，并按微信要求把校验文件放到网站根目录。
- **微信开放平台网站应用**（PC 扫码/快速登录）：需要审核通过的网站应用和开发者资质；在开放平台配置授权回调域名。

在宿主机项目目录创建 `.env`（不会进入 Git），参考 [.env.example](../.env.example)：

```dotenv
SZMS_PUBLIC_ORIGIN=https://szms.agentloom.cn
SZMS_WECHAT_SERVICE_APP_ID=
SZMS_WECHAT_SERVICE_APP_SECRET=
SZMS_WECHAT_WEBSITE_APP_ID=
SZMS_WECHAT_WEBSITE_APP_SECRET=
```

OAuth 回调地址为 `https://szms.agentloom.cn/api/auth/wechat/callback`。配置后重建/重启应用容器；`GET /api/auth/providers` 应返回对应通道为 `true`。AppSecret 只放宿主机 `.env` 或 secret 文件，不要发聊天、不要提交仓库。

微信首次登录会自动注册成员；登录页的邀请码输入框在微信登录时可填，用来认领管理员预建的角色账号。微信自动注册的用户不会自动生成备用登录码，用户可在账号页主动生成或重置；管理员也可以在工作台的用户列表里为某个用户生成或重置登录码（新码只显示一次，旧码立即失效）。
