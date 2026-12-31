# frontend/

不需要构建或安装依赖；本地由 `backend/src/server.mjs` 提供，线上也可直接通过 Cloudflare Workers Static Assets 或 Cloudflare Pages 提供静态资源。调试时先运行后端，再访问 `http://127.0.0.1:43118`。

```text
index.html                    壳 + 首屏主题初始化 + 样式/模块入口
_headers                      Cloudflare Pages / Workers Static Assets 安全响应头与 CSP
.assetsignore                 Workers Static Assets 上传忽略列表（排除 test/、README、Pages 子目录 404）
src/404.html, assets/404.html Cloudflare Pages 静态子目录 404，保留根 SPA 回退同时让缺失资源返回 404
src/main.js                   构建 header/main/底栏/footer，挂路由
src/router.js                 History API、链接拦截（放行 /api 与 /go）、404、按路由动态加载页面、滚动/焦点
src/api.js                    /api/* 请求
src/components/               搜索联想、分段、视图切换、分页、卡片、骨架/空态、数字滚动、抽选弹层（按需）、管理员同步卡片（按需）、壳
src/pages/                    home / districts / explore / place / warnings / tips / dashboard / about / workspace / notFound
src/lib/                      dom、图标、格式化、区域分布统计、同步摘要、反馈汇总、分页窗口、高亮、explore URL 状态、微信渠道、主题、toast
src/styles/                   tokens / base / layout / components / pages / workspace / mobile
assets/favicon.svg
test/helpers.test.mjs         纯函数与静态配置测试
test/performance.test.mjs     首屏 JS 依赖预算测试
```

- 主题：`data-theme="light|dark"`，由 `theme-init.js` 在样式绘制前设置并同步 `meta[name="theme-color"]`；切换写入 `localStorage`。
- 路由：`/`、`/districts`、`/explore`、`/place/:id`、`/warnings`、`/tips`、`/dashboard`、`/about`、`/workspace`（`/login` 同义）；未知地址显示 404。`/place/:id` 返回店铺聚合详情，多条推荐时展示全部推荐记录。页面模块用动态 `import()` 按路由加载，首屏只下载当前路由需要的页面和依赖。
- 区域分布：`/districts` 独立承接深圳各区实时美食区域分布块（`lib/districtBoard.js`），区分市区各区与深圳市外/深汕合作区及非分区板块，并在顶栏/页脚/移动端底栏提供独立入口。
- 返回位置：`history.scrollRestoration = 'manual'`；每个 history 条目用 `history.state.scrollKey` 保存滚动位置。浏览器返回/前进时，列表页在内容加载完成（页面调用 `ctx.markReady()`）后恢复原来的滚动位置；打开新页面仍从顶部开始，用户主动滚动会取消待恢复的跳转。
- 今天吃什么：首页 Hero 圆盘、首页热词旁与 `/districts` 热词旁的按钮都能打开抽选弹层；弹层模块（`components/randomPicker.js`）按需加载，调用 `/api/random`，支持全部类别/全部区域，或只选一个类别和一个区域；结果可再抽一次或进入详情。
- 会话：`src/session.js` 统一维护 `/api/auth/me` 状态（带版本号防竞态）；写接口带 `X-SZMS-CSRF: 1` 头。
- 搜索联想：最多 6 条、输入防抖、AbortController 取消、`role=combobox/listbox`；默认不预选第 1 项以保留自由词回车提交，方向键/点击选中直接检索；选中时取消待触发防抖避免面板重弹；数据来自 `/api/suggest`；搜到具体推荐时建议文字会带上那道品名/菜名（“店名 · 品名”）。
- 登录与工作台：工作台保留邀请码登录；微信登录按环境自动选择服务号网页授权（微信内）或网站应用扫码（PC），首次登录自动注册成员，邀请码可绑定预建角色账号；登录后可绑定微信，备用登录码按需生成/重置；管理员可在用户列表为其他用户生成或重置登录码（新码只显示一次，旧码立即失效）；成员列表每页 10 人并复用 `components/pager.js` 分页；管理员按需懒加载 `components/adminSyncCard.js` 查看与触发腾讯文档增量同步（`/api/admin/sync`）。
- 免登录评价与打卡：每条推荐卡片上直接提供“夯”和“拉”按钮，详情页整店互动卡提供“去过打卡”按钮；游客无需登录即可直接打卡与给推荐投夯/拉（由后端自动签发 HMAC 签名 `szms_guest` HttpOnly Cookie 并做每 IP 限流）；一人一道一票、一人一店一次打卡，可改选或取消。
- 文字评价：登录用户每店一条，立即公开，可编辑/撤回；管理员在工作台隐藏/恢复。
- 用户评价：输入区（网站用户表单或登录提示）固定在卡片顶部；下方把网站文字评价和 `GET /api/items/:id` 的 `sourceReviews` 合并成一个只读的「全部评价」分页列表，每页 3 条；翻页时只更新列表区域并滚动、聚焦分页按钮。
- 反馈展示：夯 = 原表点赞 + 原表夯 + 网站夯，拉 = 原表拉 + 网站拉，打卡 = 夯 + 拉 + 网站去过打卡；`src/lib/feedback.js` 统一计算。多条推荐的店在卡片和详情中逐条显示各自计数，整店合计单独标注。
- 多条推荐：Explore 卡片列出该店全部推荐并高亮搜索命中的那条，点击会带 `?rec=` 定位到详情中的对应推荐；详情按“推荐”卡片展示品名、推荐人、备注、单条夯/拉和该条来源行。
- 地图：普通店铺的“地图里看看”走 `/go/map/:id`，由后端解析百度首条结果坐标；源表显式地图短链直接打开。
- Explore 状态：全部进 URL（`q/category/district/sort/page/view`），加载 `meta` 后自动丢弃非法 `district` 参数并归一化 URL；移动端强制列表视图。
- 移动端：安全区适配、移动端标题与表单缩放；详情页在单列布局下先展示整店汇总与基本信息，再展示逐条推荐（每条带夯/拉按钮）和文字评价；见 `src/styles/mobile.css`。
- 复用设计知识库的模式和偏差记录见 [docs/DESIGN.md](../docs/DESIGN.md#组件与设计知识库对应)。

```bash
node --test frontend/test/helpers.test.mjs frontend/test/performance.test.mjs
```
