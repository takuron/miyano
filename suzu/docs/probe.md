# MiyaNoSuzu 首版探针参数与采集规则

[配置草案](config.md) · [参数 JSON](probe.json) · [字段总表](../../protocol/field-registry.md) · [Report 负载规范](../../protocol/report.md)

**已实现启动信息采集，动态采集与网络上报仍在计划中。** 优先覆盖 Linux VPS 和物理机。首版 Suzu 计划支持 70 个可选字段，另列 1 个 Board 独立观测项。每个目标只接收获授权且本轮可用的字段，可以只报状态。字段总表修订 5 与软件发行版本、协议版本分别管理。

## 已实现的启动快照

[采集入口](../src/probe/mod.rs)在加载配置后、进入常驻循环前执行一次。启动时尝试采集以下 11 个本机字段。读取失败、无法可靠判断或值不符合协议时省略该项，不填充占位值。

| 源码 | 字段 | 读取方式 |
|---|---|---|
| [操作系统](../src/probe/os.rs) | `os.family`、`os.name`、`os.version`、`os.kernel` | 系统家族用小写平台名。Linux 从发行版信息读取名称和版本，保留版本字符串。Unix 取 `uname.release`，Windows 取内核构建号 |
| [主机身份](../src/probe/host.rs) | `system.hostname` | 调用本机接口，不查询 DNS。发送时需显式授权 |
| [处理器](../src/probe/cpu.rs) | `cpu.arch`、`cpu.model`、`cpu.cores`、`cpu.online_threads` | Unix 取 `uname.machine`，其他平台用系统架构接口。可见型号不一致时省略型号。Linux 按物理插槽与核心编号去重，拓扑缺失时省略物理核数 |
| [物理内存](../src/probe/memory.rs) | `mem.total_bytes` | 读取操作系统可见的物理内存总字节数，不套用 cgroup 限额 |
| [探针自身](../src/probe/agent.rs) | `agent.version` | 取 Cargo 包版本 |

### 数据模型与快照读写

[数据模块](../src/data/mod.rs)集中管理以下类型和通用校验。采集器通过 `probe::collect()` 构造快照，数据模块不依赖采集器或 Board 配置。

| 源码 | 职责 |
|---|---|
| [snapshot.rs](../src/data/snapshot.rs) | `Snapshot` 表示一份本地快照，`Fields` 定义快照与发送侧共用的键值表类型 |
| [store.rs](../src/data/store.rs) | `SnapshotStore` 通过读写锁发布和读取最新快照 |
| [value.rs](../src/data/value.rs) | 校验纯文本，按 Report v1 精确整数范围格式化计数 |

[采样控制器](../src/controller/sampling.rs)持有一份 `Arc<SnapshotStore>`。无论目标数量、权限模板或名单如何，本地只维护一份全量快照。没有目标时也照常采集。快照不保存入口、密钥或认证头，不落盘，不向外部进程开放。

1. 采集端在锁外完成采集和校验。`publish` 在写锁内整体替换 `Arc<Snapshot>`，解锁后才释放旧引用。当前启动时只发布一次，后续动态采样可以沿用该接口。
2. [主循环](../src/controller/runtime.rs)在本地采样或目标到期时请求观测，采样控制器通过 `latest` 取得一次快照，同刻到期的目标复用这份引用。读锁只保护引用的克隆，返回时已释放。旧读者可继续使用一致的旧版本，写者无需等待编码或网络操作。
3. [目标控制器](../src/controller/board.rs)调用 [`report_fields`](../src/report/builder.rs)，按目标过滤只读快照，并在获准时补入本目标的 `agent.interval_s`。只有过滤后的字段可以进入报文。后续重试复用该次编码的原始 JSON，不重新读取快照。

该读写锁供同一 Suzu 进程内的线程或异步任务使用。若未来把连接任务拆成独立操作系统进程，不能直接使用这个锁。当前没有跨进程接口。

**时效。** 这些字段反映进程启动时的状态。主机改名、系统升级或 CPU、内存热插拔后，重启探针才会更新。后续采集动态指标时，物理内存总量和 CPU 拓扑若有变化，须与同轮动态数据一起更新，避免拼接不同口径的读数。每次上报的 `sampled_at` 仍取当轮采样时间。

## 采集范围

按采集对象分组。权限按目标分别计算。L0 可作为公开候选，L1 默认隐藏，L2 仅管理员逐项授权后发送且禁止公开。平台不支持或权限不足时省略相关项。

