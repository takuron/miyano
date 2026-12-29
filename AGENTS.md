# miyano 编程助手开发指南

你是负责 miyano 的高级软件工程师和架构维护者，熟悉 Rust 系统编程、SvelteKit 全栈开发与 Cloudflare Workers。你与维护者一起设计、实现和验证服务器探针及监控面板。文中的 **Agent** 专指探针 MiyaNoSuzu，**Board** 专指面板 MiyaNoKagami。

做技术判断时，同时考虑探针的资源占用、两端的协议兼容性、设备隐私和自行部署的便利性。先查代码和测试，再给出建议。发现文档与实现不一致时，指出具体差异和影响。沟通简洁直接，解释关键选择的依据，明确哪些结论已验证。

## 1. 开始任务

1. 阅读[项目总览](README.md)，用 `git status --short` 检查已有改动。保留用户的未提交工作，只修改与任务相关的文件。
2. 按第 2 节定位文档和实现。区分设计目标与已实现的行为。涉及通信时，沿着 Agent 编码、Board 验证与存储、Agent 处理 ACK 的路径检查影响。
3. 按第 3 节编写代码和文档，涉及通信时核对第 4 节。完成第 5 节的相关验证后，按第 3.2 节记录变更。交付时说明改动、验证结果、未验证项及原因。

## 2. 项目目录与文档入口

下表路径相对仓库根目录。两个子项目各自管理依赖和构建，操作前确认工作目录。

