# MiyaNoSuzu 项目结构设计

[配置](config.md) · [采集口径](probe.md) · [通信协议](../../protocol/README.md)

**状态：设计草案。** 当前已实现启动采集、进程内快照、采样调度和发送前的字段筛选。下文给出目标目录和迁移顺序，动态采样、状态文件读取、连接管理及网络上报仍待实现。

## 1. 职责划分

Suzu 借用 MVC 的模型与控制器分工，以及 MVP 中由 Presenter 为接收方准备数据的做法。探针没有图形界面，面向每个 Board 的输出是一份 Report。代码按业务职责命名，保留现有的 `data/` 和 `probe/`。

| 角色 | 目录 | 负责回答的问题 |
|---|---|---|
| Model | `data/` | 一轮本机观测包含什么，怎样发布和读取一致的快照？ |
| Controller | `controller/` | 什么时候采集，哪个目标该发送，超时、限流和重连如何处理？ |
| Presenter | `report/` | 对指定 Board，哪些字段能发，哪些值要从该连接补充？ |
| 输入适配 | `config/`、`probe/` | 如何读取配置、状态文件和不同操作系统的指标？ |
| 协议与传输 | `protocol/`、`transport/` | 如何编码、签发和验证消息，如何通过 WSS 或 HTTPS 收发字节？ |

**一个采集任务维护一份全量快照，每个 Board 由一个独立的连接任务负责。** 任务在同一进程内运行。任务划分不要求每个目标占用一个操作系统线程。

## 2. 目标目录

以 `suzu/` 为根，保留一个 Cargo 包。下图省略常规模块入口 `mod.rs` 和已有文档文件名。没有对应功能时不创建空目录或占位实现。

```text
suzu/
├── Cargo.toml
├── Cargo.lock
├── docs/
├── src/
│   ├── main.rs                  启动、组装依赖、返回退出码
│   ├── config/
│   │   ├── cli.rs               命令行参数
│   │   ├── path.rs              配置路径优先级与平台默认位置
│   │   └── settings.rs          TOML 解析、校验和运行设置
│   ├── data/
│   │   ├── snapshot.rs          Snapshot、Fields 和观测时间
│   │   ├── store.rs             SnapshotStore 与进程内读写锁
│   │   ├── value.rs             文本、计数等通用值约束
│   │   └── status.rs            设备声明状态与可选消息
│   ├── probe/
│   │   ├── os.rs                系统与内核
│   │   ├── host.rs              主机身份与运行时间
│   │   ├── agent.rs             探针自身
│   │   ├── cpu.rs               CPU 拓扑、计数器和使用率
│   │   ├── memory.rs            物理内存
│   │   ├── swap.rs              交换空间
│   │   ├── load.rs              调度与负载
│   │   ├── pressure.rs          资源压力
│   │   ├── disk.rs              文件系统与块设备
│   │   ├── network.rs           网络计数与接口信息
│   │   ├── cgroup.rs            Linux 资源控制组
│   │   └── status.rs            读取并校验本地状态 JSON
│   ├── controller/
│   │   ├── runtime.rs           管理任务生命周期与退出
│   │   ├── schedule.rs          单调时钟、到期判断与跳过错过的周期
│   │   ├── sampling.rs          唯一采样写者，合并同刻请求
│   │   ├── board.rs             单个 Board 的连接和投递状态机
│   │   └── retry.rs             尝试预算、退避与冷却计算
│   ├── report/
│   │   ├── policy.rs            权限模板、白名单、黑名单
│   │   └── builder.rs           构造目标专属 Report
│   ├── protocol/
│   │   ├── payload.rs           Report JSON 编码与 ACK 载荷解析
│   │   ├── packet.rs            包头、方向、长度和时间窗
│   │   └── auth.rs              握手签名、逐包签发与验签
│   └── transport/
│       ├── endpoint.rs          父入口校验、子路径和 TLS 约束
│       ├── wss.rs               Upgrade、二进制消息、Ping/Pong 与关闭
│       └── https.rs             POST、响应体和错误响应
└── tests/                       通过可执行文件验证配置和端到端行为
```

当某类采集器需要多套平台实现时，再把单文件拆成同名目录。例如 `probe/cpu/mod.rs` 保留公共计算，`linux.rs` 和 `windows.rs` 只读取平台特有的数据。优先复用跨平台接口。单元测试跟随所属模块，协议测试使用[传输规范第 9 节](../../protocol/transport.md)的测试向量。

## 3. 数据流与依赖边界

下图表示一次新快照的流向。每个目标分别执行右侧的步骤。

