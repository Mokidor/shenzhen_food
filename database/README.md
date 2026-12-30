# database/

数据链：

```text
腾讯文档快照 JSON
   → build-db.mjs（v1 归一化 staging，legacy）
   → build-v2.mjs（店铺归并 + 推荐/报告拆分）
   → data/szms.sqlite（v2 运行库，当前线上读取）
```

后端只读 SQLite；页面运行时不会访问腾讯文档。

## 入口

```bash
# 1. 抓取快照（可选；仓库已有当前快照）
node database/scripts/fetch-sheet.mjs
# 2. 全新空库：生成 v2 运行库
pnpm build:db
# 已有用户/社区数据：增量同步源快照（保留社区数据，默认先备份）
pnpm sync:db
# 手动在线备份
pnpm backup:db
```

- `scripts/fetch-sheet.mjs`：读取文档页面拿子表列表和匿名 Cookie，再请求每个 tab 的 `opendoc` JSONP；返回的 `padSubId` 必须等于请求 tab，否则该 tab 记为失败，不会冒充成功。
- `scripts/sheet-codec.mjs`：解压 `related_sheet` 的 zlib/base64 数据，遍历 protobuf-like 的共享字符串表与稀疏单元格。
- `scripts/build-db.mjs`：把快照归一化成 v1 staging（legacy）；仍是 `build-v2.mjs` 的输入。`pnpm build:legacy` 可单独运行。
- `scripts/build-v2.mjs`：把 v1 推荐行拆成规范店铺、推荐记录和避雷报告，生成 `data/szms.sqlite`，并复制分类/区域/攻略/来源元数据。
- `scripts/import-source.mjs`：把新快照增量合并进运行库；源行按稳定 id upsert，消失的源行标记 `hidden`，社区表和用户内容不动；导入前默认备份，合并后按批准映射重建 `source_reviews`。
- `scripts/source-reviews.mjs`：按源表列位置区分推荐正文与追评；`scripts/approve-source-commenters.mjs`（`pnpm approve:commenters`）把批准的原表昵称映射到账号并抽取命名追评，可用 `--alias 原表昵称=账号显示名` 复用已有账号；`scripts/migrate-source-reviews.mjs` 创建追评相关表。
- `scripts/backup-db.mjs`：用 `VACUUM INTO` 做一致性在线备份，按保留期清理旧备份。
- `scripts/create-user.mjs`：创建成员/审核员/管理员并打印一次性邀请码；用于初始化第一个管理员。
- `schema.sql`：v1 legacy 表（仅供 staging 和旧测试）。
- `schema-v2.sql`：v2 运行库 schema。
- `source/sheet-data.json`：当前快照（唯一原始输入）。
- `test/import.test.mjs`：v1 归一化检查；`test/v2.test.mjs`：v2 建库与归并检查；`test/import-source.test.mjs`：增量导入；`test/source-reviews.test.mjs`：追评分拣、批准映射与抽取重建；`test/backup.test.mjs`：备份、WAL 与自动备份调度。

> `build-v2.mjs` 是全新空库的整库构建器。它检测到目标库已有 `users / invite_codes / auth_identities / oauth_states / sessions / submissions / recommendation_votes / legacy_shop_votes / votes / shop_reviews / source_commenter_accounts / source_reviews / moderation_log` 或 `origin = user/admin` 的内容时会拒绝覆盖。运行库已有真实管理员账号，**源数据更新请用 `pnpm sync:db`，不要运行整库重建**。`sync:db` 会先把源内容构建到影子库，再在单事务里合并；移除的源行标记 `hidden`，不物理删除。

## v2 当前口径

| 项目 | 数值 |
| --- | --- |
| 子表 | 20 |
| 推荐记录 `recommendations` | 276 |
| 规范店铺 `shops` | 286 家活跃 + 2 条合并跳转旧店铺（262 家有推荐 + 24 家黑榜-only；41 家为饮品/零食品牌级） |
| 可检索店铺 | 262（美食 219 / 饮品 17 / 零食 24 / 休闲娱乐 2） |
| 推荐人 | 82 位（原名保留在推荐记录，不转账号） |
| 点赞 | 15（子表点赞 6 + 登记动作 9）；页面展示时并入“夯”（另有原表夯 16）；网站评价在 `recommendation_votes` 中按 `value = 1 / -1` 保存，逐条推荐汇总，旧整店票留在 `legacy_shop_votes` |
| 避雷报告 `reports` | 27 条、26 组；其中 2 条是品牌/范围级提醒 |
| 省钱攻略 | 7 条 |
| 质量快照 | 缺地址 6、缺推荐菜/品名 12、缺推荐人 12、未填店名 1、避雷重复 1 |
| 原表追评 | 批准昵称后，命名追评进入 `source_reviews`，在详情「用户评价」中与网站评价合并分页显示（不展示来源标签）；推荐正文、无名/未批准追评仍在推荐卡 |

- 饮品/零食没有地址的记录按品牌级店铺归并（`shops.scope = 'brand'`）；有具体地址的按分店处理。
- 品牌别名在 `scripts/build-v2.mjs` 的 `BRAND_ALIASES` 中人工确认后维护；当前 `1点点` 并入 `一点点`、`瑞星咖啡` 并入 `瑞幸咖啡`，旧店铺保留为 `status='merged'`、`merged_into` 指向规范店铺的跳转记录。其他写法仍需人工核对，不会自动合并。
- 省钱攻略源表第 5 行的名称是占位符 `x`；`scripts/build-db.mjs` 的 `TIP_NAME_CORRECTIONS` 在构建时把它显示为「美团外卖宝藏券」，`tips.raw` 仍保留原始值。原表更新后可以删除这条覆盖。
- 原表 27 条避雷中，“深圳所有歌志轩拉面”“地铁站所有的新疆烧烤”保存为 `reports.target_kind = 'brand' | 'area'`，不建门店。
- 黑榜-only 店铺不会进入普通首页/检索/搜索，只在黑榜查询中出现。

## v2 表

- 内容：`shops`、`recommendations`、`reports`、`tips`、`categories`、`districts`、`source_tabs`、`about_notes`、`actions`、`likes_entries`、`app_meta`。
- 社区（邀请码、用户、微信身份、OAuth 状态、投稿、审核与审计、按推荐夯/拉评价、文字评价、原表追评映射）：`users`、`invite_codes`、`auth_identities`、`oauth_states`、`sessions`、`submissions`、`moderation_log`、`recommendation_votes`、`legacy_shop_votes`、`shop_reviews`、`source_commenter_accounts`、`source_reviews`。
- 读模型：`shop_stats`、`user_contribution_stats`。

详细模型、迁移步骤和待实施阶段见 [docs/MIGRATION-V2.md](../docs/MIGRATION-V2.md)。旧的设计说明见 [docs/DESIGN.md](../docs/DESIGN.md)。

> `database/data/szms.sqlite` 是运行库；不要直接编辑。改口径请改快照 / 导入器，然后跑 `pnpm sync:db` 和测试。`database/data/shenzhen-food.sqlite` 是 v1 legacy 构建产物，保留用于对比和回退，不是当前线上库。
