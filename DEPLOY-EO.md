# 腾讯云 EdgeOne Pages 部署

本分支（`tx`）适配腾讯云 EdgeOne Pages。`functions/` 目录沿用 Cloudflare Pages Functions
约定（EdgeOne Pages 兼容），OAuth 代理（`/gh-oauth/*`、`/oauth/*`）开箱可用；SPA 路由
需要下述两处适配。

## hash 单页构建（本分支默认，`npm run build:hash`）

为适配**静态托管无法自动回退 404 页**的环境（EdgeOne Pages 即是），本分支默认产物为
hash 单页应用（`edgeone.json` 的 `buildCommand` 已切 `npm run build:hash`，编译参数
`PUBLIC_SVP_ROUTER=hash`）：

- **整站收敛为 `index.html` 单页**：13 个路由宿主全部挂在 index（首页/列表/详情/编辑/
  登录等），路由形如 `/#/view/owner/repo/slug`，站内链接全部 `#/` 前缀——**不依赖任何
  404 回退 / 重写 / 边缘函数兜底**，任何纯静态托管可直接部署；
- `404.html` 与 index 同为整站壳：经 rewrites / 函数兜底送进来的**旧路径外链**
  （`/view/…` 等，`#` 为空）由前端路由回退 pathname 激活，行为与 path 模式回退一致；
- 原 `/about`、`/project` 等静态目录页变为**重定向壳**（`location.replace('/#/about')`，
  查询串并入 hash 查询）——被直接访问时跳进单页；
- **OAuth 网页流在 hash 构建中禁用**（境内托管的 token 交换代理不可靠）：授权对话框仅保留
  PAT 令牌登录与 GitHub App 设备授权（`/gh-oauth/*` 透传，零密钥）；`/login/:platform`
  仍预渲染为真实静态页（四平台各一页）但只显示停用提示，不再执行令牌交换；
- 路由核心在 `src/lib/router.ts`：`registerRoute` 注册激活回调，hash 变化时按初始快照
  重放宿主 DOM 再重新激活（可重复进出）；`#` 为空回退 pathname。path 模式
  （默认 `npm run build`，CF/GH Pages 用）行为不变。

原 edgeone.json 的 `/login` 重写已删除（rewrite 优先级高于静态资源，会劫持真实回调页）；
`/view`、`/user`、`/edit` 重写保留，仅作为站外旧路径链接的入口（重写与函数兜底内容相同）。

## 与 Cloudflare Pages 的行为差异（2026-09 线上实测）

1. **静态托管不自动回退根目录 `404.html`**：CF Pages 对未命中路径自动返回项目 404 页，
   EdgeOne 返回平台默认 404；
2. **函数环境无 `ASSETS` 绑定**：`context.env.ASSETS.fetch` 在 EdgeOne 上访问即抛错，
   平台返回 545 `Error return from script`（`/oauth/*` 等不碰 ASSETS 的函数不受影响）；
3. **`_routes.json` 不生效**：函数按文件模板匹配派发，未列入 include 的路径
   （如任意未知路径）同样会进 `functions/[[path]].ts` 捕获；
4. **优先级：`edgeone.json` rewrites > 静态资源 > Functions**——重写命中的路径不进函数，
   静态资源命中的路径不进函数，双未命中才派发函数（再按更具体者优先）。

### `functions/[[path]].ts` 的适配

- 无 ASSETS 绑定时走纯回退分支：自源 `fetch('/404.html')` 取 404 页内容以 200 返回
  （/404.html 是真实静态资源，静态优先于函数，自源取不会递归回本函数）；带扩展名的
  未命中路径保持纯 404；
- CF（有 ASSETS）保留原逻辑：404 页回退显式请求 `/404.html`（CF 会 308 规范化到
  `/404`，跟随一跳）；无扩展名未命中先补尾斜杠重试目录页。

## edgeone.json（项目根目录）

EdgeOne Pages 仅把 `/*` → `/index.html` 这一样式识别为 SPA fallback
（静态资源与函数优先，全未命中才兜底，不作为普通重写生效）。本站**不能照抄**：

- 本站 SPA 外壳是 `404.html` 而非 `index.html`——路由宿主（view/user/edit/discussion/login
  的路由组件）全部挂在 `src/pages/404.astro`，首页 `index.html` 是落地页没有路由宿主；
  `/*` → `/index.html` 会让 `/view/…` 显示首页内容；
