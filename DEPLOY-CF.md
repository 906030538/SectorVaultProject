# Cloudflare Pages 部署

本分支（`cf`）适配 Cloudflare Pages，相较 GitHub Pages 部署的额外能力：

1. **Pages Functions 反向代理 GitHub OAuth 端点**——解决 `github.com/login/*` 无 CORS 导致浏览器无法直连的问题；
2. **SPA 回退返回 200**（`functions/[[path]].ts`）——未命中静态资源时回退 `404.html`（页面内路由组件自激活），比 GitHub Pages 的 404 方案对 SEO 更友好。

## 目录结构

```
functions/
  [[path]].ts              # 根捕获：未命中静态资源时回退 404 页内容（HTTP 200，页面内路由自激活）
  gh-oauth/[[path]].ts     # POST /gh-oauth/device/code、/gh-oauth/access_token → github.com/login/*
  oauth/env.ts             # GET /oauth/env：下发各平台 clientId
  oauth/[platform]/token.ts # POST /oauth/{gitee|atomgit}/token：token 交换代理
  api/video-info.ts         # GET /api/video-info：读取 B 站 / YouTube 视频信息（编辑器「读取信息」）
public/
  _routes.json             # Functions 生效路径（上述前缀 + 裸路径）
public/deployment.json   # 索引源与 OAuth 配置
```

### 不要使用 astro adapter

本站是纯静态输出（已知路径构建期预渲染，未知路径靠 `functions/[[path]].ts` SPA 回退），
没有 SSR 路由。给 `astro.config.mjs` 加 `adapter: cloudflare()` 会导致：

1. 无 SSR 路由时适配器**不产出 `_worker.js`**（worker 路由不存在）；
2. 产物被改成 `dist/client/` 嵌套结构，而 Pages 输出目录是 `dist`，所有资源路径错位、
   `_routes.json` 不在输出根目录而失效；
3. 即使将来产出 `_worker.js`，Pages 会因 `_worker.js` 优先而**忽略整个 `functions/` 目录**，
   OAuth 代理全部失效——两套机制互斥，需把 OAuth 逻辑搬进 Astro API 路由才行。

## 部署步骤

1. Cloudflare Dashboard → Workers & Pages → Create → Pages → Connect to Git，选择本仓库 `cf` 分支；
2. 构建配置：
   - Framework preset：**Astro**
   - Build command：`npm run build`
   - Build output directory：`dist`
3. OAuth 配置（**密钥全部走 Pages 环境变量，不进 deployment.json**）——
   Pages → Settings → Variables and Secrets 添加：

   | 变量                                                      | 用途                                                                        |
   | --------------------------------------------------------- | --------------------------------------------------------------------------- |
   | `OAUTH_GITHUB_APP_ID`                                     | GitHub App 设备授权流（`/gh-oauth/*` 透传，无需 secret）                    |
   | `OAUTH_GITHUB_CLIENT_ID` + `OAUTH_GITHUB_CLIENT_SECRET`   | GitHub OAuth 网页流（token 交换在 `/oauth/github/token` 服务端注入 secret） |
   | `OAUTH_GITEE_CLIENT_ID` + `OAUTH_GITEE_CLIENT_SECRET`     | Gitee OAuth（token 交换在服务端代理完成）                                   |
   | `OAUTH_ATOMGIT_CLIENT_ID` + `OAUTH_ATOMGIT_CLIENT_SECRET` | AtomGit OAuth（同上）                                                       |

   - 前端经 `GET /oauth/env` 获取配置（github 返回 `appClientId` / `clientId` 两套凭据，secret 永不下发）；
   - GitHub 设备流走 `/gh-oauth/*`（client_id = App ID）；GitHub OAuth 网页流 token 交换走 `POST /oauth/github/token`（服务端注入 secret）；
   - Gitee / AtomGit 的 token 交换走 `POST /oauth/{platform}/token`（Functions 注入 secret 后转发上游）；
   - 本地开发在仓库根放 `.dev.vars`（已被 .gitignore 排除）写入同名变量；