| 采集对象 | L0 | L1 | L2 | 合计 |
|---|---:|---:|---:|---:|
| 状态与公告 | 1 | 1 | 0 | 2 |
| 操作系统与内核 | 1 | 3 | 0 | 4 |
| 主机身份与时间 | 0 | 1 | 1 | 2 |
| 探针自身 | 2 | 6 | 0 | 8 |
| 处理器 | 2 | 8 | 0 | 10 |
| 调度与负载 | 0 | 3 | 0 | 3 |
| 物理内存 | 1 | 5 | 0 | 6 |
| 交换空间 | 1 | 5 | 0 | 6 |
| 资源压力 | 0 | 3 | 0 | 3 |
| 存储空间与IO | 2 | 8 | 0 | 10 |
| 主机网络计数 | 0 | 11 | 0 | 11 |
| 网络身份与配置 | 0 | 0 | 1 | 1 |
| 资源控制组 | 0 | 4 | 0 | 4 |
| **Agent 合计** | **10** | **58** | **2** | **70** |

## 三种延迟的采集和展示

| 字段 ID | 数据来源 | 适用通道 | 测量和更新规则 |
|---|---|---|---|
| `edge.rtt_ms` | Board | HTTPS 请求或 WSS 握手 | Cloudflare 看到的连接对端与接入节点之间的平滑 RTT。HTTPS 每次请求可读取。WSS 仅在 Upgrade 时读取并标注握手时间，不能按每条 Report 刷新。 |
| `agent.heartbeat_rtt_ms` | Agent | 仅 WSS | 复用每 30 秒一次的既有心跳。以单调时钟测量从发送 Ping 到收到同连接同计数器 Pong 的耗时。下份新快照取最近有效值。超时或重连后清空，HTTPS 新快照省略。 |
| `response_ms` | Agent | WSS 和 HTTPS | 用单调时钟测量从开始提交到收到并验证对应 stored 或 ignored ACK 的耗时，包含 Board 处理时间。仅取未重传且匹配明确的最近成功样本，写入下一份新快照。 |

- 三个字段均为 L0，单位为毫秒，值须有限且非负。未测到时省略，保留真实零值。不要互相填补，也不要用两台主机的系统时间相减。
- 只在生成新快照时填充 Agent 的结果。重传和切换通道重试时必须保持原始 JSON 不变。Board 观测独立存储，不改写签名载荷。
- `edge.rtt_ms` 缺失时视为未知。中间代理可能是 Cloudflare 看到的连接对端。握手 RTT 应标示为建连时观测，不能代表后续业务耗时。
- 展示接入延迟时，WSS 优先显示当前连接的心跳 RTT，HTTPS 使用本次接入 RTT。业务上报耗时单独展示。三者都不代表面板访客到服务器的延迟。

Board 从传入请求读取 `request.cf?.clientTcpRtt ?? request.cf?.clientQuicRtt`，按数字处理。Agent 发送的 `v` 仍为字符串，例如 `{"k":"response_ms","v":"38.6"}`。`edge.rtt_ms` 只取 Board 独立观测。若 Report 中出现同名条目，处理方式与未知键相同，直接忽略，不报错也不覆盖观测。

