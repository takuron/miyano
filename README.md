# miyano

miyano 是一套服务器探针与监控面板。探针已实现启动信息采集、本地采样调度和分目标字段准备，动态指标、网络上报和面板业务仍待实现。

| 项目 | 角色 | 技术栈 |
|---|---|---|
| [MiyaNoSuzu](suzu/) | Agent，负责采集和上报设备快照 | Rust 2024、Cargo |
| [MiyaNoKagami](kagami/README.md) | Board，负责接收快照和展示状态 | SvelteKit、TypeScript、Cloudflare Workers、D1、KV |

双方按 [miyano 通信协议 v1（草案）](protocol/README.md) 交互。

## 部署 MiyaNoKagami

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/takuron/miyano/tree/main/kagami)

按钮从公开的 `main` 分支复制 `kagami/`，在你的 Cloudflare 账户中部署面板并配置 D1 和 KV。当前部署的是面板骨架。探针需要在被监控设备上单独运行。

## 运行 MiyaNoSuzu

在仓库根目录运行本地调度循环，无需配置真实设备凭证。

```sh
cargo run --manifest-path suzu/Cargo.toml -- --config suzu/docs/config.example.toml
```

启动时尝试读取全部已实现的本机字段，包括主机名。即使没有配置 Board 或权限为 `none`，也会生成一份完整的[进程内快照](suzu/src/data/snapshot.rs)。各 Board 的权限只控制发送内容，主机名仍需逐项授权才能上报。

[主循环](suzu/src/controller/runtime.rs)启动即触发一次，之后每秒唤醒检查。本地周期由 `sample_interval_secs` 控制（默认 10 秒），各 Board 另按自己的 `report_interval_secs` 在内存中准备字段，同时到期的目标共用一次观测。当前只有静态指标，观测时复用启动快照。调试构建只提示触发、目标数和本地字段数，不打印字段值。按 Ctrl+C 停止。当前尚未读取状态 JSON 或连接 Board。

配置查找顺序为 `--config` 指定的路径、系统默认路径、可执行文件同目录的 `config.toml`。Unix 系统（含 Linux）默认使用 `/etc/miyanosuzu/config.toml`，Windows 默认使用 `%ProgramData%\miyanosuzu\config.toml`。仅在文件不存在时回退。

详见 [Suzu 项目结构设计](suzu/docs/architecture.md)、[TOML 配置草案](suzu/docs/config.md)、[配置模板](suzu/docs/config.example.toml)和[首版探针参数](suzu/docs/probe.md)。

## 开发 MiyaNoKagami

使用 Node.js 24 或 26 和 pnpm 12。首次安装后启动支持热更新的开发服务器。

```sh
cd kagami
pnpm install --frozen-lockfile
pnpm dev
```

在 `kagami/` 中执行 `pnpm preview` 可用本地 Workers 运行时预览，执行 `pnpm run deploy:check` 可预演部署。两种开发模式共享本地 D1 和 KV，无需 Cloudflare 账户。详见[开发与部署说明](kagami/README.md)。
