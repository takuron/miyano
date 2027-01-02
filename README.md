# miyano

miyano 是一套服务器探针与监控面板。探针已实现启动信息缓存、周期采样和分目标签名上报；已支持按目标确认区间流量，往返耗时指标尚未实现。面板后端已实现 WSS 和 HTTPS POST 接收、签名 ACK 和 D1 存储。[数据查询 API](kagami/docs/api/query.md) 已支持列表、详情、权限发现、最近历史、趋势和状态点图。[后台巡查](kagami/docs/backend/inspection.md)会为持续缺报的设备补写历史状态，管理员可查询调度健康度。[HTTP 健康探测](kagami/docs/api/http-checks.md)按共享预算错峰请求获准的 HTTPS 服务，提供公开列表、状态散点和统计。[事件通知](kagami/README.md#事件通知)支持按目标订阅状态变化与公告，通过 Cloudflare 邮件或 Telegram 发送。旧开发库需备份并重建。登录、管理和展示页面尚未实现。

| 项目 | 角色 | 技术栈 |
|---|---|---|
| [MiyaNoSuzu](suzu) | Agent，负责采集和上报设备快照 | Rust 2024、Cargo |
| [MiyaNoKagami](kagami/README.md) | Board，负责接收快照和展示状态 | SvelteKit、TypeScript、Cloudflare Workers、Durable Objects、D1、Cache API |

双方按 [miyano 通信协议 v1](protocol/README.md) 交互。各项目的文档分类和实现状态见 [Suzu 文档](suzu/docs/README.md)、[Kagami 文档](kagami/docs/README.md)；通信契约见[协议总览](protocol/README.md)。

[后端收尾清单与决策记录](docs/backend-review.md)汇总本轮交付、保留边界和文档。面板新增[后台列表与诊断](kagami/docs/api/device-admin.md)、[可用率及流量查询](kagami/docs/api/query.md#区间统计与流量)、[运行检查和手动清理](kagami/docs/api/operations.md)。

## 部署 MiyaNoKagami

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/takuron/miyano/tree/main/kagami)

按钮从公开的 `main` 分支复制 `kagami/`，在你的 Cloudflare 账户中部署面板并配置 D1。接收探针数据还需单独配置入口、主密钥、迁移和设备。探针需要在被监控设备上单独运行。

## 运行 MiyaNoSuzu

在仓库根目录运行本地调度循环，无需配置真实设备凭证。

```sh
cargo run --manifest-path suzu/Cargo.toml -- --config suzu/docs/assets/config.example.toml
```

用 `--check-config` 校验指定配置，用 `--sample-once` 只查看一次本地快照。见[单次操作](suzu/docs/guide/config.md#单次操作)和[系统服务建议](suzu/docs/guide/services.md)。升级后 all 目标和已授权起点及计数的目标会新增区间网络数据，禁止发送时屏蔽 `net.window_start`。默认模板不变。

启动时缓存静态信息，每轮尝试读取全部已实现的动态指标。即使没有配置 Board 或权限为 `none`，也会生成一份完整的[进程内快照](suzu/src/data/snapshot.rs)。各 Board 的权限只控制发送内容。

**升级前请检查 `permissions = "all"`。** 该模板现在授权全部可用字段，包括主机名、私网地址和状态公告。若不希望目标收到主机名和私网地址，请设置 `blacklist = ["system.hostname", "network.private_ip"]`。若允许发送，请检查面板的公开策略。按[展示策略](kagami/docs/backend/display.md)，L2 默认隐藏，管理员可以授权公开。

省略 `permissions` 或设为 `"default"` 时，默认发送所有可用的 L0 字段。升级后会多发系统家族、CPU 架构、探针自检结果和 inode 使用率，并停止默认发送 Swap 总量零值。配置格式和 v1 协议不变。需要限制共享范围时，见[权限配置与升级说明](suzu/docs/guide/config.md#3-每个-board-能看到什么)。

各目标实际发送内存、磁盘空间或 Swap 的总量、已用量、可用量中任意两项时，Suzu 会自动省略该资源的使用率，Board 按容量计算。总量为零时按不可用处理。此规则无需配置，直接读取原始报告的程序可按[容量判定规则](protocol/spec/fields.md#5-容量和使用率的判定)计算使用率。

[主循环](suzu/src/controller/runtime.rs)启动即触发一次，之后休眠到最近一次采样或汇报到期。本地周期由 `sample_interval_secs` 控制（默认 10 秒），各 Board 另按自己的 `report_interval_secs` 读取最新快照，不会触发额外采集。CPU 使用率、IO 和网络速率等差分指标从第二次有效观测开始提供。未启用状态文件时声明正常状态 8。

启用 [状态文件](suzu/docs/guide/config.md#4-服务器状态文件)后，每轮本地采样读取一次 `status.json`。旧文件需补上整数版本号，如 `{"version":1,"status":4,"message":"维护中"}`。文件内容非法时声明降级，文件缺失或不可读时跳过本轮采集。`message` 属于 L1，默认模板需要在 `whitelist` 中添加它。

要启用汇报，请复制[配置模板](suzu/docs/assets/config.example.toml)，取消顶层 `device_uuid` 的注释并填写登记值。每个 `[[boards]]` 只需填写 `base_url` 和 `psk_base64`，其余选项可省略，见[最小配置](suzu/docs/guide/config.md#2-单个和多个-board)。旧版只配权限的目标需补齐凭证或移除。每个 Board 有独立异步任务，所有目标共用一个网络工作线程。默认 `use_websocket = true`，WSS 建连遇到可重试错误时立即尝试 HTTPS POST。设为 `false` 时只发 POST。收到验签通过且匹配的确认后不再重发。

Suzu 收到 HTTP 401 或 403 时会提示检查凭证和时钟或访问规则，并按[重试策略](protocol/spec/transport.md#8-异常响应和处理)继续尝试。旧版 Suzu 遇到 401 可能停止该目标，需升级探针才能自动恢复。已建立的 WSS 连接收到 Close 1008 时仍停止该目标。HTTP 429 暂停两条通道，升级被限流时保留待发报告。Suzu 接受最长 24 小时的 `Retry-After`，超过上限则忽略该头，仍至少冷却 60 秒。此调整兼容现有 v1 面板，无需更改配置。

默认只接受 HTTPS 父入口。仅在隔离测试中使用 `--insecure-report-debug`，它对所有目标关闭 TLS 证书验证，并允许显式配置 HTTP 父入口。不要使用真实凭证或敏感数据。

默认静默采样。添加 `--sample-debug` 可在每次发布后查看本地快照，按 Ctrl+C 停止。调试和发布构建均支持该选项。也可以使用 `--采集Debug`。本地输出包含主机名、私网地址等所有已采集字段的原值和网络累计读数。

```sh
cargo run --manifest-path suzu/Cargo.toml -- --sample-debug --config suzu/docs/assets/config.example.toml
```

配置查找顺序为 `--config` 指定的路径、系统默认路径、可执行文件同目录的 `config.toml`。Unix 系统（含 Linux）默认使用 `/etc/miyanosuzu/config.toml`，Windows 默认使用 `%ProgramData%\miyanosuzu\config.toml`。仅在文件不存在时回退。

[实时采集](suzu/docs/guide/probe.md)覆盖主机运行时间、探针自身、CPU、负载、内存、Swap、磁盘和网络。Linux 还采集 PSI 和 cgroup v2。可用 `[network]` 指定网卡及主要私网地址。快照记录本地采样完成时间 `agent.sampled_at`，生成报告时另取 `reported_at`。

详见 [Suzu 文档索引](suzu/docs/README.md)、[项目结构](suzu/docs/overview/structure.md)、[架构设计](suzu/docs/overview/architecture.md)、[TOML 配置](suzu/docs/guide/config.md)、[配置模板](suzu/docs/assets/config.example.toml)和[首版探针参数](suzu/docs/guide/probe.md)。

## 开发 MiyaNoKagami

Board 默认只补入接入延迟。地理与自治系统信息、公网地址均须按大类显式开启。三种连接延迟可逐项屏蔽，见[采集大类、黑名单与公开范围](kagami/README.md#接入观测与采集黑名单)。

[HTTP API v1](kagami/docs/api/http.md) 已支持单管理员登录、刷新、身份查询和注销。[面板设置 API](kagami/docs/api/settings.md) 支持单项读取、部署信息查询、版本化保存与六种[权限模板](protocol/reference/permission-templates.md)。旧开发库需[备份并重建](kagami/docs/backend/database.md#82-分类配置与本地重建)以使用新的单机权限约束。[单机管理 API](kagami/docs/api/device-admin.md) 支持登记机器、读取和修改管理参数、轮换 PSK 及永久删除。认证、管理和查询路径统一使用 `/api/v1/`。例如 `GET /api/v1/devices?all=true` 默认只列公开设备，传有效管理员 Access JWT 可列出全部设备。按[管理员配置说明](kagami/README.md#管理员认证-api)设置三个独立 Secret。升级前将占用 `/api` 或其子路径的探针入口迁出，并同步 Agent。

使用 Node.js 24 或 26 和 pnpm 12。首次安装后启动支持热更新的开发服务器。[初始建表](kagami/migrations/0001_board.sql)包含十一张业务表、巡查起点和历史修订号。调度 DO 缓存每台设备的下次检查期限，缺报时尽力补写最近两个已过宽限期的状态点。更早的开发库见[本地重建说明](kagami/docs/backend/database.md#82-分类配置与本地重建)。

```sh
cd kagami
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm test
pnpm dev
```

在 `kagami/` 中执行 `pnpm preview` 可用本地 Workers 运行时预览，执行 `pnpm run deploy:check` 可预演部署。Vite 只预览页面，认证 API 使用本地 HTTPS Worker 和本地 D1 和 Cache API，无需 Cloudflare 账户。详见[开发与部署说明](kagami/README.md)。

也可用面板自带的[本地上报调试流程](kagami/README.md#本地上报调试)验证 WSS 握手、HTTPS 首报、跨通道重传、签名 ACK 和数据写入。
