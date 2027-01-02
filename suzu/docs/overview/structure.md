# MiyaNoSuzu 项目结构

[文档索引](../README.md) · [架构设计](architecture.md) · [配置](../guide/config.md) · [采集口径](../guide/probe.md)

本文说明 `suzu/` 的目录、文件职责和实现入口。模块之间的职责划分、数据流、状态归属和流量设计见[架构设计](architecture.md)。

## 1. 顶层目录

以 `suzu/` 为根，保留一个 Cargo 包。下图省略常规模块入口 `mod.rs` 和 `docs/` 下的完整文件列表。没有对应功能时不创建空目录或占位实现。

```text
suzu/
├── Cargo.toml
├── Cargo.lock
├── docs/
│   ├── README.md
│   ├── overview/
│   │   ├── structure.md
│   │   └── architecture.md
│   ├── guide/
│   │   ├── config.md
│   │   ├── services.md
│   │   └── probe.md
│   └── assets/
│       ├── config.example.toml
│       ├── probe.json
│       └── status.example.json
└── src/
    ├── main.rs                  启动、组装依赖、返回退出码
    ├── console.rs               本地采集调试，原样输出完整快照
    ├── protocol.rs              Report 编码、签名与 ACK 验证
    ├── transport.rs             WSS 心跳、重连和 HTTPS POST 传输
    ├── config/
    │   ├── cli.rs               命令行参数
    │   ├── path.rs              配置路径优先级与平台默认位置
    │   ├── network.rs           网卡选择和私网地址校验
    │   └── settings.rs          TOML 解析、校验和运行设置
    ├── data/
    │   ├── snapshot.rs          Snapshot、Fields 和设备声明状态 Status
    │   ├── store.rs             SnapshotStore 与进程内读写锁
    │   ├── network.rs           网卡范围和内部累计读数
    │   └── value.rs             文本、计数等通用值约束
    ├── probe/
    │   ├── os.rs                系统与内核
    │   ├── host.rs              主机身份与运行时间
    │   ├── agent.rs             探针自身
    │   ├── cpu.rs               CPU 拓扑、计数器和使用率
    │   ├── memory.rs            物理内存
    │   ├── swap.rs              交换空间
    │   ├── load.rs              调度与负载
    │   ├── pressure.rs          资源压力
    │   ├── linux.rs             共享的内核表和挂载信息解析
    │   ├── disk/                文件系统与块设备，含 Linux 与跨平台适配
    │   ├── network/             网络计数与接口信息，含 Linux 拓扑读取
    │   ├── cgroup.rs            Linux 资源控制组
    │   └── status.rs            读取并校验本地状态 JSON
    ├── controller/
    │   ├── runtime.rs           管理任务生命周期与退出
    │   ├── schedule.rs          单调时钟、到期判断与跳过错过的周期
    │   ├── sampling.rs          按本地周期采集，唯一快照写者
    │   ├── board.rs             单个 Board 的汇报时钟和最新筛选结果
    │   └── worker.rs            在途报告、确认期限、重试、降级和重连
    └── report/
        ├── policy.rs            字段分级表、权限模板、白名单、黑名单
        ├── suppression.rs       上位屏蔽表与冗余百分比筛选
        ├── traffic.rs           授权计数、差分和确认起点
        └── builder.rs           构造目标专属字段集合
```

`docs/` 存放文档和配置样例，不参与构建。`Cargo.toml` 与 `Cargo.lock` 定义唯一的 Rust 包和锁定依赖。测试随所属模块编写，没有独立的 `tests/` 目录；协议测试使用[传输规范第 9 节](../../../protocol/spec/transport.md)的测试向量。

## 2. 模块与文件职责

| 模块 | 入口 | 文件与职责 |
|---|---|---|
| 启动与调试 | [main.rs](../../src/main.rs)、[console.rs](../../src/console.rs) | 加载配置、创建共享存储、启动控制器并返回退出码；`--sample-debug` 在锁外输出完整快照和网络累计读数 |
| 配置 | [config/mod.rs](../../src/config/mod.rs) | [cli.rs](../../src/config/cli.rs) 解析命令行，[path.rs](../../src/config/path.rs) 选择候选路径，[settings.rs](../../src/config/settings.rs) 校验 TOML，[network.rs](../../src/config/network.rs) 处理网卡范围和私网地址 |
| 数据模型 | [data/mod.rs](../../src/data/mod.rs) | [snapshot.rs](../../src/data/snapshot.rs) 定义快照和字段，[store.rs](../../src/data/store.rs) 发布和读取最新快照，[network.rs](../../src/data/network.rs) 保存网卡选择与原始累计读数，[value.rs](../../src/data/value.rs) 约束文本和数值 |
| 采集 | [probe/mod.rs](../../src/probe/mod.rs) | 各平台采集器在 `probe/` 内按类别组织；[linux.rs](../../src/probe/linux.rs) 共享内核表解析，[disk/](../../src/probe/disk) 和 [network/](../../src/probe/network) 包含平台实现，[status.rs](../../src/probe/status.rs) 读取本地状态文件 |
| 控制器 | [controller/mod.rs](../../src/controller/mod.rs) | [runtime.rs](../../src/controller/runtime.rs) 管理任务期限，[schedule.rs](../../src/controller/schedule.rs) 提供单调时钟调度，[sampling.rs](../../src/controller/sampling.rs) 是唯一快照写者，[board.rs](../../src/controller/board.rs) 维护每个目标的汇报时钟，[worker.rs](../../src/controller/worker.rs) 处理投递和重试 |
| 字段组装 | [report/mod.rs](../../src/report/mod.rs) | [policy.rs](../../src/report/policy.rs) 决定哪些字段可发，[builder.rs](../../src/report/builder.rs) 按策略选取字段并补充目标专属值，[traffic.rs](../../src/report/traffic.rs) 按单个 Board 维护流量起点和在途终点，[suppression.rs](../../src/report/suppression.rs) 省略冗余使用率 |
| 协议 | [protocol.rs](../../src/protocol.rs) | 编码 v1 Report、冻结原始 JSON、签发和验证消息 |
| 传输 | [transport.rs](../../src/transport.rs) | 管理 WSS 心跳、POST 请求和通道异常，不读取快照或解释指标 |

## 3. 相关接口与维护约定

- 数据流、依赖方向和状态归属见[架构设计](architecture.md)；配置字段见[配置](../guide/config.md)，采集口径见[采集口径](../guide/probe.md)，报文、ACK 和重试规则见[协议总览](../../../protocol/README.md)。
- 新增、重命名或拆分模块，调整平台采集实现，或改变模块职责时，同步更新本文、[文档索引](../README.md)和[架构设计](architecture.md)中的职责说明。
- 代码验证使用 `cargo fmt --check`、`cargo clippy --all-targets` 和 `cargo test`。