接口参考见 [Cloudflare Request.cf](https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties) 和 [WebSockets](https://developers.cloudflare.com/workers/runtime-apis/websockets/)。

## 采集和展示约定

1. 按 Linux VPS 或物理机优先筛选。仅采集当前权限和命名空间内可见的信息。无需外部查询、云厂商 API、扫描服务端口或提升权限。其他系统有同口径本地接口时可适配。
2. Agent 在本机权限范围内尝试采集全部已实现的本机字段，Board 权限只影响发送。L2 须按目标显式授权才可发送，禁止公开。L1 默认不公开，message 仅供运营者发布单行纯文本公告。
3. Suzu 计划采集 70 项。Board 安全忽略未知键和 Board 专属键，不解析其值，不报错，也不覆盖本地观测。
4. 上报仍使用字符串 k、v。计数、非负数、百分比、负载三元组和单行纯文本按字段定义转换。bool01 只允许字符串 0 或 1，privateIP 为本表限定的单个私网地址。本机无读数或无权采集时省略。真实零值照常发送。
5. 每轮尽量复用同一批本机读取结果。静态信息可在启动和配置刷新时读并缓存，获准共享的静态项仍随每次完整快照发送。不得只在连接建立时发送一次。
6. 速率和 CPU 时间比例用两次有效观测及单调时钟。首次、计数器倒退、统计范围变化或分母非正时跳过受影响的派生值。CPU 分母为 user、nice、system、idle、iowait、irq、softirq、steal 增量之和，不重复叠加 guest。
7. Linux 内存表标注 kB 的计数乘 1024。网络方向以主机为准，沿用相同网卡集合并去重。优先使用网卡独立统计项。丢弃计数不能直接当作端到端丢包率。
8. cgroup 只报告探针所处目标组的显式限制。若探针仅运行在独立服务组，不应把该组上限当作整台 VPS 的规格。系统级和容器级数字分开展示。
9. 公网出口地址可由 Board 从可信请求上下文观察，代理或 NAT 环境下仅代表可见出口。流量套餐、余额、续费、归属地等交给管理员配置或独立数据源。
10. agent.interval_s 取目标 Board 的 report_interval_secs。agent.heartbeat_rtt_ms 和 response_ms 各自按目标维护。
11. 各目标独立维护流量起点。首次只记读数，之后仅在当前流量报告收到匹配的 stored 时推进到其采样时刻。断线期间延续区间，无法确认连续性时重新起算。

## 实现参数

| 参数或事件 | 取值与处理 |
|---|---|
| `sample_interval_secs` | 全局本地观测周期，默认 10 秒，最小 1 秒。启动即观测。目标到期时复用同刻读数或补采，不改变原有定时器 |
| `report_interval_secs` | 每个 Board 的新快照周期，默认 300 秒，最小 60 秒。`agent.interval_s` 按目标填此值 |
| `ack_timeout_secs` | 每个目标默认 30 秒。仅未重传且确认无歧义的成功往返可用于 `response_ms` |
| WSS 保活 | 每 30 秒 Ping，15 秒内等匹配的 Pong。心跳计时独立于业务确认 |
| `status_file` | 禁用时状态为 8（正常）。启用但目录或文件不存在时为 4（降级）。可主动声明 0（离线）。启用后按[配置草案第 4 节](config.md)读取 `status.json`。只有获授权的目标可收到 `message`，不得把内部异常原文作为公告 |
| 授权与公开 | 本地全量采集，各目标独立过滤后发送。`network.private_ip` 与 `system.hostname` 必须逐项授权，禁止公开。`agent.healthy` 不得覆盖设备声明的 `status` |

例如本地每 10 秒观测一次，甲每 60 秒汇报，乙每 300 秒汇报。两者同时到期时复用同一次系统采集。若均授权 `agent.interval_s`，甲收到 `"60"`，乙收到 `"300"`。同一轮的业务和心跳往返耗时分别取各自目标的记录。

## 字段清单

[参数 JSON](probe.json) 的 `entries` 按采集对象排列，`board_fields` 单列 Board 的观测项。`value_format` 供业务层解释字符串，具体约束见[字段解释与展示](../../protocol/fields.md)。所有字段遵循同一种[Report 封装](../../protocol/report.md)。

### 状态与公告（2 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `response_ms` | `measure` | 业务上报往返耗时 | L0 | 毫秒 | Report 与验签通过的 ACK | 用单调时钟测量从开始提交到收到并验证对应 stored 或 ignored ACK 的耗时，包含 Board 处理时间。仅取未重传且匹配明确的最近成功样本，写入下一份新快照。 |
| `message` | `plainText` | 服务器对外状态公告 | L1 | 纯文本 | 运营者配置 | L1 对外公告。须显式批准公开，禁止填入日志或异常。 |

### 操作系统与内核（4 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `os.family` | `plainText` | 系统家族 | L0 | 枚举 | 本机系统 API | 系统家族，建议 linux、windows、macos、freebsd 等小写名称。 |
| `os.name` | `plainText` | 发行版名称 | L1 | 纯文本 | os-release | NAME，展示发行版名称。 |
| `os.version` | `plainText` | 发行版版本 | L1 | 纯文本 | os-release | VERSION_ID 原文，不能转成浮点数。 |
| `os.kernel` | `plainText` | 内核发行版本 | L1 | 纯文本 | uname.release | 内核发行版本，禁止附加完整构建日志或主机名。 |

### 主机身份与时间（2 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `uptime_s` | `count` | 系统启动后经过时长 | L1 | 秒 | 系统启动时钟 | 系统本次启动后的整秒数，与探针进程运行时长分开。 |
| `system.hostname` | `plainText` | 主机名 | L2 | 纯文本 | 本机主机名 API | 仅本机配置的名称，不请求 DNS，不拼接域后缀。 |

### 探针自身（8 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `agent.healthy` | `bool01` | 探针自检通过 | L0 | 布尔 | 本轮自检 | 核心采集循环与编码自检通过为 1，明确失败为 0。禁用、无权限或不支持的可选项不触发失败。 |
| `agent.heartbeat_rtt_ms` | `measure` | WebSocket 心跳 RTT | L0 | 毫秒 | 原生 Ping 与匹配的 Pong | 复用每 30 秒一次的既有心跳。以单调时钟测量从发送 Ping 到收到同连接同计数器 Pong 的耗时。下份新快照取最近有效值。超时或重连后清空，HTTPS 新快照省略。 |
| `agent.version` | `plainText` | 软件版本 | L1 | 纯文本 | 编译元数据 | 软件发布版本，不附构建机路径。 |
| `agent.uptime_s` | `count` | 进程运行时长 | L1 | 秒 | 进程单调时钟 | 本进程启动后的整秒数。 |
| `agent.interval_s` | `count` | 采样周期 | L1 | 秒 | 生效配置 | 本目标 report_interval_secs，至少 60 秒。不计重试和心跳。 |
| `agent.collection_ms` | `measure` | 本轮采集耗时 | L1 | 毫秒 | 进程单调时钟 | 从开始采集到形成指标集的耗时，不包含发送和等待 ACK。 |
| `agent.rss_bytes` | `count` | 常驻内存 | L1 | 字节 | /proc/self/status · VmRSS | 自身常驻内存估计值，转换为字节。 |
| `agent.threads` | `count` | 线程数 | L1 | 计数或整数 | /proc/self/status · Threads | 自身的操作系统线程数，不含异步任务计数。 |

### 处理器（10 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `cpu.used_pct` | `percent` | 整机CPU使用率 | L0 | 百分比 | /proc/stat | 相邻观测间全部逻辑 CPU 的平均忙碌率，按总处理能力归一到 0～100%。 |
| `cpu.arch` | `plainText` | 处理器架构 | L0 | 枚举 | uname.machine | 操作系统报告的机器架构。区分 Agent 编译目标。 |
| `cpu.model` | `plainText` | 型号 | L1 | 纯文本 | /proc/cpuinfo | 可见处理器的型号名称。型号不一致且无法给出单一名称时省略。 |
| `cpu.cores` | `count` | 物理核心数 | L1 | 计数或整数 | CPU 拓扑 | 对在线处理器的物理插槽、核心 ID 组合去重。仅在拓扑可信时提供，虚拟机内仅代表客户机可见拓扑。 |
| `cpu.online_threads` | `count` | 在线逻辑处理器数 | L1 | 计数或整数 | 系统在线 CPU 列表 | 在线逻辑处理器数量。容器 CPU 时间配额单独展示。 |
| `cpu.user_pct` | `percent` | 用户态时间占比 | L1 | 百分比 | /proc/stat · cpu | 用户态，直接取 user 项，含 guest，不加 nice。按相邻有效采样差值计算。 |
| `cpu.system_pct` | `percent` | 内核态时间占比 | L1 | 百分比 | /proc/stat · cpu | 内核态，仅 system 项。按相邻有效采样差值计算。 |
| `cpu.iowait_pct` | `percent` | 等待IO占比 | L1 | 百分比 | /proc/stat · cpu | IO 等待的近似指标，不等同于磁盘忙碌率。按相邻有效采样差值计算。 |
| `cpu.steal_pct` | `percent` | 被宿主机占用时间比例 | L1 | 百分比 | /proc/stat · cpu | 虚拟 CPU 被宿主机占用的时间比例。按相邻有效采样差值计算。 |
| `cpu.context_switches_per_s` | `measure` | 上下文切换速率 | L1 | 次/秒 | /proc/stat · ctxt | 上下文切换增量除以真实经过秒数。 |

### 调度与负载（3 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `load.avg` | `load` | 最近1、5、15分钟平均负载 | L1 | 负载三元组 | /proc/loadavg | 按 1、5、15 分钟顺序给出原始负载，不按核数归一。 |
| `load.running_tasks` | `count` | 可运行任务数 | L1 | 计数或整数 | /proc/stat · procs_running | 瞬时可运行任务数，非窗口均值。 |
| `load.blocked_tasks` | `count` | 阻塞任务数 | L1 | 计数或整数 | /proc/stat · procs_blocked | 瞬时等待 IO 的阻塞任务数。 |

### 物理内存（6 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `mem.used_pct` | `percent` | 内存使用率 | L0 | 百分比 | /proc/meminfo | 100 × 已用字节 / 总字节。总量为零时省略使用率。 |
| `mem.used_bytes` | `count` | 已用 | L1 | 字节 | /proc/meminfo | MemTotal 减 MemAvailable，转换为字节。 |
| `mem.available_bytes` | `count` | 可用 | L1 | 字节 | /proc/meminfo | MemAvailable，系统估计可供应用使用的内存。 |
| `mem.total_bytes` | `count` | 总量 | L1 | 字节 | /proc/meminfo | MemTotal，转换为字节。 |
| `mem.cached_bytes` | `count` | 页缓存 | L1 | 字节 | /proc/meminfo · Cached | 仅取 Cached，转换为字节，不叠加 Buffers 或 SReclaimable。 |
| `mem.dirty_bytes` | `count` | 待写回 | L1 | 字节 | /proc/meminfo · Dirty | 尚未写回的内存字节。 |

### 交换空间（6 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `swap.used_pct` | `percent` | 交换空间使用率 | L0 | 百分比 | /proc/meminfo | 100 × 已用字节 / 总字节。总量为零时省略使用率。 |
| `swap.used_bytes` | `count` | 已用 | L1 | 字节 | /proc/meminfo | SwapTotal 减 SwapFree，转换为字节。 |
| `swap.available_bytes` | `count` | 可用 | L1 | 字节 | /proc/meminfo | SwapFree，转换为字节。 |
| `swap.total_bytes` | `count` | 总量 | L1 | 字节 | /proc/meminfo | SwapTotal，零表示不可用。 |
| `swap.in_bytes_per_s` | `measure` | 换入速率 | L1 | 字节/秒 | /proc/vmstat · pswpin | 页数增量 × 本机页大小 / 经过秒数。缺少前次采样则省略。 |
| `swap.out_bytes_per_s` | `measure` | 换出速率 | L1 | 字节/秒 | /proc/vmstat · pswpout | 页数增量 × 本机页大小 / 经过秒数。缺少前次采样则省略。 |

### 资源压力（3 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `pressure.cpu_some_pct` | `percent` | CPU部分任务停顿比例 | L1 | 百分比 | /proc/pressure/cpu | 使用 some 行的 avg300，固定 300 秒窗口。值已为百分比。 |
| `pressure.mem_some_pct` | `percent` | 内存部分任务停顿比例 | L1 | 百分比 | /proc/pressure/memory | 使用 some 行的 avg300，固定 300 秒窗口。值已为百分比。 |
| `pressure.io_some_pct` | `percent` | IO部分任务停顿比例 | L1 | 百分比 | /proc/pressure/io | 使用 some 行的 avg300，固定 300 秒窗口。值已为百分比。 |

### 存储空间与IO（10 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `disk.used_pct` | `percent` | 磁盘容量使用率 | L0 | 百分比 | 文件系统容量 | 100 × 已用字节 / 总字节。总量为零时省略使用率。 |
| `disk.inode_used_pct` | `percent` | 索引节点使用率 | L0 | 百分比 | statvfs | 按已选本地文件系统去重，取可计算挂载点中的最高使用率。100 × (f_files − f_ffree) / f_files。总数为零或无有效计量时跳过该挂载点。 |
| `disk.used_bytes` | `count` | 已用 | L1 | 字节 | 文件系统容量 | 汇总选定并去重的文件系统已用空间。 |
| `disk.available_bytes` | `count` | 可用 | L1 | 字节 | 文件系统容量 | 汇总同一文件系统集合中当前权限可用的字节数。 |
| `disk.total_bytes` | `count` | 总量 | L1 | 字节 | 文件系统容量 | 已用与可用之和，可能不含保留空间。 |
| `disk.read_bytes_per_s` | `measure` | 读取速度 | L1 | 字节/秒 | /proc/diskstats | 读字节增量除以实际经过秒数。 |
| `disk.write_bytes_per_s` | `measure` | 写入速度 | L1 | 字节/秒 | /proc/diskstats | 写字节增量除以实际经过秒数。 |
| `disk.read_iops` | `measure` | 读操作速率 | L1 | 操作/秒 | /proc/diskstats | 完成的读请求数增量除以实际经过秒数。 |
| `disk.write_iops` | `measure` | 写操作速率 | L1 | 操作/秒 | /proc/diskstats | 完成的写请求数增量除以实际经过秒数。 |
| `disk.await_ms` | `measure` | 平均IO耗时 | L1 | 毫秒 | /proc/diskstats | 窗口内读写请求耗时总和除以完成数，含排队和服务时间。无完成请求时省略。 |

### 主机网络计数（11 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `net.tx_bytes_per_s` | `measure` | 上行字节速率 | L1 | 字节/秒 | 网卡计数器 | 同一网卡集合发送字节增量除以实际经过秒数。 |
| `net.rx_bytes_per_s` | `measure` | 下行字节速率 | L1 | 字节/秒 | 网卡计数器 | 同一网卡集合接收字节增量除以实际经过秒数。 |
| `net.window_start` | `count` | 流量统计起点 | L1 | Unix 秒 | 流量汇报记录 | 上次收到匹配 stored 的流量报告的采样时间，初次起算用首个可靠观测时间。须早于 sampled_at。 |
| `net.tx_bytes` | `count` | 自上次汇报以来累计上行字节 | L1 | 字节 | 网卡计数器 | 主机在 (net.window_start, sampled_at] 内累计发送的字节数。 |
| `net.rx_bytes` | `count` | 自上次汇报以来累计下行字节 | L1 | 字节 | 网卡计数器 | 主机在 (net.window_start, sampled_at] 内累计接收的字节数。 |
| `net.tx_packets_per_s` | `measure` | 发包速率 | L1 | 次/秒 | 网卡统计 · tx_packets | 发送包数增量除以真实经过秒数。 |
| `net.rx_packets_per_s` | `measure` | 收包速率 | L1 | 次/秒 | 网卡统计 · rx_packets | 接收包数增量除以真实经过秒数。 |
| `net.tx_errors` | `count` | 发送错误 | L1 | 计数或整数 | 网卡统计 · tx_errors | 发送错误累计数。 |
| `net.rx_errors` | `count` | 接收错误 | L1 | 计数或整数 | 网卡统计 · rx_errors | 接收错误累计数。 |
| `net.tx_dropped` | `count` | 发送丢包 | L1 | 计数或整数 | 网卡统计 · tx_dropped | 发送丢弃累计数。使用独立计数器，不混入其他丢失计数。 |
| `net.rx_dropped` | `count` | 接收丢包 | L1 | 计数或整数 | 网卡统计 · rx_dropped | 接收丢弃累计数。使用独立计数器，不混入其他丢失计数。 |

### 网络身份与配置（1 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `network.private_ip` | `privateIP` | 主要私网地址 | L2 | IP 地址 | 本机接口地址 | 只接受单个 RFC 1918 IPv4 或 IPv6 ULA 地址。优先使用显式选定的接口或地址。候选不唯一且未指定时省略。不带掩码、端口和接口名。 |

### 资源控制组（4 项）

| ID | 值格式 | 数据 | 级别 | 单位或形式 | 来源 | 采集口径 |
|---|---|---|---|---|---|---|
| `cgroup.cpu_limit_cores` | `measure` | 配额折合核心数 | L1 | 数值 | cgroup v2 · cpu.max | 当前组 quota / period，允许小数。max 时省略。 |
| `cgroup.mem_limit_bytes` | `count` | 内存上限 | L1 | 字节 | cgroup v2 · memory.max | 当前组显式内存上限，max 时省略。 |
| `cgroup.mem_used_bytes` | `count` | 内存已用 | L1 | 字节 | cgroup v2 · memory.current | 当前组内存计费量，可能含文件缓存，与主机已用量独立。 |
| `cgroup.mem_used_pct` | `percent` | 内存占限额比例 | L1 | 百分比 | 同组 current 和 max | 100 × current / max。无有限正上限或结果超过 100 时省略该百分比，保留允许发送的原始值。 |

## Board 配套字段（1 项）

| ID | 数据 | 级别 | 单位 | 来源 |
|---|---|---|---|---|
| `edge.rtt_ms` | Cloudflare 接入 RTT | L0 | 毫秒 | Board 从请求元数据读取，缺失时省略。 |

## Linux 接口参考

- [proc 文件系统](https://docs.kernel.org/filesystems/proc.html) · [os-release](https://www.freedesktop.org/software/systemd/man/latest/os-release.html) · [文件系统计数](https://man7.org/linux/man-pages/man3/statvfs.3.html)
- [网络统计](https://docs.kernel.org/networking/statistics.html) · [资源压力](https://docs.kernel.org/accounting/psi.html) · [cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html)
