# 性能优化记录

> 2026-12-22，本地同一台机器、Node 24、运行时库为当前 `database/data/szms.sqlite`。API 测量为 5 次预热后连续 30 次请求的中位数；前后对比都使用同一台机器和同一份数据。线上通过 Caddy 的 `encode zstd gzip` 传输，所以这里记录的是 Node 应用本身的耗时和响应大小，不是浏览器最终下载字节数。

## 1. 优化前后

### API（热读）

| 接口 | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | ---: |
| `GET /api/meta` | 4.55ms | 1.01ms | -78% |
| `GET /api/items?pageSize=24&page=1` | 8.35ms | 1.05ms | -87% |
| `GET /api/items?q=潮汕` | 7.12ms | 0.84ms | -88% |
| `GET /api/items?category=food&district=南山区` | 7.87ms | 0.90ms | -89% |
| `GET /api/items/sheet-shop-9af942885200498d` | 5.93ms | 0.74ms | -88% |
| `GET /api/suggest?q=潮汕&limit=6` | 4.69ms | 0.63ms | -87% |
| `GET /api/warnings` | 1.06ms | 0.72ms | -32% |
| `GET /api/tips` | 0.78ms | 0.58ms | -26% |
| `GET /api/stats` | 11.77ms | 0.59ms | -95% |
| `GET /api/shop-options` | 2.59ms | 0.94ms | -64% |

这里的“优化后”是**同一数据版本下的缓存命中**。投票、评价、审核、同步等写入会让 SQLite 的 `PRAGMA data_version` 变化，下一次读取会清空读缓存并重新计算；第一次读取新数据版本时仍会回源，不会因为缓存拿到旧数据。

### 静态资源

优化前所有静态文件都返回 `Cache-Control: no-cache`，但没有 `ETag` 或 `Last-Modified`，浏览器每次只能重新下载完整文件。现在会返回两者；带 `If-None-Match` 或 `If-Modified-Since` 的重复请求返回 **304，响应体为 0 字节**。例如：

- `/src/pages/explore.js`：11,660 字节 → 304 空响应
- `/src/pages/workspace.js`：38,504 字节 → 304 空响应
- `/src/styles/pages.css`：42,580 字节 → 304 空响应

静态文件仍使用 `no-cache` 加协商缓存，而不是长 `max-age`，这样部署新代码后不需要等缓存过期。

### 首屏 JavaScript

页面改为动态 `import()` 按需加载。以下是从 `frontend/src/main.js` 沿静态 `import` 关系计算出的模块文件总大小，不包含动态加载的页面和 CSS：

| 首屏入口 | 优化前 | 优化后 |
| --- | ---: | ---: |
| 全站入口（`main.js`，原本会把全部页面一起拉进来） | 33 个文件 / 183,506 字节 | 9 个文件 / 33,193 字节 |
| 首页 | 183,506 字节 | 17 个文件 / 69,969 字节 |
| 检索页 | 183,506 字节 | 21 个文件 / 74,933 字节 |
| 详情页 | 183,506 字节 | 19 个文件 / 77,433 字节 |
| 工作台 | 183,506 字节 | 15 个文件 / 80,284 字节 |

也就是说，首次进入任一页面时实际需要的首屏 JS 约减少 **56%–63%**。七个样式文件合计 96,157 字节仍由 `index.html` 加载，未做拆分或压缩；这部分留给后续的构建步骤或按页面拆 CSS。

> 2026-12-25 增加了今天吃什么入口：弹层模块仍按需加载，首页首屏 JS 从 68,655 字节增加到 69,969 字节，仍在 90KB 预算内。

## 2. 做了什么

1. **路由按页面懒加载**：`frontend/src/router.js` 不再静态导入全部页面，每个路由用动态 `import()` 加载；`main.js` 等首个页面渲染完成后再移除启动遮罩，避免空白闪烁。
2. **静态资源协商缓存**：`backend/src/server.mjs` 为 HTML/CSS/JS 等文件计算 `ETag` 和 `Last-Modified`，支持 `If-None-Match` / `If-Modified-Since`，304 时不读取文件、不发送响应体。
3. **SQLite 读取缓存**：`backend/src/repository.mjs` 用 `PRAGMA data_version` 给 `meta`、`stats`、列表、详情、联想建议、攻略、避雷等结果做进程内缓存；数据版本变化就整体失效。服务启动时预热 `meta` 和 `stats`，避免首个访客承担冷计算。
4. **预编译语句缓存**：只读 repository 和可写 community store 都缓存 `db.prepare()` 结果，避免每个请求重新编译 SQL；动态 SQL 数量有上限。
5. **更轻的计数查询**：列表的 `COUNT(*)` 不再走带窗口函数的完整 `BASE_CTE`，而是只用店铺和 `shop_stats` 的轻量 CTE；返回内容与分页查询保持一致。
6. **回归约束**：`frontend/test/performance.test.mjs` 盯住首屏静态 JS 依赖预算和“路由页面必须动态加载”；API 测试校验静态资源 ETag/304；社区测试校验投票后统计缓存失效。

## 3. 验证

- `pnpm test` → **52 pass / 0 fail**
- 临时 `happy-dom` 烟测：
  - 遍历首页、检索、详情、避雷、省钱、看板、数据说明、工作台和 404，`ROUTE SMOKE OK`
  - 从南山区检索滚动到 1300，进入详情再浏览器返回，恢复 1300；点击列表卡片再次进入详情再返回，恢复 700；`SCROLL RESTORE SMOKE OK`
- 静态资源条件请求确认返回 304 且响应体 0 字节。
- 这些烟测脚本只放在临时目录，不是项目依赖，也没有提交。

## 4. 没有做 / 边界

- 这不是“代码砍半、性能 100 倍”：改动集中在真实热点（首屏模块、静态传输、SQLite 重复查询），没有承诺无法测量的数量级。
- 数据构建和 `pnpm sync:db` 原本约 0.6 秒量级，不是当前用户路径的瓶颈，没有改动。
- 没有引入构建器、压缩依赖或新的运行时依赖；Caddy 继续负责外层的 zstd/gzip 压缩。
- 首屏 CSS 仍是一次性加载全部 7 个文件；后续如果引入构建步骤，可以再按页面拆 CSS 或做内容哈希长期缓存。
