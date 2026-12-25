# MiyaNoKagami

MiyaNoKagami 是 [miyano](https://github.com/takuron/miyano) 的监控面板。SvelteKit 在 Cloudflare Workers 上处理服务端渲染和动态请求，Workers Static Assets 提供静态文件。当前项目已接通本地运行环境，尚未实现探针上报和监控展示。

[后端设计草案](docs/ingestion.md)说明周期上报接收、定时 HTTP 请求、数据分析与轮换，以及验收计划。设备快照、历史流量差分、加密凭证和全局配置的字段与建表 SQL 见 [D1 数据库字段规范](docs/database.md)。

## 本地开发

以下命令在 `package.json` 所在目录运行。使用 Node.js 24 或 26 和 pnpm 12，首次安装执行 `pnpm install --frozen-lockfile`。

| 命令 | 用途 |
|---|---|
| `pnpm dev` | Vite 热更新，默认地址为 http://localhost:5173 。开发首页会检查 D1 查询和 KV 读取 |
| `pnpm check` | 检查 TypeScript 和 Svelte 组件 |
| `pnpm build` | 通过 Cloudflare 适配器生成 Worker 入口和静态文件 |
| `pnpm preview` | 执行 `wrangler dev --local`，自动构建并在本地 Workers 运行时预览，默认地址为 http://localhost:8787 |
| `pnpm run deploy:check` | 构建并用 Wrangler 预演打包，检查资源和绑定，不上传 |
| `pnpm run deploy` | 将 Worker 和静态文件发布至当前登录的 Cloudflare 账户 |

[wrangler.jsonc](wrangler.jsonc) 的 `build.command` 负责调用 `pnpm run build`。预览和部署都可以从干净的检出目录开始，无需提交 `.svelte-kit/`。入口是 `.svelte-kit/cloudflare/_worker.js`，同目录的 `.assetsignore` 将服务端入口排除在公开静态文件之外。

## 存储与绑定

Vite 通过 [SvelteKit 适配器](svelte.config.js) 获取本地绑定，Wrangler 预览直接运行 Worker。两者共享 `.wrangler/state/` 下的本地 D1 和 KV，重启后数据保留。线上数据与本地数据独立。旧版 Pages 配置曾使用占位 ID，切换后 Wrangler 可能为本地绑定使用新的存储空间。

| 绑定 | 用途 |
|---|---|
| `DB` | D1 关系数据库，当前尚未定义业务表 |
| `CACHE` | KV 命名空间，用于可重建的缓存 |
| `ASSETS` | Workers 静态资源绑定，由适配器处理 |

在 `+page.server.ts` 或 `+server.ts` 中通过 `platform.env.DB` 和 `platform.env.CACHE` 使用存储，见[绑定类型](src/app.d.ts)和[开发首页](src/routes/+page.server.ts)。不要在客户端或预渲染时访问这些绑定。开发密钥可放在 Git 忽略的 `.dev.vars` 中。

## 部署到 Cloudflare Workers

### 复制面板到自己的账户

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/takuron/miyano/tree/main/kagami)

[官方部署按钮](https://developers.cloudflare.com/workers/platform/deploy-buttons/)要求源仓库公开，并将 `main` 分支的 `kagami/` 作为新仓库根目录。确认 Worker 名称和存储资源后部署。新仓库只包含面板，后续更新需自行同步上游变更。

### 直接关联整个 miyano 仓库

在 Workers Builds 连接 GitHub 仓库，根目录设为 `kagami`，生产分支设为 `main`。若使用按钮生成的独立仓库，根目录保持仓库根。Worker 名称应与配置文件中的 `name` 一致。部署命令使用 `pnpm exec wrangler deploy`，单独的构建命令留空，避免重复构建。

### 从本机发布

首次运行 `pnpm exec wrangler login`，确认目标账户后执行 `pnpm run deploy`。只检查构建时使用 `pnpm run deploy:check`。

### 首次部署的存储资源

配置保留 `DB` 和 `CACHE` 的绑定名，省略资源 ID，使用 [Wrangler 自动创建资源](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning)。通过命令行部署时 Wrangler 可将资源 ID 写回配置文件。通过 Git 部署后应在控制台核对绑定。不要将个人账户的资源 ID 合入公共模板。

已有资源可在自己的部署副本中指定 `d1_databases[0].database_name`、`d1_databases[0].database_id` 和 `kv_namespaces[0].id`。绑定名保持不变，服务端无需修改。若要隔离线上测试和生产数据，给测试环境单独配置资源。

框架与构建环境参考 [Cloudflare SvelteKit 指南](https://developers.cloudflare.com/workers/framework-guides/web-apps/sveltekit/)和 [Workers Builds 版本配置](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/)。