- `/*` → `/404.html` 属普通重写，与函数路由的优先级官方文档未定义，可能劫持
  `/oauth/*`、`/gh-oauth/*` 函数——不使用。

采用**前缀受限重写**：`/view`、`/user`、`/edit`、`/login`（含子路径）→ `/404.html`。
这四个前缀没有任何静态资源、也没有专属函数，任何优先级下结果一致：函数先匹配则由
`[[path]].ts` 回退，重写先匹配则由平台兜底，二者内容相同。

`/discussions` **不进重写**：`/discussions/index.html` 是真实的静态列表页，普通重写
在未定义的优先级下可能劫持它；讨论详情页（`/discussions/<id>`）由 `functions/[[path]].ts`
的回退分支兜住（重写与静态双未命中后进函数，自源取 404 页）。未知路径（如 `/random`）
同样由函数回退，不再返回 545。

## 部署步骤

1. EdgeOne 控制台 → EdgeOne Pages → 创建项目 → 接入 Git，选择本仓库 `tx` 分支；
   构建命令与输出目录已由 `edgeone.json` 声明（`npm run build` → `dist`），控制台可不填；
2. 环境变量（项目设置 → 环境变量，与 Cloudflare Pages 部署一致，密钥不进 deployment.json）：

   | 变量                                                      | 用途                                                     |
   | --------------------------------------------------------- | -------------------------------------------------------- |
   | `OAUTH_GITHUB_APP_ID`                                     | GitHub App 设备授权流（`/gh-oauth/*` 透传，无需 secret） |
   | `OAUTH_GITHUB_CLIENT_ID` + `OAUTH_GITHUB_CLIENT_SECRET`   | GitHub OAuth 网页流（token 交换代理）                    |
   | `OAUTH_GITEE_CLIENT_ID` + `OAUTH_GITEE_CLIENT_SECRET`     | Gitee OAuth                                              |
   | `OAUTH_ATOMGIT_CLIENT_ID` + `OAUTH_ATOMGIT_CLIENT_SECRET` | AtomGit OAuth                                            |

3. 构建失败提示 Node 版本过低时，在 `edgeone.json` 加 `"nodeVersion": "22"`
   （Astro 7 需 Node ≥ 20.3）。

## 线上冒烟清单

- 首页 `/` 正常且导航链接全部为 `/#/…` 前缀；点击导航无整页刷新、标题随路由更新；
- `/#/project`、`/#/article`、`/#/discussions`、`/#/faq?page=…`、`/#/user/<name>`、
  `/#/view/<owner>/<repo>[/slug]` 直接打开与站内点击均激活对应路由；
- 未知 `/#/…` 显示站内 404 文案；旧路径 `/about`、`/project/` 等重定向壳跳进对应 `#/` 路由；
- `/login/<platform>` 返回真实静态页并显示「OAuth 网页登录已停用」提示；授权对话框内
  仅 PAT 与 GitHub 设备授权可用（其余平台无 OAuth 跳转按钮）；
- `/oauth/env` 返回各平台 clientId（函数路由）；
- `/view/<owner>/<repo>/<slug>`、`/user/<name>`、`/edit/…`、`/login/…` 经 edgeone.json
  重写返回 404 页外壳（HTTP 200）且页面内路由组件激活、地址栏不变；
- `/discussions/<id>`、任意未知路径（如 `/random`）经 `[[path]].ts` 回退分支返回
  404 页外壳（HTTP 200）——不再出现 545 `Error return from script`；
- `/about`、`/discussions`、`/new`、`/project` 等静态目录页正常（不被重写劫持）；
- `/_astro/*`、`/icons/*` 静态资源 200，不存在的带扩展名路径保持 404；
- `/gh-oauth/device/code` POST 透传正常；
- `/api/video-info?url=<B 站视频链接>` 返回视频信息 JSON。EdgeOne 没有 `cloudflare:sockets`，
  只能用标准请求访问 B 站：可用则返回 200；被 B 站拦截时返回 `502 upstream_blocked`，
  编辑器会提示手动填写。
  若该路径返回的是网站页面外壳，说明这个函数没有被部署：函数里通过变量名动态加载
  `cloudflare:sockets`（`functions/api/video-info.ts` 的 `openTlsSocket`），不要改回固定写法，
  否则 EdgeOne 打包函数时会因为不认识该模块而报错。

注意：`npx wrangler pages dev dist` 模拟的是 CF 语义（ASSETS 自动做无扩展名映射），
**无法复现** EdgeOne 的差异，回退行为须以线上为准。