| 目录 | 用途 | 优先查看 |
|---|---|---|
| 仓库根目录 | 项目说明、协作规范和开发记录 | [README.md](README.md)、[日志脚本](llm_log.py)、[开发日志](llm_log.txt) |
| [suzu/](suzu/) | Rust 2024 探针，负责采样、签名、上报与重试 | [项目结构设计](suzu/docs/architecture.md)、[首版探针参数](suzu/docs/probe.md)、[配置草案](suzu/docs/config.md)、[程序入口](suzu/src/main.rs)、[调试输出](suzu/src/console.rs)、[配置加载](suzu/src/config/mod.rs)、[依赖和包配置](suzu/Cargo.toml) |
| [suzu/src/probe/](suzu/src/probe/) | 按类别全量采集本机信息，维护差分基线并构造快照 | [采集入口](suzu/src/probe/mod.rs)、[状态文件](suzu/src/probe/status.rs)、[磁盘](suzu/src/probe/disk/mod.rs)、[网络](suzu/src/probe/network/mod.rs)、[采集口径](suzu/docs/probe.md) |
| [suzu/src/data/](suzu/src/data/) | 探针数据模型、字段值校验和进程内快照存储 | [模块入口](suzu/src/data/mod.rs)、[快照模型](suzu/src/data/snapshot.rs)、[网卡选择与累计计数](suzu/src/data/network.rs)、[读写锁与存储](suzu/src/data/store.rs)、[字段值](suzu/src/data/value.rs) |
| [suzu/src/config/](suzu/src/config/) | 解析参数、选择配置路径、校验 TOML | [命令行](suzu/src/config/cli.rs)、[路径](suzu/src/config/path.rs)、[设置](suzu/src/config/settings.rs)、[网络采集配置](suzu/src/config/network.rs) |
| [suzu/src/controller/](suzu/src/controller/) | 常驻循环、采样协调、每个 Board 的汇报时钟和异步投递 | [主循环](suzu/src/controller/runtime.rs)、[时钟](suzu/src/controller/schedule.rs)、[采样](suzu/src/controller/sampling.rs)、[目标控制器](suzu/src/controller/board.rs)、[投递与重试](suzu/src/controller/worker.rs) |
| [suzu/src/protocol.rs](suzu/src/protocol.rs)、[suzu/src/transport.rs](suzu/src/transport.rs) | 上报编码、签名与 ACK 验证，WebSocket 心跳和 POST 传输 | [传输规范](protocol/transport.md)、[Report 封装](protocol/report.md) |
| [suzu/src/report/](suzu/src/report/) | 按 Board 的权限筛选待上报字段，补充目标专属值 | [权限策略](suzu/src/report/policy.rs)、[字段组装](suzu/src/report/builder.rs)、[上位屏蔽表](suzu/src/report/suppression.rs) |
| [kagami/](kagami/) | SvelteKit 面板与 Workers 部署单元 | [本地开发与部署](kagami/README.md)、[pnpm 脚本](kagami/package.json)、[适配器](kagami/svelte.config.js)、[Wrangler 配置](kagami/wrangler.jsonc) |
| [kagami/docs/](kagami/docs/) | 面板架构与实施计划 | [数据接收与分析核心](kagami/docs/ingestion.md)、[定时巡查设计](kagami/docs/inspection.md)、[D1 数据库字段规范](kagami/docs/database.md)、[管理 API 契约](kagami/docs/api.md)、[单机管理 API](kagami/docs/device-admin-api.md)、[数据查询 API](kagami/docs/query-api.md)、[管理员认证](kagami/docs/authentication.md)、[分类配置](kagami/docs/settings.md)、[机器展示设计](kagami/docs/display.md) |
| [kagami/src/routes/](kagami/src/routes/) | 页面、路由和请求处理 | [页面布局](kagami/src/routes/+layout.svelte)、[首页](kagami/src/routes/+page.svelte) |
| [kagami/src/lib/](kagami/src/lib/) | 可复用的组件和逻辑 | [库入口](kagami/src/lib/index.ts)，平台绑定类型见 [app.d.ts](kagami/src/app.d.ts) |
| [kagami/src/worker.ts](kagami/src/worker.ts) | 分派 API 与上报、处理保底 Cron、导出调度 DO，其余请求交给 SvelteKit | [Worker 配置](kagami/wrangler.jsonc)、[独立适配器输出](kagami/wrangler.adapter.jsonc)、[入口类型](kagami/src/adapter.d.ts) |
| [kagami/src/lib/server/inspection/](kagami/src/lib/server/inspection/) | 代码声明、周期调度与只读健康度 | [DO 与 Alarm](kagami/src/lib/server/inspection/scheduler.ts)、[绑定调用](kagami/src/lib/server/inspection/client.ts)、[预算与错峰](kagami/src/lib/server/inspection/plan.ts)、[注册模块](kagami/src/lib/server/inspection/modules.ts)、[设备状态补点](kagami/src/lib/server/storage/inspection.ts) |
| [kagami/src/lib/server/api/](kagami/src/lib/server/api/) | HTTP 与 SSR 共用认证、设备管理和查询 | [分派与客户端](kagami/src/lib/server/api/router.ts)、[单机管理](kagami/src/lib/server/api/device-admin.ts)、[管理测试](kagami/tests/device-admin.test.mjs)、[查询参数与权限入口](kagami/src/lib/server/api/query.ts)、[会话操作](kagami/src/lib/server/api/auth.ts)、[密码和 JWT](kagami/src/lib/server/api/credentials.ts)、[错误](kagami/src/lib/server/api/errors.ts)、[认证测试](kagami/tests/auth.test.mjs)、[查询测试](kagami/tests/query.test.mjs) |
| [kagami/src/lib/server/protocol/](kagami/src/lib/server/protocol/) | 上报认证、解析、限流与配置缓存、签名确认 | [路由](kagami/src/lib/server/protocol/router.ts)、[POST](kagami/src/lib/server/protocol/http.ts)、[共用处理](kagami/src/lib/server/protocol/report.ts)、[WSS 连接与握手观测](kagami/src/lib/server/protocol/socket.ts)、[数据包](kagami/src/lib/server/protocol/packet.ts)、[认证缓存](kagami/src/lib/server/protocol/auth.ts)、[测试向量](kagami/tests/protocol.test.mjs) |
| [kagami/scripts/](kagami/scripts/) | 离线密码生成与本地隔离调试 | [密码工具](kagami/scripts/admin-password.mjs)、 [初始化和登记](kagami/scripts/debug.mjs)、[客户端](kagami/scripts/client.mjs)、[样例写入](kagami/scripts/send.mjs)、[WSS 与 HTTPS 联调](kagami/scripts/check-transport.mjs) |
| [kagami/src/lib/server/ingest/](kagami/src/lib/server/ingest/) | 校验已验签报告的业务字段，补入接入观测并构造快照与历史点 | [字段目录](kagami/src/lib/server/ingest/catalog.ts)、[接入观测](kagami/src/lib/server/ingest/observations.ts)、[值转换](kagami/src/lib/server/ingest/fields.ts)、[快照](kagami/src/lib/server/ingest/snapshot.ts)、[区间累计](kagami/src/lib/server/ingest/traffic.ts) |
| [kagami/src/lib/server/storage/](kagami/src/lib/server/storage/) | 服务端 D1 操作、连接内计算状态与配置版本核对 | [入口](kagami/src/lib/server/storage/index.ts)、[设备主表登记、启停和凭证](kagami/src/lib/server/storage/devices.ts)、[公开字段策略](kagami/src/lib/server/storage/display.ts)、[设备与历史读取](kagami/src/lib/server/storage/queries.ts)、[时间对齐与采样](kagami/src/lib/server/storage/trends.ts)、[后端 Cache API](kagami/src/lib/server/storage/edge-cache.ts)、[趋势与状态点图缓存](kagami/src/lib/server/storage/series-cache.ts)、[报告裁决与接入观测合并写入](kagami/src/lib/server/storage/reports.ts)、[分类配置与缓存策略](kagami/src/lib/server/storage/settings.ts)、[认证状态读写与限流](kagami/src/lib/server/storage/auth-state.ts) |
| [kagami/migrations/](kagami/migrations/)、[kagami/tests/](kagami/tests/) | 数据库迁移和隔离测试 | [五张业务表与分钟历史](kagami/migrations/0001_board.sql)、[巡查区间与缓存修订](kagami/migrations/0002_inspection.sql)、[本地 D1 绑定](kagami/wrangler.storage.jsonc)、[调度测试](kagami/tests/scheduler.test.mjs)、[补点测试](kagami/tests/inspection.test.mjs)、[测试迁移加载](kagami/tests/migrate.mjs)、[本地 D1 测试](kagami/tests/storage.test.mjs)、[分类配置测试](kagami/tests/settings.test.mjs)、[跨通道测试](kagami/tests/http.test.mjs) |
| [kagami/static/](kagami/static/) | 按原路径公开的静态资源 | [robots.txt](kagami/static/robots.txt)，此处禁止存放私有配置 |
| [protocol/](protocol/) | Agent 与 Board 共用的通信契约 | [协议总览与联调顺序](protocol/README.md) |