4. 视频信息缓存（可选，建议开启）——Pages → Settings → Bindings → Add → **KV namespace binding**：

   | 变量名      | KV namespace              | 用途                                                         |
   | ----------- | ------------------------- | ------------------------------------------------------------ |
   | `svp_video` | `svp_video`（没有就新建） | `/api/video-info` 的结果缓存，同一条视频一天内只向 B 站请求一次 |

   不绑定也能用，只是每次点击「读取信息」都会请求上游；
5. 若使用回调式 OAuth（`/login/github`），GitHub App 的回调地址填 `https://<域名>/login/github`；
   Gitee / AtomGit 应用的回调地址填 `https://<域名>/login/{platform}`。

## 视频信息读取接口（`/api/video-info`）

投稿编辑器标题旁的「从视频获取」按钮打开一个链接输入框，调用本接口后把视频的标题、简介、
标签填进空着的表单字段，并把视频的发布时间填入空着的「投稿时间」（按浏览器本地时区显示；
编辑已有稿件时投稿时间不可修改，不会填写）。读取成功后输入框关闭，视频的规范链接（B 站为
BV 号的网页地址，YouTube 为 `watch` 地址）加入「视频站链接」。只读取公开信息，不使用任何账号凭据。

- `GET /api/video-info?url=<视频链接>`：接受 `bilibili.com/video/BV…` 或 `/video/av…` 链接、`b23.tv`
  短链、单独的 BV 号 / AV 号（如 `BV1GJ411x7h7`、`av170001`），以及夹着编号或链接的分享文本；
  YouTube 支持 `watch` / `youtu.be` / `shorts` / `embed` / `live` 链接。返回的 `id` 统一为 BV 号；
- B 站会拦截 Cloudflare 标准请求附带的标识头（2026-12-28 东京节点实测返回 412），
  接口在标准请求拿不到数据时自动改用 TCP 直连（`cloudflare:sockets`）；
- 版权类视频（如唱片公司上传的 MV）在海外出口不可见，返回 `404 video_not_found`，
  前端提示手动填写；投稿人自己上传的视频不受影响；
- 需要写进 `public/_routes.json` 的 `include`（已加），否则 Cloudflare 不会对该路径启用 Functions；
- 缓存键：B 站一律用 BV 号（`video-info-bili-BV…`），YouTube 用视频 ID（`video-info-youtube-…`），
  记录里同时保存 BV 号与 AV 号（`bvid` / `aid`）。用 AV 号请求时会先向上游换算出 BV 号再查缓存，
  所以 AV 号请求在缓存命中时仍有一次上游访问。键名只用字母、数字和连字符，与 ESA 入口共用同一套键名。

## 本地验证

```bash
npm run build
npx wrangler pages dev dist
# 带上 KV 绑定，验证视频信息缓存（第二次请求 cached 应为 true）
npx wrangler pages dev dist --kv svp_video
```

`wrangler pages dev` 会自动编译当前目录下的 `functions/`（无需 `--functions` 参数），
并读取 `.dev.vars` 注入环境变量。访问 `http://localhost:8788`。

> 若报错 "deploy configuration at .wrangler/deploy/config.json ... does not exist"，
> 删除 `.wrangler/deploy/` 即可——那是 astro cloudflare adapter 构建时写入的残留。

## 与 GitHub Pages 部署的差异

| 项           | main（GitHub Pages）                 | cf（Cloudflare Pages）        |
| ------------ | ------------------------------------ | ----------------------------- |
| 部署工作流   | `.github/workflows/deploy-pages.yml` | Pages Git 集成（免配置）      |
| SPA 回退     | 404.html（HTTP 404）                 | functions/view.ts（HTTP 200） |
| GitHub OAuth | 需自备代理（CORS 限制）              | `/gh-oauth/*` 内置代理        |
| base 路径    | `/SectorVaultProject`（项目页）      | 根路径（无需 ASTRO_BASE）     |
