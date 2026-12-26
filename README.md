# miyano

miyano 是一套服务器探针与监控面板。探针已实现启动信息缓存、周期采样和分目标签名上报。面板后端已实现 WSS 和 HTTPS POST 接收、签名 ACK 和 D1 存储。监控展示仍待实现。

| 项目 | 角色 | 技术栈 |
|---|---|---|
| [MiyaNoSuzu](suzu/) | Agent，负责采集和上报设备快照 | Rust 2024、Cargo |
| [MiyaNoKagami](kagami/README.md) | Board，负责接收快照和展示状态 | SvelteKit、TypeScript、Cloudflare Workers、D1、KV |

双方按 [miyano 通信协议 v1（草案）](protocol/README.md) 交互。

## 部署 MiyaNoKagami

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/takuron/miyano/tree/main/kagami)

按钮从公开的 `main` 分支复制 `kagami/`，在你的 Cloudflare 账户中部署面板并配置 D1 和 KV。接收探针数据还需单独配置入口、主密钥、迁移和设备。探针需要在被监控设备上单独运行。

## 运行 MiyaNoSuzu

在仓库根目录运行本地调度循环，无需配置真实设备凭证。

```sh
cargo run --manifest-path suzu/Cargo.toml -- --config suzu/docs/config.example.toml
```

启动时缓存静态信息，每轮尝试读取全部已实现的动态指标。即使没有配置 Board 或权限为 `none`，也会生成一份完整的[进程内快照](suzu/src/data/snapshot.rs)。各 Board 的权限只控制发送内容，主机名仍需逐项授权才能上报。

[主循环](suzu/src/controller/runtime.rs)启动即触发一次，之后休眠到最近一次采样或汇报到期。本地周期由 `sample_interval_secs` 控制（默认 10 秒），各 Board 另按自己的 `report_interval_secs` 读取最新快照，不会触发额外采集。CPU 使用率、IO 和网络速率等差分指标从第二次有效观测开始提供。当前固定声明正常状态 8，尚未读取状态 JSON。

要启用汇报，请复制[配置模板](suzu/docs/config.example.toml)，取消顶层 `device_uuid` 的注释并填写登记值。每个 `[[boards]]` 只需填写 `base_url` 和 `psk_base64`，其余选项可省略，见[最小配置](suzu/docs/config.md#2-单个和多个-board)。旧版只配权限的目标需补齐凭证或移除。每个 Board 有独立异步任务，所有目标共用一个网络工作线程。默认 `use_websocket = true`，WSS 建连遇到可重试错误时立即尝试 HTTPS POST。设为 `false` 时只发 POST。收到验签通过且匹配的确认后不再重发。

Suzu 每次收到 HTTP 403 都会在标准错误中提示检查访问规则，并按[重试策略](protocol/transport.md#8-异常响应和处理)继续尝试。401 仍停止该目标，429 暂停两条通道。此调整兼容现有 v1 面板，无需更改配置。

默认只接受 HTTPS 父入口。仅在隔离测试中使用 `--insecure-report-debug`，它对所有目标关闭 TLS 证书验证，并允许显式配置 HTTP 父入口。不要使用真实凭证或敏感数据。

默认静默采样。添加 `--sample-debug` 可在每次发布后查看本地快照，按 Ctrl+C 停止。调试和发布构建均支持该选项。也可以使用 `--采集Debug`。本地输出包含主机名、私网地址等所有已采集字段的原值和网络累计读数。

```sh
cargo run --manifest-path suzu/Cargo.toml -- --sample-debug --config suzu/docs/config.example.toml
```

配置查找顺序为 `--config` 指定的路径、系统默认路径、可执行文件同目录的 `config.toml`。Unix 系统（含 Linux）默认使用 `/etc/miyanosuzu/config.toml`，Windows 默认使用 `%ProgramData%\miyanosuzu\config.toml`。仅在文件不存在时回退。

[实时采集](suzu/docs/probe.md)覆盖主机运行时间、探针自身、CPU、负载、内存、Swap、磁盘和网络。Linux 还采集 PSI 和 cgroup v2。可用 `[network]` 指定网卡及主要私网地址。快照记录本地采样完成时间 `agent.sampled_at`，生成报告时另取 `reported_at`。

详见 [Suzu 项目结构设计](suzu/docs/architecture.md)、[TOML 配置草案](suzu/docs/config.md)、[配置模板](suzu/docs/config.example.toml)和[首版探针参数](suzu/docs/probe.md)。

## 开发 MiyaNoKagami

使用 Node.js 24 或 26 和 pnpm 12。首次安装后启动支持热更新的开发服务器。

```sh
cd kagami
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm test
pnpm dev
```

在 `kagami/` 中执行 `pnpm preview` 可用本地 Workers 运行时预览，执行 `pnpm run deploy:check` 可预演部署。两种开发模式共享本地 D1 和 KV，无需 Cloudflare 账户。详见[开发与部署说明](kagami/README.md)。

也可用面板自带的[本地上报调试流程](kagami/README.md#本地上报调试)验证 WSS 握手、HTTPS 首报、跨通道重传、签名 ACK 和数据写入。