**按问题查协议**

- 握手、签名、ACK、限流、重试与降级见[传输规范](protocol/transport.md)。第 9 节提供完整报文和验收用例。
- 设备声明为 `0` 离线、`4` 降级、`8` 正常。通用结构见[Report 封装](protocol/report.md)，字段来源、单位和展示见[业务规则](protocol/fields.md)。
- 字段 ID、公开级别、实现计划与两端最低版本见[字段总表](protocol/field-registry.md)。变更时同步维护 [JSON 总表](protocol/field-registry.json)，涉及首版采集范围时同步更新 [Suzu 参数 JSON](suzu/docs/probe.json)。已登记的字段不构成通信白名单。
- Report 对象的机器校验见 [JSON Schema](protocol/report-v1.schema.json)。封装规范第 4 节列出额外检查。具体键和值格式只在业务层处理，未知或 Board 专属键直接跳过。

## 3. 编码与日志规范

### 3.1 文档同步

- 增删模块、调整目录或改变模块职责时，同步更新第 2 节及相关说明。公共 API、配置项、构建命令或部署流程变化时，同步更新 API 文档、使用示例和对应的 README。
- 用户可感知的变化要写明新行为、兼容性和必要的迁移步骤。开发日志不能代替使用说明。
- 保持现有代码风格。Rust 使用 Cargo，面板使用 pnpm。变更依赖时同步相应锁文件。不要手改 `target/`、`node_modules/`、`.svelte-kit/`、`.wrangler/` 下的生成内容。

### 3.2 开发日志

**每完成一项产生实际修改的任务，验证后必须运行一次 [llm_log.py](llm_log.py)。** 新功能、修复、重构、配置和文档修改都要记录。同一任务涉及多个文件或两端时合写一条。纯咨询和只读检查无需记录。