```mermaid
flowchart LR
    P["probe 本机观测"] --> S["采样控制器"]
    S -->|发布完整快照| D["data 快照存储"]
    D -->|只读引用| B["单个 Board 控制器"]
    B -->|快照、策略、目标状态| R["report 筛选和组装"]
    R -->|已授权 Report| C["protocol 编码与签发"]
    C -->|二进制包| T["transport 收发"]
    T -->|原始 ACK| C
    C -->|已验证 ACK| B
```

- **启动。** `main.rs` 加载配置、创建快照存储并启动控制器。运行时把采样设置交给采集任务，把各目标的策略、入口和凭证分别交给对应连接任务。配置解析器负责发现非法输入，权限规则集中在 `report/policy.rs`。
- **采集。** `probe` 只依赖本机数据源和 `data`，不读取 Board 列表。由采样控制器协调本地周期与汇报补采。写者在锁外构造完整快照，持写锁替换引用。读者在读锁内克隆 `Arc<Snapshot>` 后立即释放锁。
- **输出。** `report` 消费只读快照、目标策略和连接观测，生成只含获准字段的 Report。目标专属字段也要经过相同策略。建议为输出定义独立的 `Report` 类型，构造入口限于 `report` 模块，编码器只接受该类型，避免误传完整本机快照。
- **协议。** `protocol` 处理字节和验签。接收时先检查包头与时间窗，再按原始字节验签，最后解析 ACK。控制器匹配当前目标、UUID、采样时间及确认状态。协议模块不安排重试。
- **网络。** `transport` 接收目标端点、握手材料或已签业务包，返回网络事件和原始响应。它不读取快照、不解释指标，也不自行切换通道。连接控制器根据事件决定下一步动作。

底层模块不回调控制器。控制器调用各模块并消费返回值或事件。以后替换网络库时，采集器和字段权限无需跟着变更。

## 4. 状态由谁维护

| 状态 | 唯一维护者 | 约束 |
|---|---|---|
| 静态信息、上一轮计数器与观测时间 | 采样任务 | 速率按实际单调经过时间计算，差值基线不放入上报快照 |
| 最新完整本机快照 | 采样任务写，连接任务读 | 快照只保存本机数据。凭证、连接和重试状态留在目标任务内 |
| 设备声明状态和消息 | 本轮汇报的采样协调逻辑 | 同刻只读一次状态文件，保持 8 正常、4 降级、0 离线。消息按目标筛选 |
| 汇报周期、业务 RTT、心跳 RTT | 对应 Board 控制器 | `agent.interval_s`、`response_ms`、`agent.heartbeat_rtt_ms` 不写回公共快照 |
| 在途包、最新待发包、ACK 期限、重试与冷却 | 对应 Board 控制器 | 每目标最多一份在途和一份最新待发。重试保留原始 JSON，每次重新签发 |
| 套接字和 HTTP 请求 | 对应连接任务的传输实例 | 同一目标的 WSS 和 POST 不并发投递。一个目标阻塞不拖延其他目标 |

例如本地每 7 秒采样，甲每 60 秒汇报，乙每 90 秒汇报。第 180 秒两者同时到期，采样任务补采一次，两者读取同一轮结果。甲可以选择 CPU 型号，乙可以只报状态。甲重试时复用甲原来的 JSON，即使此时共享快照已经更新。乙的 ACK 不能结束甲的重试。

## 5. 从现状迁移

| 顺序 | 当前代码 | 目标与验收 |
|---|---|---|
| 1 | [main.rs](../src/main.rs) | 先将 `Schedule` 和 `until_next_tick` 连同测试移到 `controller/schedule.rs`，再将常驻循环移到 `controller/runtime.rs`。启动即采、每秒唤醒、暂停后不补跑的行为保持不变 |
| 2 | [config.rs](../src/config.rs) 和 [board.rs](../src/board.rs) | 将 `Board::allows` 移到 `report/policy.rs`，`report_fields` 移到 `report/builder.rs`。保留配置路径、TOML 兼容性和按目标隔离的测试 |
| 3 | [probe/](../src/probe/) 和 [data/](../src/data/) | 保留现有目录。接入动态指标时引入采样控制器，验证同刻补采合并、差值基线和快照替换 |
| 4 | 尚未实现 | 先按协议向量验证 Report 编码、签发和 ACK，再接入每目标控制器和传输实现。用模拟时钟及本地服务验证独立重试、冷却和降级 |

每步单独运行 `cargo fmt --check`、`cargo clippy --all-targets` 和 `cargo test`。目录迁移不改变配置文件格式、线上 v1 报文或单进程运行方式。
