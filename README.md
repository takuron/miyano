# miyano

miyano 是一套服务器探针与监控面板。当前已初始化两个项目，采集、上报和面板业务仍待实现。

| 项目 | 角色 | 技术栈 |
|---|---|---|
| [MiyaNoSuzu](suzu/) | Agent，负责采集和上报设备快照 | Rust 2024、Cargo |
| [MiyaNoKagami](kagami/README.md) | Board，负责接收快照和展示状态 | SvelteKit、TypeScript、Cloudflare Workers、D1、KV |

双方按 [miyano 通信协议 v1（草案）](protocol/README.md) 交互。

## 部署 MiyaNoKagami

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/takuron/miyano/tree/main/kagami)

按钮从公开的 `main` 分支复制 `kagami/`，在你的 Cloudflare 账户中部署面板并配置 D1 和 KV。当前部署的是面板骨架。探针需要在被监控设备上单独运行。

## 运行 MiyaNoSuzu

探针采集范围见[首版探针参数](suzu/docs/probe.md)，常驻上报设计见 [TOML 配置草案](suzu/docs/config.md)和[配置模板](suzu/docs/config.example.toml)。当前程序尚未读取配置。在仓库根目录运行 Rust 示例程序。

```sh
cargo run --manifest-path suzu/Cargo.toml
```

## 开发 MiyaNoKagami

使用 Node.js 24 或 26 和 pnpm 12。首次安装后启动支持热更新的开发服务器。

```sh
cd kagami
pnpm install --frozen-lockfile
pnpm dev
```

在 `kagami/` 中执行 `pnpm preview` 可用本地 Workers 运行时预览，执行 `pnpm run deploy:check` 可预演部署。两种开发模式共享本地 D1 和 KV，无需 Cloudflare 账户。详见[开发与部署说明](kagami/README.md)。