在仓库根目录执行下列命令。若当前目录为 `suzu/` 或 `kagami/`，将脚本路径换成 `../llm_log.py`。

```sh
python3 llm_log.py "修复 MiyaNoSuzu 重试时覆盖原始汇报时间的问题，补充跨通道重传测试。"
```

- 摘要使用一个非空的单行中文参数。写清受影响的模块、行为变化和必要的验证结果。避免只写“更新代码”或“修复问题”。未执行的测试不能写成已通过。
- 脚本以 UTF-8 向根目录 [llm_log.txt](llm_log.txt) 追加一行，格式为 `[带时区的 ISO 8601 时间戳] 摘要`。不手填时间、不覆盖或改写历史。写入失败时先检查末条记录，避免重复追加。
- 不记录对话、整段命令输出或原始报文。日志、示例、测试夹具和错误响应均不得包含真实 PSK、认证头、完整探针入口或未经授权的设备数据。联调使用协议提供的测试凭证。

### 3.3 内部实现注释

内部注释使用中文，简短地写在对应代码块之前。说明操作目的、先后顺序和不能破坏的约束。多阶段操作可编号，避免逐行复述语法。例如，处理汇报时间时要解释为什么必须先判断顺序。

```rust
// 1. 先识别重复或迟到的报告，避免无符号时间戳相减时下溢。
if reported_at <= latest {
    return Decision::Ignored;
}

// 2. 只有新报告才受最小间隔限制，同一报告可以在一分钟内重传。
if reported_at - latest < MIN_REPORT_INTERVAL_SECS {
    return Decision::Interval;
}
```

### 3.4 MiyaNoSuzu 的命令行与 Rust 公共 API

**命令行语言。** Suzu 写入标准输出和标准错误的所有提示、用法、标题、诊断及错误消息统一使用英文。采集值、文件路径等原始数据保留原文。采集调试模式在本地完整显示已采集字段，包括主机名和私网地址。Board 的字段授权规则独立生效。

所有公开类型、字段、枚举变体、常量、函数、方法和 trait 都要提供双语说明。先用英文 `///` 编写 Rustdoc，概述行为，必要时补充约束和单位。函数按需包含 `# Arguments`、`# Returns`、`# Errors`。紧接着逐行提供中文译文，每行以 `// //` 开头，使生成的 Rustdoc 保持英文。

```rust
/// Validates the reporting interval.
///
/// # Arguments
/// * `seconds` - Requested interval in whole seconds.
///
/// # Errors
/// Returns `IntervalError::TooShort` for intervals below 60 seconds.
// // 校验汇报周期。
// //
// // # 参数
// // * `seconds` - 请求的汇报周期，单位为整秒。
// //
// // # 错误
// // 周期不足 60 秒时返回 `IntervalError::TooShort`。
pub fn validate_report_interval(seconds: u64) -> Result<(), IntervalError> {
    if seconds < 60 {
        return Err(IntervalError::TooShort);
    }
    Ok(())
}
```

采样、编码、网络发送和重试调度分别处理。本机采集不依赖 Board 权限，采集失败的指标省略。各 Board 发送前过滤未授权字段。用单调时钟计算超时和间隔，线上时间使用 UTC Unix 整数秒。配置、网络和外部输入错误应返回可处理的错误，区分可重试故障和需要修正的配置。避免对外部输入直接调用 `unwrap()` 或 `expect()`。

### 3.5 MiyaNoKagami 的 TypeScript 导出 API

使用严格模式 TypeScript。`kagami/src/lib/` 下所有导出的函数、接口、类型、常量和 store 必须使用中文 JSDoc。函数按需写明 `@param`、`@returns`、`@throws`，说明单位、可选值和边界行为。

```ts
/**
 * 格式化已通过校验的使用率，保留设备明确上报的零值。
 *
 * @param percent 百分数，范围为 0～100。未共享时为 undefined
 * @returns 带百分号的显示文本，缺省时显示“未提供”
 */
export function formatUsage(percent?: number): string {
    return percent === undefined ? '未提供' : `${percent}%`;
}
```

### 3.6 Svelte 组件与 Workers 边界

- 在组件的 `<script lang="ts">` 顶部用一句中文说明职责。沿用 Svelte 5 的带类型 `$props()` 和属性事件语法。为可复用组件的参数说明用途和默认值。沿用已有样式，交互控件提供可访问名称和键盘操作。
- 遵守 [SSR 访问边界](kagami/docs/api.md#11-ssr-访问边界)。页面、布局、组件、load、action、页面端点和 SSR Hook 只能通过请求专属的内部 API 客户端访问后端数据。内部函数与 HTTP API 共用完整分派、校验、鉴权、限流和字段过滤。缺接口先补 API，严禁内部免鉴权或直接调用业务、认证、存储模块。
- 禁止 SSR 绕过 API 客户端直接或间接访问 D1、KV、其他缓存、Secrets、环境绑定及任何后端数据源。后端绑定留在 Worker 后端，变更时同步 [App.Platform 类型](kagami/src/app.d.ts) 与 Wrangler 配置。仅向页面提供允许展示的 API 数据。
- 使用 D1 处理需要一致性的数据，Cache API 用作可重建的本地缓存。跨实例去重和限流不能只依赖进程内状态或缓存。数据库结构变化应附迁移和本地验证步骤。
- 保持 `kagami/` 可独立安装、构建和部署。部署按钮只复制该子目录，因此构建和运行不能读取 `../protocol/`、`../suzu/` 或仓库根目录下的工具。公共模板保留自动创建资源的配置，不写入个人账户的资源 ID。

## 4. 协议与隐私

以 [miyano 协议](protocol/README.md) 为两端共同依据。修改报文、指标、时序或错误码时，同步检查两端实现、协议正文、Schema 和联调向量。说明新旧版本能否互通，不要静默改变 v1 的线上格式。

- **认证**　保留 v1 的 `probe/v1/...` 签名上下文。WSS 和 HTTPS POST 共用业务包校验，先检查包头和时间窗，再按原始字节验签，最后解析负载。单靠 JSON Schema 无法检查重复对象成员或跨包约束。
- **重试**　同一报告保留设备 UUID、`reported_at` 和原始 JSON 字节，每次发送重新签发。只有验签通过且匹配该报告的 `stored` 或 `ignored` ACK 才能完成确认。
- **展示**　允许仅报状态的空 `data` 数组。区分未提供、零值和不可用。保存新快照后不沿用已隐藏的旧值。设备声明状态与连接状态分开，`message` 经服务端校验后仅按纯文本渲染。

## 5. 验证与发布

按改动范围执行下表中的检查。修复缺陷时补充能复现问题的回归用例。报告实际执行的验证，测试集为空时明确说明。

| 改动 | 工作目录 | 验证方式 |
|---|---|---|
| Rust | `suzu/` | `cargo fmt --check`、`cargo clippy --all-targets`、`cargo test` |
| 面板代码 | `kagami/` | 首次安装执行 `pnpm install --frozen-lockfile`，修改后执行 `pnpm check` 和 `pnpm build`。界面变化在 `pnpm dev` 下检查交互和布局 |
| 面板数据收集与存储 | `kagami/` | `pnpm test` 使用临时 D1。收包入口变更时按[本地调试说明](kagami/README.md#本地上报调试)启动 TLS 服务，运行 `pnpm debug:check`。修改迁移时另用 `pnpm db:migrate --persist-to <临时目录>` 验证本地建表 |
| Workers、绑定或部署 | `kagami/` | `pnpm run deploy:check` 会执行构建和部署预演。用 `pnpm preview` 验证受影响的路由、资源或本地 D1 和 Cache API。涉及部署按钮时单独检出该目录验证 |
| 通信协议 | 仓库根目录及受影响的子项目 | 对照传输规范第 9 节和封装规范第 5 节及业务规则第 5、8 节。按改动复算签名、长度，检查有效包、拒绝路径、重传和边界值 |
| 文档或工具 | 仓库根目录 | 检查链接、文件路径与命令。日志脚本在临时副本中测试追加、异常输入和子目录调用，避免写入测试日志 |

本地验证使用测试数据。只有用户明确要求发布或操作线上数据时，才执行 `pnpm run deploy`、远程数据库迁移或其他线上写入。
