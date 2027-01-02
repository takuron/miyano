# miyano 字段总表

[协议总览](../README.md) · [Report 负载规范](../spec/report.md) · [机器可读总表](field-registry.json) · [分组索引](#分组索引)

**修订 10，共 38 组、628 个唯一 ID。** ✅ 共 97 项，包含 [Suzu 首版探针的 71 项参数](../../suzu/docs/guide/probe.md)、8 项 Board 接入观测、2 项 Board 本地统计值和 16 项[历史趋势权限](../spec/fields.md#2-字段与权限)。❎ 共 531 项。4 个 Report 顶层必填字段单列，不计入上述统计。

## 如何读表

- **准备实现**　✅表示纳入开发计划，不代表已有代码或默认公开。❎表示暂不采集、上报或展示。字段 ID 保持稳定。
- **Suzu（Agent）最低版本、Kagami（Board）最低版本**　分别记录首次支持该字段的探针和面板发行版本。仅由 Board 观测或计算的字段不填写 Suzu 版本。表的修订号、传输版本和负载版本均不能代填。
- **上报范围**　[Report v1](../spec/report.md) 的 `data` 使用开放键。计划标记不参与收包判定。双方可发送对端尚未识别的扩展字段，接收方按通用规则检查后跳过未知项。Board 专属键出现在 Report 中时按未知键忽略，不构成载荷错误。
- **机器可读格式**　JSON 中 `planned` 使用布尔值，`suzu_min_version` 和 `kagami_min_version` 未填写时为 `null`。`value_format` 记录已定义的值格式，未登记的键仍可传输，`kind` 表示单位或含义。`wire_value_type` 仅适用于 `Report.data[].v`，其值始终为字符串。集合和坐标对的编码尚未定义。
- **趋势权限**　已有历史数据的字段在原组内登记 `原字段ID.trend`，单位指单点。顶层 `status` 的趋势归入“状态与公告”。趋势 ID 仅用于 Board 读取授权，JSON 中的 `derived_from` 指向来源。

## 公开级别

| 级别 | ID 数量 | 建议策略 |
|---|---:|---|
| L0 | 33 | 低风险，可作为公开候选 |
| L1 | 375 | 默认隐藏，允许管理员逐项批准公开 |
| L2 | 220 | 敏感数据，默认隐藏，允许授权公开，管理界面提示风险 |

默认场景为个人匿名状态页的低频快照。L0 也可能因设备身份、历史曲线或业务敏感性而需要隐藏。组合字段按更高风险处理。精确位置、用户和资产标识需单独评估必要性。

Agent 控制采集和上报，Board 在服务端按权限生成独立的公开响应。公开响应、历史查询、导出、缓存均执行同一策略。禁止把未授权字段交给浏览器后再隐藏。

禁止收集密码、私钥、令牌、PSK、原始环境变量、完整命令行、带凭证的连接串、原始请求正文及原始日志。

## Report 顶层必填字段

| 必填字段 | 含义 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|
| `version` | 负载格式版本 | L0 | ✅ | | |
| `status` | 整机声明，0 离线、4 降级、8 正常 | L0 | ✅ | | |
| `reported_at` | 汇报时间，Unix 秒 | L0 | ✅ | | |
| `data` | 必填对象数组，可为空，逐条按 k 裁剪 | 按条目 | ✅ | | |

以上 4 项不计入指标总数。`data` 中的每项仅含字符串 `k` 与 `v`。示例为 `{"k":"message","v":"计划维护，预计十分钟后恢复。"}`。同一键每个快照最多出现一次。设备 UUID、签发时间、HMAC、握手头、ACK 和汇报地址均不属于本目录。

## 三种延迟的采集和展示

下表说明测量口径。`agent.heartbeat_rtt_ms` 纳入首版采集计划，复用既有 WSS 心跳。

| 字段 ID | 数据来源 | 适用通道 | 测量和更新规则 |
|---|---|---|---|
| `edge.rtt_ms` | Board | HTTPS 请求或 WSS 握手 | Cloudflare 看到的连接对端与接入节点之间的平滑 RTT。HTTPS 每次请求可读取。WSS 仅在 Upgrade 时读取并标注握手时间，不能按每条 Report 刷新。 |
| `agent.heartbeat_rtt_ms` | Agent | 仅 WSS | 复用每 30 秒一次的既有心跳。以单调时钟测量从发送 Ping 到收到同连接同计数器 Pong 的耗时。下份新快照取最近有效值。超时或重连后清空，HTTPS 新快照省略。 |
| `response_ms` | Agent | WSS 和 HTTPS | 用单调时钟测量从开始提交到收到并验证对应 stored 或 ignored ACK 的耗时，包含 Board 处理时间。仅取未重传且匹配明确的最近成功样本，写入下一份新快照。 |

- 三个字段均为 L0，单位为毫秒，值须有限且非负。未测到时省略，保留真实零值。不要互相填补，也不要用两台主机的系统时间相减。
- 只在生成新快照时填充 Agent 的结果。重传和切换通道重试时必须保持原始 JSON 不变。Board 观测独立存储，不改写签名载荷。
- `edge.rtt_ms` 缺失时视为未知。中间代理可能是 Cloudflare 看到的连接对端。握手 RTT 应标示为建连时观测，不能代表后续业务耗时。
- WSS 优先展示当前连接的心跳 RTT。HTTPS 使用本次接入 RTT。业务上报耗时单独展示。三者都不代表面板访客到服务器的延迟。

Board 从传入请求读取 `request.cf?.clientTcpRtt ?? request.cf?.clientQuicRtt`，按数字处理。Agent 发送的 `v` 仍为字符串，例如 `{"k":"response_ms","v":"38.6"}`。Board 直接跳过来自 Report 的 `edge.rtt_ms`，不得将其作为观测值或缺失时的回退值。

接口参考见 [Cloudflare Request.cf](https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties) 和 [WebSockets](https://developers.cloudflare.com/workers/runtime-apis/websockets/)。

## 特殊字段约定

- `measure`、`percent` 和 `load` 各分量最多 8 位小数，详见[业务规则](../spec/fields.md)第 3 节。
- `cpu.used_pct` 扣除 idle、iowait 和 steal。`disk.used_pct` 按本地持久化文件系统容量加权。Windows 或确认无 Swap 时 Suzu 用 `swap.total_bytes="0"` 表示不可用。
- Suzu 本版 `agent.healthy` 固定为 `"1"`，不参与设备状态判断。`agent.collection_ms` 只计算本轮本机采集耗时。
- `message` 为 L1，设备向 Board 共享后，仍须管理员通过全局或单机展示策略授权才可公开。遵守[字段解释与展示](../spec/fields.md)第 7 节的 1～512 个 Unicode 标量值、最多 2,048 个 UTF-8 字节、单行纯文本及禁用字符规则。服务端校验，按文本节点显示，不解析 HTML、Markdown 或链接。不得自动拼入异常信息。
- `diagnostic.note`、`diagnostic.last_error`、`system.logs` 只用于内部脱敏摘要，均属 L2，暂不实现。禁止将诊断内容回退到公告。
- 内存、磁盘和 Swap 允许已用量为 0。已知总量为 0 表示不可用，不能退回百分比。全部缺项表示未提供。具体值可计算时优先。禁止借公开百分比输出隐藏的字节数。
- `response_ms` 仅表示上报至 ACK 的往返。`probe.latency_ms` 暂不实现，其含义是管理员指定且获授权的外部健康检查。`disk.await_ms` 是磁盘 IO 耗时。
- 集合仅保留固定 ID。后续需另定最大条目数、元素字段、脱敏及编码规则。禁止将用户名、路径、IP 或设备名拼入动态键。

## 扩展流程

增加指标时使用稳定的键名，说明取值、范围、采集口径、平台差异和隐私策略。新增可选键不要求升级负载版本或双方同步发布。无采集能力或未获共享授权时省略对应条目。

调整计划或最低版本时同步维护本表和 [JSON 总表](field-registry.json)。涉及首版探针的调整同步更新[探针参数](../../suzu/docs/guide/probe.md)和[配套 JSON](../../suzu/docs/assets/probe.json)。定义新的已知值格式时补充[业务规则](../spec/fields.md)、[值格式库](../schemas/field-values.schema.json)和联调用例，无需修改 Report 封装，保持未知键可传输。

## 分组索引

| 序号 | 分组 | 合计 | 准备实现 ✅ | 暂不实现 ❎ | L0 | L1 | L2 |
|---:|---|---:|---:|---:|---:|---:|---:|
| 01 | [状态与公告](#group-01) | 12 | 6 | 6 | 2 | 7 | 3 |
| 02 | [操作系统与内核](#group-02) | 17 | 4 | 13 | 1 | 13 | 3 |
| 03 | [主机身份与时间](#group-03) | 19 | 2 | 17 | 0 | 8 | 11 |
| 04 | [云平台与地理](#group-04) | 19 | 5 | 14 | 1 | 9 | 9 |
| 05 | [探针自身](#group-05) | 27 | 10 | 17 | 2 | 11 | 14 |
| 06 | [处理器](#group-06) | 37 | 12 | 25 | 2 | 30 | 5 |
| 07 | [调度与负载](#group-07) | 6 | 4 | 2 | 0 | 6 | 0 |
| 08 | [物理内存](#group-08) | 30 | 7 | 23 | 1 | 27 | 2 |
| 09 | [交换空间](#group-09) | 11 | 7 | 4 | 1 | 9 | 1 |
| 10 | [资源压力](#group-10) | 5 | 3 | 2 | 0 | 5 | 0 |
| 11 | [存储空间与IO](#group-11) | 35 | 13 | 22 | 2 | 27 | 6 |
| 12 | [硬盘健康与阵列](#group-12) | 20 | 0 | 20 | 1 | 10 | 9 |
| 13 | [主机网络计数](#group-13) | 29 | 17 | 12 | 0 | 24 | 5 |
| 14 | [网络身份与配置](#group-14) | 14 | 3 | 11 | 0 | 2 | 12 |
| 15 | [连接与协议栈](#group-15) | 16 | 0 | 16 | 0 | 8 | 8 |
| 16 | [授权目标的连通性](#group-16) | 24 | 0 | 24 | 5 | 16 | 3 |
| 17 | [流量配额与计费](#group-17) | 12 | 0 | 12 | 1 | 8 | 3 |
| 18 | [图形与计算加速器](#group-18) | 26 | 0 | 26 | 2 | 19 | 5 |
| 19 | [传感器与机箱](#group-19) | 11 | 0 | 11 | 1 | 8 | 2 |
| 20 | [整机供电与能耗](#group-20) | 16 | 0 | 16 | 2 | 12 | 2 |
| 21 | [不间断电源](#group-21) | 10 | 0 | 10 | 1 | 5 | 4 |
| 22 | [进程与资源限制](#group-22) | 14 | 0 | 14 | 0 | 10 | 4 |
| 23 | [系统清单与事件](#group-23) | 11 | 0 | 11 | 0 | 0 | 11 |
| 24 | [托管服务](#group-24) | 15 | 0 | 15 | 1 | 6 | 8 |
| 25 | [定时任务](#group-25) | 12 | 0 | 12 | 1 | 4 | 7 |
| 26 | [容器与运行时](#group-26) | 16 | 0 | 16 | 0 | 10 | 6 |
| 27 | [资源控制组](#group-27) | 16 | 4 | 12 | 0 | 13 | 3 |
| 28 | [虚拟机宿主](#group-28) | 11 | 0 | 11 | 0 | 7 | 4 |
| 29 | [集群与编排](#group-29) | 16 | 0 | 16 | 0 | 9 | 7 |
| 30 | [受监控网站与反向代理](#group-30) | 18 | 0 | 18 | 1 | 14 | 3 |
| 31 | [授权站点证书](#group-31) | 10 | 0 | 10 | 1 | 4 | 5 |
| 32 | [解析服务](#group-32) | 10 | 0 | 10 | 1 | 6 | 3 |
| 33 | [数据库](#group-33) | 21 | 0 | 21 | 1 | 11 | 9 |
| 34 | [缓存服务](#group-34) | 15 | 0 | 15 | 1 | 10 | 4 |
| 35 | [消息与任务队列](#group-35) | 10 | 0 | 10 | 1 | 6 | 3 |
| 36 | [备份与恢复](#group-36) | 14 | 0 | 14 | 0 | 1 | 13 |
| 37 | [安全状态](#group-37) | 15 | 0 | 15 | 0 | 0 | 15 |
| 38 | [资源账单与到期提醒](#group-38) | 8 | 0 | 8 | 0 | 0 | 8 |
| | **合计** | **628** | **97** | **531** | **33** | **375** | **220** |

<a id="group-01"></a>

## 01　状态与公告

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `status.trend` | 设备声明状态（0、4、8）趋势 | 枚举 | L1 | ✅ | | |
| `response_ms` | 业务上报往返耗时 | 毫秒 | L0 | ✅ | | |
| `response_ms.trend` | 业务上报往返耗时趋势 | 毫秒 | L1 | ✅ | | |
| `edge.rtt_ms` | Cloudflare 接入 RTT | 毫秒 | L0 | ✅ | | |
| `edge.rtt_ms.trend` | Cloudflare 接入 RTT 趋势 | 毫秒 | L1 | ✅ | | |
| `message` | 服务器对外状态公告 | 纯文本 | L1 | ✅ | | |
| `maintenance` | 正在维护 | 布尔 | L1 | ❎ | | |
| `maintenance_until` | 预计维护结束时间 | Unix 秒 | L1 | ❎ | | |
| `incident_level` | 公开事件等级 | 枚举 | L1 | ❎ | | |
| `diagnostic.note` | 管理员诊断说明 | 纯文本 | L2 | ❎ | | |
| `diagnostic.error_code` | 内部故障码 | 枚举 | L2 | ❎ | | |
| `diagnostic.last_error` | 脱敏后的最近错误 | 纯文本 | L2 | ❎ | | |

<a id="group-02"></a>

## 02　操作系统与内核

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `os.family` | 系统家族 | 枚举 | L0 | ✅ | | |
| `os.name` | 发行版名称 | 纯文本 | L1 | ✅ | | |
| `os.version` | 发行版版本 | 纯文本 | L1 | ✅ | | |
| `os.kernel` | 内核发行版本 | 纯文本 | L1 | ✅ | | |
| `os.kernel_family` | 内核家族 | 枚举 | L1 | ❎ | | |
| `os.arch` | 系统架构 | 枚举 | L1 | ❎ | | |
| `os.bits` | 系统位宽 | 位 | L1 | ❎ | | |
| `os.build` | 系统构建版本 | 纯文本 | L1 | ❎ | | |
| `os.init` | 初始化系统 | 枚举 | L1 | ❎ | | |
| `os.libc` | 标准C库类型 | 枚举 | L1 | ❎ | | |
| `os.libc_version` | 标准C库版本 | 纯文本 | L1 | ❎ | | |
| `os.timezone` | 时区 | 纯文本 | L1 | ❎ | | |
| `os.locale` | 区域设置 | 纯文本 | L1 | ❎ | | |
| `os.eol_at` | 系统支持结束时间 | Unix 秒 | L1 | ❎ | | |
| `os.installed_at` | 安装时间 | Unix 秒 | L2 | ❎ | | |
| `os.kernel_build` | 内核构建详情 | 纯文本 | L2 | ❎ | | |
| `os.boot_mode` | 启动方式 | 枚举 | L2 | ❎ | | |

<a id="group-03"></a>

## 03　主机身份与时间

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `uptime_s` | 系统启动后经过时长 | 秒 | L1 | ✅ | | |
| `system.virtualization` | 虚拟化类型 | 枚举 | L1 | ❎ | | |
| `system.role` | 物理机或虚拟机等运行形态 | 枚举 | L1 | ❎ | | |
| `system.vendor` | 整机厂商 | 纯文本 | L1 | ❎ | | |
| `system.model` | 整机型号 | 纯文本 | L1 | ❎ | | |
| `clock.synced` | 系统时钟已同步 | 布尔 | L1 | ❎ | | |
| `clock.offset_ms` | 有符号时钟偏差 | 毫秒 | L1 | ❎ | | |
| `clock.drift_ppm` | 时钟漂移 | 百万分率 | L1 | ❎ | | |
| `system.hostname` | 主机名 | 纯文本 | L2 | ✅ | | |
| `system.fqdn` | 内部完整域名 | 纯文本 | L2 | ❎ | | |
| `system.boot_id` | 本次启动标识 | 标识 | L2 | ❎ | | |
| `system.boot_at` | 开机时间 | Unix 秒 | L2 | ❎ | | |
| `system.last_shutdown_at` | 上次关机时间 | Unix 秒 | L2 | ❎ | | |
| `system.reboot_reason` | 脱敏重启原因 | 纯文本 | L2 | ❎ | | |
| `system.asset_id` | 内部资产别名 | 标识 | L2 | ❎ | | |
| `system.board_model` | 主板型号 | 纯文本 | L2 | ❎ | | |
| `system.firmware_version` | 固件版本 | 纯文本 | L2 | ❎ | | |
| `clock.source` | 授时源 | 纯文本 | L2 | ❎ | | |
| `clock.stratum` | 授时层级 | 计数或整数 | L2 | ❎ | | |

<a id="group-04"></a>

## 04　云平台与地理

本组标记 ✅ 的五项和第 14 组的 `network.ipv4`、`network.ipv6` 仅由 Board 按大类开启后从接入请求观察，默认关闭。它们可能描述 NAT 或代理出口，不能据此推断实际机房或云服务商。来源和禁用方式见[接入观测](../../kagami/docs/backend/settings.md#接入观测黑名单)。

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `location.country` | 国家或地区代码 | 枚举 | L0 | ✅ | | |
| `location.region` | 大区 | 纯文本 | L1 | ✅ | | |
| `location.city` | 城市 | 纯文本 | L1 | ✅ | | |
| `provider.name` | 服务商 | 纯文本 | L1 | ❎ | | |
| `provider.region` | 云区域 | 纯文本 | L1 | ❎ | | |
| `provider.zone` | 可用区 | 纯文本 | L1 | ❎ | | |
| `provider.instance_type` | 实例规格 | 纯文本 | L1 | ❎ | | |
| `provider.spot` | 抢占式实例 | 布尔 | L1 | ❎ | | |
| `network.asn` | 自治系统号 | 计数或整数 | L1 | ✅ | | |
| `network.as_name` | 自治系统名称 | 纯文本 | L1 | ✅ | | |
| `location.coordinates` | 精确经纬度 | 坐标对（待定） | L2 | ❎ | | |
| `location.datacenter` | 机房标识 | 纯文本 | L2 | ❎ | | |
| `location.rack` | 机柜位置 | 纯文本 | L2 | ❎ | | |
| `provider.instance_id` | 云实例标识 | 标识 | L2 | ❎ | | |
| `provider.project_id` | 项目标识 | 标识 | L2 | ❎ | | |
| `provider.image_id` | 镜像标识 | 标识 | L2 | ❎ | | |
| `provider.vpc_id` | 私有网络标识 | 标识 | L2 | ❎ | | |
| `provider.subnet_id` | 子网标识 | 标识 | L2 | ❎ | | |
| `provider.eviction_at` | 计划回收时间 | Unix 秒 | L2 | ❎ | | |

<a id="group-05"></a>

## 05　探针自身

`agent.sampled_at` 记录本地快照采集完成时间。Board 可选择是否展示，不影响顶层 `reported_at` 的处理。

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `agent.healthy` | 探针自检通过 | 布尔 | L0 | ✅ | | |
| `agent.heartbeat_rtt_ms` | WebSocket 心跳 RTT | 毫秒 | L0 | ✅ | | |
| `agent.heartbeat_rtt_ms.trend` | WebSocket 心跳 RTT 趋势 | 毫秒 | L1 | ✅ | | |
| `agent.version` | 软件版本 | 纯文本 | L1 | ✅ | | |
| `agent.arch` | 构建架构 | 枚举 | L1 | ❎ | | |
| `agent.os` | 构建目标系统 | 枚举 | L1 | ❎ | | |
| `agent.uptime_s` | 进程运行时长 | 秒 | L1 | ✅ | | |
| `agent.interval_s` | 汇报周期 | 秒 | L1 | ✅ | | |
| `agent.sampled_at` | 本地采样时间 | Unix 秒 | L1 | ✅ | | |
| `agent.collection_ms` | 本轮采集耗时 | 毫秒 | L1 | ✅ | | |
| `agent.cpu_pct` | 占整机CPU比例 | 百分比 | L1 | ❎ | | |
| `agent.rss_bytes` | 常驻内存 | 字节 | L1 | ✅ | | |
| `agent.threads` | 线程数 | 计数或整数 | L1 | ✅ | | |
| `agent.build_id` | 构建标识 | 标识 | L2 | ❎ | | |
| `agent.transport` | 当前传输方式 | 枚举 | L2 | ❎ | | |
| `agent.connected` | 当前连接有效 | 布尔 | L2 | ❎ | | |
| `agent.reconnects` | 累计重连次数 | 计数或整数 | L2 | ❎ | | |
| `agent.retries` | 累计重试次数 | 计数或整数 | L2 | ❎ | | |
| `agent.dropped` | 累计丢弃样本数 | 计数或整数 | L2 | ❎ | | |
| `agent.queue_depth` | 待处理样本数 | 计数或整数 | L2 | ❎ | | |
| `agent.collection_errors` | 累计采集错误数 | 计数或整数 | L2 | ❎ | | |
| `agent.last_ack_at` | 最近确认时间 | Unix 秒 | L2 | ❎ | | |
| `agent.ack_timeouts` | 累计确认超时次数 | 计数或整数 | L2 | ❎ | | |
| `agent.last_error_code` | 最近错误码 | 枚举 | L2 | ❎ | | |
| `agent.collectors` | 已启用采集器名称 | 集合（待定） | L2 | ❎ | | |
| `agent.update_available` | 存在可用更新 | 布尔 | L2 | ❎ | | |
| `agent.privileged` | 以高权限运行 | 布尔 | L2 | ❎ | | |

<a id="group-06"></a>

## 06　处理器

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `cpu.used_pct` | 整机CPU使用率 | 百分比 | L0 | ✅ | | |
| `cpu.used_pct.trend` | 整机 CPU 使用率趋势 | 百分比 | L1 | ✅ | | |
| `cpu.arch` | 处理器架构 | 枚举 | L0 | ✅ | | |
| `cpu.model` | 型号 | 纯文本 | L1 | ✅ | | |
| `cpu.vendor` | 厂商 | 纯文本 | L1 | ❎ | | |
| `cpu.cores` | 物理核心数 | 计数或整数 | L1 | ✅ | | |
| `cpu.threads` | 逻辑处理器数 | 计数或整数 | L1 | ❎ | | |
| `cpu.online_threads` | 在线逻辑处理器数 | 计数或整数 | L1 | ✅ | | |
| `cpu.sockets` | 插槽数 | 计数或整数 | L1 | ❎ | | |
| `cpu.numa_nodes` | NUMA节点数 | 计数或整数 | L1 | ❎ | | |
| `cpu.freq_mhz` | 平均当前频率 | 兆赫 | L1 | ❎ | | |
| `cpu.min_mhz` | 最低频率 | 兆赫 | L1 | ❎ | | |
| `cpu.max_mhz` | 最高频率 | 兆赫 | L1 | ❎ | | |
| `cpu.cache_l1_bytes` | 一级缓存 | 字节 | L1 | ❎ | | |
| `cpu.cache_l2_bytes` | 二级缓存 | 字节 | L1 | ❎ | | |
| `cpu.cache_l3_bytes` | 三级缓存 | 字节 | L1 | ❎ | | |
| `cpu.user_pct` | 用户态时间占比 | 百分比 | L1 | ✅ | | |
| `cpu.system_pct` | 内核态时间占比 | 百分比 | L1 | ✅ | | |
| `cpu.idle_pct` | 空闲占比 | 百分比 | L1 | ❎ | | |
| `cpu.nice_pct` | 调整优先级的用户态占比 | 百分比 | L1 | ❎ | | |
| `cpu.iowait_pct` | 等待IO占比 | 百分比 | L1 | ✅ | | |
| `cpu.irq_pct` | 硬中断占比 | 百分比 | L1 | ❎ | | |
| `cpu.softirq_pct` | 软中断占比 | 百分比 | L1 | ❎ | | |
| `cpu.steal_pct` | 被宿主机占用时间比例 | 百分比 | L1 | ✅ | | |
| `cpu.steal_pct.trend` | 被宿主机占用时间比例趋势 | 百分比 | L1 | ✅ | | |
| `cpu.guest_pct` | 运行客户机时间占比 | 百分比 | L1 | ❎ | | |
| `cpu.temp_c` | 最高封装温度 | 摄氏度 | L1 | ❎ | | |
| `cpu.power_w` | 当前封装功耗 | 瓦 | L1 | ❎ | | |
| `cpu.throttled` | 发生降频 | 布尔 | L1 | ❎ | | |
| `cpu.throttled_s` | 累计限频时间 | 秒 | L1 | ❎ | | |
| `cpu.context_switches_per_s` | 上下文切换速率 | 次/秒 | L1 | ✅ | | |
| `cpu.interrupts_per_s` | 中断速率 | 次/秒 | L1 | ❎ | | |
| `cpu.flags` | 处理器特性列表 | 集合（待定） | L2 | ❎ | | |
| `cpu.microcode` | 微码版本 | 纯文本 | L2 | ❎ | | |
| `cpu.governor` | 调频策略 | 纯文本 | L2 | ❎ | | |
| `cpu.topology` | 核心拓扑 | 集合（待定） | L2 | ❎ | | |
| `cpu.per_core` | 逐核心指标 | 集合（待定） | L2 | ❎ | | |

<a id="group-07"></a>

## 07　调度与负载

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `load.avg` | 最近1、5、15分钟平均负载 | 负载三元组 | L1 | ✅ | | |
| `load.avg.trend` | 1 分钟平均负载趋势 | 数值 | L1 | ✅ | | |
| `load.running_tasks` | 可运行任务数 | 计数或整数 | L1 | ✅ | | |
| `load.blocked_tasks` | 阻塞任务数 | 计数或整数 | L1 | ✅ | | |
| `load.total_tasks` | 调度任务总数 | 计数或整数 | L1 | ❎ | | |
| `load.forks_per_s` | 新建任务速率 | 次/秒 | L1 | ❎ | | |

<a id="group-08"></a>

## 08　物理内存

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `mem.used_pct` | 内存使用率 | 百分比 | L0 | ✅ | | |
| `mem.used_pct.trend` | 内存使用率趋势 | 百分比 | L1 | ✅ | | |
| `mem.used_bytes` | 已用 | 字节 | L1 | ✅ | | |
| `mem.available_bytes` | 可用 | 字节 | L1 | ✅ | | |
| `mem.total_bytes` | 总量 | 字节 | L1 | ✅ | | |
| `mem.free_bytes` | 完全空闲 | 字节 | L1 | ❎ | | |
| `mem.buffers_bytes` | 缓冲区 | 字节 | L1 | ❎ | | |
| `mem.cached_bytes` | 页缓存 | 字节 | L1 | ✅ | | |
| `mem.active_bytes` | 活跃内存 | 字节 | L1 | ❎ | | |
| `mem.inactive_bytes` | 非活跃内存 | 字节 | L1 | ❎ | | |
| `mem.dirty_bytes` | 待写回 | 字节 | L1 | ✅ | | |
| `mem.writeback_bytes` | 正在写回 | 字节 | L1 | ❎ | | |
| `mem.shared_bytes` | 共享内存 | 字节 | L1 | ❎ | | |
| `mem.slab_bytes` | 内核对象缓存 | 字节 | L1 | ❎ | | |
| `mem.reclaimable_bytes` | 可回收内核内存 | 字节 | L1 | ❎ | | |
| `mem.anon_bytes` | 匿名内存 | 字节 | L1 | ❎ | | |
| `mem.mapped_bytes` | 映射文件内存 | 字节 | L1 | ❎ | | |
| `mem.locked_bytes` | 锁定内存 | 字节 | L1 | ❎ | | |
| `mem.committed_bytes` | 已承诺虚拟内存 | 字节 | L1 | ❎ | | |
| `mem.commit_limit_bytes` | 虚拟内存承诺上限 | 字节 | L1 | ❎ | | |
| `mem.page_size_bytes` | 基础页大小 | 字节 | L1 | ❎ | | |
| `mem.hugepages_total` | 大页总数 | 计数或整数 | L1 | ❎ | | |
| `mem.hugepages_free` | 空闲大页数 | 计数或整数 | L1 | ❎ | | |
| `mem.hugepage_size_bytes` | 单个大页大小 | 字节 | L1 | ❎ | | |
| `mem.page_faults_per_s` | 缺页速率 | 次/秒 | L1 | ❎ | | |
| `mem.major_faults_per_s` | 重大缺页速率 | 次/秒 | L1 | ❎ | | |
| `mem.ecc_corrected` | 已纠正内存错误 | 计数或整数 | L1 | ❎ | | |
| `mem.ecc_uncorrected` | 未纠正内存错误 | 计数或整数 | L1 | ❎ | | |
| `mem.oom_kills` | 内存不足终止任务次数 | 计数或整数 | L2 | ❎ | | |
| `mem.modules` | 内存条规格摘要 | 集合（待定） | L2 | ❎ | | |

<a id="group-09"></a>

## 09　交换空间

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `swap.used_pct` | 交换空间使用率 | 百分比 | L0 | ✅ | | |
| `swap.used_pct.trend` | 交换空间使用率趋势 | 百分比 | L1 | ✅ | | |
| `swap.used_bytes` | 已用 | 字节 | L1 | ✅ | | |
| `swap.available_bytes` | 可用 | 字节 | L1 | ✅ | | |
| `swap.total_bytes` | 总量 | 字节 | L1 | ✅ | | |
| `swap.cached_bytes` | 交换缓存 | 字节 | L1 | ❎ | | |
| `swap.in_bytes_per_s` | 换入速率 | 字节/秒 | L1 | ✅ | | |
| `swap.out_bytes_per_s` | 换出速率 | 字节/秒 | L1 | ✅ | | |
| `swap.zram_bytes` | 压缩交换实际占用内存 | 字节 | L1 | ❎ | | |
| `swap.zram_logical_bytes` | 压缩前逻辑数据量 | 字节 | L1 | ❎ | | |
| `swap.devices` | 交换设备清单 | 集合（待定） | L2 | ❎ | | |

<a id="group-10"></a>

## 10　资源压力

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `pressure.cpu_some_pct` | CPU部分任务停顿比例 | 百分比 | L1 | ✅ | | |
| `pressure.mem_some_pct` | 内存部分任务停顿比例 | 百分比 | L1 | ✅ | | |
| `pressure.mem_full_pct` | 内存全部活跃任务停顿比例 | 百分比 | L1 | ❎ | | |
| `pressure.io_some_pct` | IO部分任务停顿比例 | 百分比 | L1 | ✅ | | |
| `pressure.io_full_pct` | IO全部活跃任务停顿比例 | 百分比 | L1 | ❎ | | |

<a id="group-11"></a>

## 11　存储空间与IO

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `disk.used_pct` | 磁盘容量使用率 | 百分比 | L0 | ✅ | | |
| `disk.used_pct.trend` | 磁盘容量使用率趋势 | 百分比 | L1 | ✅ | | |
| `disk.inode_used_pct` | 索引节点使用率 | 百分比 | L0 | ✅ | | |
| `disk.used_bytes` | 已用 | 字节 | L1 | ✅ | | |
| `disk.available_bytes` | 可用 | 字节 | L1 | ✅ | | |
| `disk.total_bytes` | 总量 | 字节 | L1 | ✅ | | |
| `disk.reserved_bytes` | 保留空间 | 字节 | L1 | ❎ | | |
| `disk.inodes_used` | 已用索引节点 | 计数或整数 | L1 | ❎ | | |
| `disk.inodes_available` | 可用索引节点 | 计数或整数 | L1 | ❎ | | |
| `disk.inodes_total` | 总索引节点 | 计数或整数 | L1 | ❎ | | |
| `disk.read_bytes_per_s` | 读取速度 | 字节/秒 | L1 | ✅ | | |
| `disk.read_bytes_per_s.trend` | 读取速度趋势 | 字节/秒 | L1 | ✅ | | |
| `disk.write_bytes_per_s` | 写入速度 | 字节/秒 | L1 | ✅ | | |
| `disk.write_bytes_per_s.trend` | 写入速度趋势 | 字节/秒 | L1 | ✅ | | |
| `disk.read_iops` | 读操作速率 | 操作/秒 | L1 | ✅ | | |
| `disk.write_iops` | 写操作速率 | 操作/秒 | L1 | ✅ | | |
| `disk.await_ms` | 平均IO耗时 | 毫秒 | L1 | ✅ | | |
| `disk.read_await_ms` | 平均读耗时 | 毫秒 | L1 | ❎ | | |
| `disk.write_await_ms` | 平均写耗时 | 毫秒 | L1 | ❎ | | |
| `disk.read_bytes` | 累计读取 | 字节 | L1 | ❎ | | |
| `disk.write_bytes` | 累计写入 | 字节 | L1 | ❎ | | |
| `disk.reads` | 累计读次数 | 计数或整数 | L1 | ❎ | | |
| `disk.writes` | 累计写次数 | 计数或整数 | L1 | ❎ | | |
| `disk.busy_pct` | 最繁忙设备忙碌占比 | 百分比 | L1 | ❎ | | |
| `disk.queue_depth` | 平均队列深度 | 数值 | L1 | ❎ | | |
| `disk.inflight` | 当前未完成请求 | 计数或整数 | L1 | ❎ | | |
| `disk.device_count` | 块设备数 | 计数或整数 | L1 | ❎ | | |
| `disk.mount_count` | 挂载数 | 计数或整数 | L1 | ❎ | | |
| `disk.temp_c` | 最高硬盘温度 | 摄氏度 | L1 | ❎ | | |
| `disk.devices` | 按块设备统计 | 集合（待定） | L2 | ❎ | | |
| `disk.volumes` | 按卷统计 | 集合（待定） | L2 | ❎ | | |
| `disk.mountpoints` | 挂载点清单 | 集合（待定） | L2 | ❎ | | |
| `disk.filesystems` | 文件系统清单 | 集合（待定） | L2 | ❎ | | |
| `disk.readonly_count` | 只读挂载数量 | 计数或整数 | L2 | ❎ | | |
| `disk.io_errors` | 累计IO错误 | 计数或整数 | L2 | ❎ | | |

<a id="group-12"></a>

## 12　硬盘健康与阵列

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `storage.healthy` | 存储健康检查通过 | 布尔 | L0 | ❎ | | |
| `storage.media_type` | 存储介质类型 | 枚举 | L1 | ❎ | | |
| `storage.life_remaining_pct` | 最小剩余寿命 | 百分比 | L1 | ❎ | | |
| `storage.spare_pct` | 最小可用备用空间比例 | 百分比 | L1 | ❎ | | |
| `storage.power_on_hours` | 最长累计通电时间 | 小时 | L1 | ❎ | | |
| `storage.power_cycles` | 累计通电次数 | 计数或整数 | L1 | ❎ | | |
| `storage.unsafe_shutdowns` | 异常断电次数 | 计数或整数 | L1 | ❎ | | |
| `storage.media_errors` | 介质错误数 | 计数或整数 | L1 | ❎ | | |
| `storage.reallocated_sectors` | 重映射扇区数 | 计数或整数 | L1 | ❎ | | |
| `storage.pending_sectors` | 待处理扇区数 | 计数或整数 | L1 | ❎ | | |
| `storage.uncorrectable_errors` | 不可纠正错误数 | 计数或整数 | L1 | ❎ | | |
| `storage.smart_status` | 硬盘自检状态 | 枚举 | L2 | ❎ | | |
| `storage.smart_devices` | 各盘健康摘要 | 集合（待定） | L2 | ❎ | | |
| `storage.raid_level` | 阵列级别 | 纯文本 | L2 | ❎ | | |
| `storage.raid_state` | 阵列状态 | 枚举 | L2 | ❎ | | |
| `storage.raid_degraded` | 降级阵列数 | 计数或整数 | L2 | ❎ | | |
| `storage.rebuild_pct` | 阵列重建进度 | 百分比 | L2 | ❎ | | |
| `storage.pools` | 存储池清单 | 集合（待定） | L2 | ❎ | | |
| `storage.snapshots` | 快照数 | 计数或整数 | L2 | ❎ | | |
| `storage.scrub_at` | 最近数据巡检时间 | Unix 秒 | L2 | ❎ | | |

<a id="group-13"></a>

## 13　主机网络计数

收发字节、错误和丢弃计数共用汇报区间。六项分别授权，共同覆盖 `(net.window_start, reported_at]`。上次汇报以 Agent 收到匹配的 `stored` 为准。断线时允许区间延长，重叠部分按[业务规则第 6 节](../spec/fields.md)去重。暂时缺少已支持且获授权的项时，整组暂缓。

**Board 本地统计。** `net.tx_total_bytes` 和 `net.rx_total_bytes` 分别由 Kagami 对 `net.tx_bytes` 和 `net.rx_bytes` 的有效增量求累计，供历史两点差分。两项仅在此登记字段含义、单位和公开级别，计算与存储见 [Kagami 数据库规范第 3.4、5.3 节](../../kagami/docs/backend/database.md)。

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `net.tx_bytes_per_s` | 上行字节速率 | 字节/秒 | L1 | ✅ | | |
| `net.tx_bytes_per_s.trend` | 上行字节速率趋势 | 字节/秒 | L1 | ✅ | | |
| `net.rx_bytes_per_s` | 下行字节速率 | 字节/秒 | L1 | ✅ | | |
| `net.rx_bytes_per_s.trend` | 下行字节速率趋势 | 字节/秒 | L1 | ✅ | | |
| `net.window_start` | 流量统计起点 | Unix 秒 | L1 | ✅ | | |
| `net.tx_bytes` | 自上次汇报以来累计上行字节 | 字节 | L1 | ✅ | | |
| `net.rx_bytes` | 自上次汇报以来累计下行字节 | 字节 | L1 | ✅ | | |
| `net.tx_total_bytes` | 截至本次汇报累计上传字节数（Board） | 字节 | L1 | ✅ | | |
| `net.tx_total_bytes.trend` | 截至本次汇报累计上传字节数趋势 | 字节 | L1 | ✅ | | |
| `net.rx_total_bytes` | 截至本次汇报累计下载字节数（Board） | 字节 | L1 | ✅ | | |
| `net.rx_total_bytes.trend` | 截至本次汇报累计下载字节数趋势 | 字节 | L1 | ✅ | | |
| `net.tx_packets` | 累计发包数 | 计数或整数 | L1 | ❎ | | |
| `net.rx_packets` | 累计收包数 | 计数或整数 | L1 | ❎ | | |
| `net.tx_packets_per_s` | 发包速率 | 次/秒 | L1 | ✅ | | |
| `net.rx_packets_per_s` | 收包速率 | 次/秒 | L1 | ✅ | | |
| `net.tx_errors` | 区间发送错误次数 | 计数或整数 | L1 | ✅ | | |
| `net.rx_errors` | 区间接收错误次数 | 计数或整数 | L1 | ✅ | | |
| `net.tx_dropped` | 区间发送丢弃包数 | 计数或整数 | L1 | ✅ | | |
| `net.rx_dropped` | 区间接收丢弃包数 | 计数或整数 | L1 | ✅ | | |
| `net.tx_util_pct` | 上行带宽利用率 | 百分比 | L1 | ❎ | | |
| `net.rx_util_pct` | 下行带宽利用率 | 百分比 | L1 | ❎ | | |
| `net.link_mbps` | 链路协商速率 | 兆比特/秒 | L1 | ❎ | | |
| `net.interfaces_up` | 已启用接口数 | 计数或整数 | L1 | ❎ | | |
| `net.interfaces_total` | 接口总数 | 计数或整数 | L1 | ❎ | | |
| `net.interfaces` | 逐接口指标与接口名 | 集合（待定） | L2 | ❎ | | |
| `net.default_interface` | 默认出口接口 | 纯文本 | L2 | ❎ | | |
| `net.mtu_bytes` | 出口最大传输单元 | 字节 | L2 | ❎ | | |
| `net.duplex` | 双工模式 | 枚举 | L2 | ❎ | | |
| `net.link_changes` | 链路状态变化次数 | 计数或整数 | L2 | ❎ | | |

<a id="group-14"></a>

## 14　网络身份与配置

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `network.ipv4_enabled` | 支持IPv4 | 布尔 | L1 | ❎ | | |
| `network.ipv6_enabled` | 支持IPv6 | 布尔 | L1 | ❎ | | |
| `network.ipv4` | 公网IPv4 | IP 地址 | L2 | ✅ | | |
| `network.ipv6` | 公网IPv6 | IP 地址 | L2 | ✅ | | |
| `network.private_ip` | 主要私网地址 | IP 地址 | L2 | ✅ | | |
| `network.addresses` | 本机地址列表 | 集合（待定） | L2 | ❎ | | |
| `network.mac` | 网卡物理地址 | 纯文本 | L2 | ❎ | | |
| `network.gateway` | 默认网关 | IP 地址 | L2 | ❎ | | |
| `network.dns_servers` | 解析器列表 | 集合（待定） | L2 | ❎ | | |
| `network.routes` | 路由摘要 | 集合（待定） | L2 | ❎ | | |
| `network.ports` | 本机监听端口清单 | 集合（待定） | L2 | ❎ | | |
| `network.vpn_active` | 隧道已连接 | 布尔 | L2 | ❎ | | |
| `network.proxy_enabled` | 使用代理 | 布尔 | L2 | ❎ | | |
| `network.vlan_id` | 虚拟局域网编号 | 计数或整数 | L2 | ❎ | | |

<a id="group-15"></a>

## 15　连接与协议栈

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `socket.tcp_established` | 已建立TCP连接数 | 计数或整数 | L1 | ❎ | | |
| `socket.tcp_time_wait` | 等待回收TCP连接数 | 计数或整数 | L1 | ❎ | | |
| `socket.udp_in_use` | 使用中的UDP套接字 | 计数或整数 | L1 | ❎ | | |
| `socket.tcp_retransmits_per_s` | 重传段速率 | 次/秒 | L1 | ❎ | | |
| `socket.tcp_retransmit_pct` | 重传比例 | 百分比 | L1 | ❎ | | |
| `socket.tcp_resets` | 累计复位次数 | 计数或整数 | L1 | ❎ | | |
| `socket.tcp_connections_per_s` | 新建连接速率 | 次/秒 | L1 | ❎ | | |
| `socket.sockets_used` | 套接字占用数 | 计数或整数 | L1 | ❎ | | |
| `socket.tcp_listen` | 监听套接字数 | 计数或整数 | L2 | ❎ | | |
| `socket.tcp_syn_recv` | 半连接数 | 计数或整数 | L2 | ❎ | | |
| `socket.tcp_close_wait` | 等待本端关闭数 | 计数或整数 | L2 | ❎ | | |
| `socket.tcp_orphans` | 孤立套接字数 | 计数或整数 | L2 | ❎ | | |
| `socket.listen_overflows` | 监听队列溢出次数 | 计数或整数 | L2 | ❎ | | |
| `socket.conntrack_used` | 跟踪表已用条目 | 计数或整数 | L2 | ❎ | | |
| `socket.conntrack_max` | 跟踪表容量 | 计数或整数 | L2 | ❎ | | |
| `socket.conntrack_pct` | 跟踪表占用率 | 百分比 | L2 | ❎ | | |

<a id="group-16"></a>

## 16　授权目标的连通性

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `probe.available` | 目标可达 | 布尔 | L0 | ❎ | | |
| `probe.latency_ms` | 往返延迟 | 毫秒 | L0 | ❎ | | |
| `probe.loss_pct` | 丢包比例 | 百分比 | L0 | ❎ | | |
| `probe.jitter_ms` | 延迟抖动 | 毫秒 | L0 | ❎ | | |
| `probe.availability_pct` | 窗口可用率 | 百分比 | L0 | ❎ | | |
| `probe.kind` | 检查类型 | 枚举 | L1 | ❎ | | |
| `probe.dns_ms` | 域名解析耗时 | 毫秒 | L1 | ❎ | | |
| `probe.connect_ms` | 连接耗时 | 毫秒 | L1 | ❎ | | |
| `probe.tls_ms` | 握手耗时 | 毫秒 | L1 | ❎ | | |
| `probe.ttfb_ms` | 首字节耗时 | 毫秒 | L1 | ❎ | | |
| `probe.total_ms` | 请求总耗时 | 毫秒 | L1 | ❎ | | |
| `probe.p50_ms` | 延迟中位数 | 毫秒 | L1 | ❎ | | |
| `probe.p95_ms` | 延迟第95百分位 | 毫秒 | L1 | ❎ | | |
| `probe.p99_ms` | 延迟第99百分位 | 毫秒 | L1 | ❎ | | |
| `probe.http_status` | 响应状态码 | 计数或整数 | L1 | ❎ | | |
| `probe.ipv4_ok` | IPv4可达 | 布尔 | L1 | ❎ | | |
| `probe.ipv6_ok` | IPv6可达 | 布尔 | L1 | ❎ | | |
| `probe.checks` | 窗口检查次数 | 计数或整数 | L1 | ❎ | | |
| `probe.failures` | 窗口失败次数 | 计数或整数 | L1 | ❎ | | |
| `probe.consecutive_failures` | 连续失败次数 | 计数或整数 | L1 | ❎ | | |
| `probe.window_s` | 统计窗口 | 秒 | L1 | ❎ | | |
| `probe.target_id` | 目标内部别名 | 标识 | L2 | ❎ | | |
| `probe.last_error_code` | 最近失败类别 | 枚举 | L2 | ❎ | | |
| `probe.targets` | 逐目标检测摘要 | 集合（待定） | L2 | ❎ | | |

<a id="group-17"></a>

## 17　流量配额与计费

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `traffic.quota_used_pct` | 周期流量配额使用率 | 百分比 | L0 | ❎ | | |
| `traffic.cycle_tx_bytes` | 本周期上行 | 字节 | L1 | ❎ | | |
| `traffic.cycle_rx_bytes` | 本周期下行 | 字节 | L1 | ❎ | | |
| `traffic.cycle_total_bytes` | 双向合计 | 字节 | L1 | ❎ | | |
| `traffic.billed_bytes` | 本周期计费流量 | 字节 | L1 | ❎ | | |
| `traffic.quota_bytes` | 配额总量 | 字节 | L1 | ❎ | | |
| `traffic.remaining_bytes` | 剩余配额 | 字节 | L1 | ❎ | | |
| `traffic.projected_bytes` | 预计周期总量 | 字节 | L1 | ❎ | | |
| `traffic.billing_mode` | 流量计费方向 | 枚举 | L1 | ❎ | | |
| `traffic.cycle_start` | 本期开始时间 | Unix 秒 | L2 | ❎ | | |
| `traffic.reset_at` | 下次重置时间 | Unix 秒 | L2 | ❎ | | |
| `traffic.overage_bytes` | 超额计费量 | 字节 | L2 | ❎ | | |

<a id="group-18"></a>

## 18　图形与计算加速器

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `gpu.used_pct` | 计算单元利用率 | 百分比 | L0 | ❎ | | |
| `gpu.mem_used_pct` | 显存使用率 | 百分比 | L0 | ❎ | | |
| `gpu.count` | 设备数量 | 计数或整数 | L1 | ❎ | | |
| `gpu.vendor` | 厂商 | 纯文本 | L1 | ❎ | | |
| `gpu.model` | 型号 | 纯文本 | L1 | ❎ | | |
| `gpu.mem_total_bytes` | 显存总量 | 字节 | L1 | ❎ | | |
| `gpu.mem_used_bytes` | 显存已用 | 字节 | L1 | ❎ | | |
| `gpu.mem_available_bytes` | 显存可用 | 字节 | L1 | ❎ | | |
| `gpu.mem_busy_pct` | 显存控制器忙碌率 | 百分比 | L1 | ❎ | | |
| `gpu.temp_c` | 核心温度 | 摄氏度 | L1 | ❎ | | |
| `gpu.hotspot_c` | 热点温度 | 摄氏度 | L1 | ❎ | | |
| `gpu.mem_temp_c` | 显存温度 | 摄氏度 | L1 | ❎ | | |
| `gpu.power_w` | 瞬时功耗 | 瓦 | L1 | ❎ | | |
| `gpu.power_limit_w` | 功耗上限 | 瓦 | L1 | ❎ | | |
| `gpu.clock_mhz` | 核心频率 | 兆赫 | L1 | ❎ | | |
| `gpu.mem_clock_mhz` | 显存频率 | 兆赫 | L1 | ❎ | | |
| `gpu.fan_pct` | 风扇转速比例 | 百分比 | L1 | ❎ | | |
| `gpu.encoder_pct` | 编码利用率 | 百分比 | L1 | ❎ | | |
| `gpu.decoder_pct` | 解码利用率 | 百分比 | L1 | ❎ | | |
| `gpu.throttled` | 正在降频 | 布尔 | L1 | ❎ | | |
| `gpu.ecc_errors` | 纠错事件数 | 计数或整数 | L1 | ❎ | | |
| `gpu.driver_version` | 驱动版本 | 纯文本 | L2 | ❎ | | |
| `gpu.runtime_version` | 计算运行时版本 | 纯文本 | L2 | ❎ | | |
| `gpu.devices` | 逐卡指标 | 集合（待定） | L2 | ❎ | | |
| `gpu.partitions` | 计算分区摘要 | 集合（待定） | L2 | ❎ | | |
| `gpu.active_processes` | 占用加速器的进程数 | 计数或整数 | L2 | ❎ | | |

<a id="group-19"></a>

## 19　传感器与机箱

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `sensor.healthy` | 传感器健康检查通过 | 布尔 | L0 | ❎ | | |
| `sensor.board_temp_c` | 主板温度 | 摄氏度 | L1 | ❎ | | |
| `sensor.ambient_temp_c` | 环境温度 | 摄氏度 | L1 | ❎ | | |
| `sensor.inlet_temp_c` | 进风温度 | 摄氏度 | L1 | ❎ | | |
| `sensor.outlet_temp_c` | 出风温度 | 摄氏度 | L1 | ❎ | | |
| `sensor.max_temp_c` | 最高传感器温度 | 摄氏度 | L1 | ❎ | | |
| `sensor.fan_rpm` | 最低运行风扇转速 | 转/分 | L1 | ❎ | | |
| `sensor.fan_failed` | 故障风扇数 | 计数或整数 | L1 | ❎ | | |
| `sensor.humidity_pct` | 相对湿度 | 百分比 | L1 | ❎ | | |
| `sensor.readings` | 传感器逐项读数 | 集合（待定） | L2 | ❎ | | |
| `sensor.chassis_open` | 机箱开启 | 布尔 | L2 | ❎ | | |

<a id="group-20"></a>

## 20　整机供电与能耗

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `power.on_battery` | 电池供电 | 布尔 | L0 | ❎ | | |
| `power.battery_pct` | 电池余量 | 百分比 | L0 | ❎ | | |
| `power.draw_w` | 整机实时功率 | 瓦 | L1 | ❎ | | |
| `power.cap_w` | 整机功率上限 | 瓦 | L1 | ❎ | | |
| `power.energy_wh` | 累计耗电 | 瓦时 | L1 | ❎ | | |
| `power.input_v` | 输入电压 | 伏 | L1 | ❎ | | |
| `power.current_a` | 输入电流 | 安 | L1 | ❎ | | |
| `power.frequency_hz` | 供电频率 | 赫兹 | L1 | ❎ | | |
| `power.battery_health_pct` | 电池健康度 | 百分比 | L1 | ❎ | | |
| `power.battery_cycles` | 电池循环次数 | 计数或整数 | L1 | ❎ | | |
| `power.charging` | 正在充电 | 布尔 | L1 | ❎ | | |
| `power.remaining_s` | 预计剩余供电时长 | 秒 | L1 | ❎ | | |
| `power.psu_count` | 电源数量 | 计数或整数 | L1 | ❎ | | |
| `power.psu_failed` | 电源故障数 | 计数或整数 | L1 | ❎ | | |
| `power.source` | 供电来源 | 枚举 | L2 | ❎ | | |
| `power.psus` | 电源模块状态 | 集合（待定） | L2 | ❎ | | |

<a id="group-21"></a>

## 21　不间断电源

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `ups.healthy` | 自检通过 | 布尔 | L0 | ❎ | | |
| `ups.charge_pct` | 电池电量 | 百分比 | L1 | ❎ | | |
| `ups.load_pct` | 负载比例 | 百分比 | L1 | ❎ | | |
| `ups.input_v` | 输入电压 | 伏 | L1 | ❎ | | |
| `ups.output_v` | 输出电压 | 伏 | L1 | ❎ | | |
| `ups.temp_c` | 电池温度 | 摄氏度 | L1 | ❎ | | |
| `ups.state` | 供电状态 | 枚举 | L2 | ❎ | | |
| `ups.runtime_s` | 剩余续航 | 秒 | L2 | ❎ | | |
| `ups.last_test_at` | 最近自检时间 | Unix 秒 | L2 | ❎ | | |
| `ups.replace_battery` | 电池需更换 | 布尔 | L2 | ❎ | | |

<a id="group-22"></a>

## 22　进程与资源限制

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `process.count` | 进程总数 | 计数或整数 | L1 | ❎ | | |
| `process.running` | 运行进程数 | 计数或整数 | L1 | ❎ | | |
| `process.sleeping` | 睡眠进程数 | 计数或整数 | L1 | ❎ | | |
| `process.stopped` | 暂停进程数 | 计数或整数 | L1 | ❎ | | |
| `process.zombies` | 僵尸进程数 | 计数或整数 | L1 | ❎ | | |
| `process.threads` | 线程总数 | 计数或整数 | L1 | ❎ | | |
| `process.fd_used` | 已用文件句柄 | 计数或整数 | L1 | ❎ | | |
| `process.fd_limit` | 文件句柄上限 | 计数或整数 | L1 | ❎ | | |
| `process.fd_pct` | 句柄使用率 | 百分比 | L1 | ❎ | | |
| `process.pid_limit` | 进程号上限 | 计数或整数 | L1 | ❎ | | |
| `process.top_cpu` | 按CPU排序的进程摘要 | 集合（待定） | L2 | ❎ | | |
| `process.top_mem` | 按内存排序的进程摘要 | 集合（待定） | L2 | ❎ | | |
| `process.top_io` | 按IO排序的进程摘要 | 集合（待定） | L2 | ❎ | | |
| `process.watched` | 指定进程运行指标 | 集合（待定） | L2 | ❎ | | |

<a id="group-23"></a>

## 23　系统清单与事件

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `system.processes` | 脱敏进程清单 | 集合（待定） | L2 | ❎ | | |
| `system.users` | 已登录用户别名 | 集合（待定） | L2 | ❎ | | |
| `system.logs` | 脱敏系统事件摘要 | 集合（待定） | L2 | ❎ | | |
| `system.sessions` | 活跃会话数 | 计数或整数 | L2 | ❎ | | |
| `system.logged_in_users` | 登录用户数 | 计数或整数 | L2 | ❎ | | |
| `system.last_login_at` | 最近登录时间 | Unix 秒 | L2 | ❎ | | |
| `system.packages` | 已安装软件包数 | 计数或整数 | L2 | ❎ | | |
| `system.updates_pending` | 待更新包数 | 计数或整数 | L2 | ❎ | | |
| `system.reboot_required` | 等待重启 | 布尔 | L2 | ❎ | | |
| `system.crash_count` | 崩溃事件数 | 计数或整数 | L2 | ❎ | | |
| `system.kernel_errors` | 内核错误数 | 计数或整数 | L2 | ❎ | | |

<a id="group-24"></a>

## 24　托管服务

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `service.healthy` | 服务总体健康 | 布尔 | L0 | ❎ | | |
| `service.total` | 受监控服务总数 | 计数或整数 | L1 | ❎ | | |
| `service.running` | 运行中数量 | 计数或整数 | L1 | ❎ | | |
| `service.failed` | 失败数量 | 计数或整数 | L1 | ❎ | | |
| `service.degraded` | 降级数量 | 计数或整数 | L1 | ❎ | | |
| `service.restarts` | 累计重启次数 | 计数或整数 | L1 | ❎ | | |
| `service.availability_pct` | 服务窗口可用率 | 百分比 | L1 | ❎ | | |
| `service.name` | 服务内部别名 | 纯文本 | L2 | ❎ | | |
| `service.state` | 指定服务状态 | 枚举 | L2 | ❎ | | |
| `service.version` | 服务软件版本 | 纯文本 | L2 | ❎ | | |
| `service.uptime_s` | 服务运行时长 | 秒 | L2 | ❎ | | |
| `service.last_exit_code` | 最近退出码 | 有符号整数 | L2 | ❎ | | |
| `service.last_restart_at` | 最近重启时间 | Unix 秒 | L2 | ❎ | | |
| `service.restart_count` | 指定服务重启次数 | 计数或整数 | L2 | ❎ | | |
| `service.items` | 逐服务状态 | 集合（待定） | L2 | ❎ | | |

<a id="group-25"></a>

## 25　定时任务

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `job.healthy` | 任务总体健康 | 布尔 | L0 | ❎ | | |
| `job.total` | 监控任务总数 | 计数或整数 | L1 | ❎ | | |
| `job.running` | 执行中数量 | 计数或整数 | L1 | ❎ | | |
| `job.failed` | 最近执行失败数量 | 计数或整数 | L1 | ❎ | | |
| `job.duration_s` | 上次耗时 | 秒 | L1 | ❎ | | |
| `job.name` | 任务内部别名 | 纯文本 | L2 | ❎ | | |
| `job.last_run_at` | 最近执行时间 | Unix 秒 | L2 | ❎ | | |
| `job.next_run_at` | 下次执行时间 | Unix 秒 | L2 | ❎ | | |
| `job.last_success_at` | 上次成功时间 | Unix 秒 | L2 | ❎ | | |
| `job.exit_code` | 最近退出码 | 有符号整数 | L2 | ❎ | | |
| `job.missed` | 错过的执行次数 | 计数或整数 | L2 | ❎ | | |
| `job.items` | 逐任务状态 | 集合（待定） | L2 | ❎ | | |

<a id="group-26"></a>

## 26　容器与运行时

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `container.runtime` | 运行时类型 | 枚举 | L1 | ❎ | | |
| `container.total` | 容器总数 | 计数或整数 | L1 | ❎ | | |
| `container.running` | 运行中数量 | 计数或整数 | L1 | ❎ | | |
| `container.stopped` | 停止数量 | 计数或整数 | L1 | ❎ | | |
| `container.paused` | 暂停数量 | 计数或整数 | L1 | ❎ | | |
| `container.restarting` | 重启中数量 | 计数或整数 | L1 | ❎ | | |
| `container.unhealthy` | 不健康数量 | 计数或整数 | L1 | ❎ | | |
| `container.images` | 镜像数 | 计数或整数 | L1 | ❎ | | |
| `container.image_bytes` | 镜像占用空间 | 字节 | L1 | ❎ | | |
| `container.volumes` | 卷数量 | 计数或整数 | L1 | ❎ | | |
| `container.runtime_version` | 运行时版本 | 纯文本 | L2 | ❎ | | |
| `container.names` | 容器别名清单 | 集合（待定） | L2 | ❎ | | |
| `container.image_refs` | 镜像引用摘要 | 集合（待定） | L2 | ❎ | | |
| `container.items` | 逐容器指标 | 集合（待定） | L2 | ❎ | | |
| `container.networks` | 容器网络别名 | 集合（待定） | L2 | ❎ | | |
| `container.privileged_count` | 特权容器数量 | 计数或整数 | L2 | ❎ | | |

<a id="group-27"></a>

## 27　资源控制组

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `cgroup.cpu_limit_cores` | 配额折合核心数 | 数值 | L1 | ✅ | | |
| `cgroup.cpu_used_pct` | 相对配额的CPU使用率 | 百分比 | L1 | ❎ | | |
| `cgroup.cpu_throttled_s` | 累计限流时长 | 秒 | L1 | ❎ | | |
| `cgroup.cpu_throttled_count` | 累计限流次数 | 计数或整数 | L1 | ❎ | | |
| `cgroup.mem_limit_bytes` | 内存上限 | 字节 | L1 | ✅ | | |
| `cgroup.mem_used_bytes` | 内存已用 | 字节 | L1 | ✅ | | |
| `cgroup.mem_used_pct` | 内存占限额比例 | 百分比 | L1 | ✅ | | |
| `cgroup.swap_limit_bytes` | 交换上限 | 字节 | L1 | ❎ | | |
| `cgroup.swap_used_bytes` | 交换占用 | 字节 | L1 | ❎ | | |
| `cgroup.pids_used` | 已用任务数 | 计数或整数 | L1 | ❎ | | |
| `cgroup.pids_limit` | 任务上限 | 计数或整数 | L1 | ❎ | | |
| `cgroup.read_bytes_per_s` | 读取速率 | 字节/秒 | L1 | ❎ | | |
| `cgroup.write_bytes_per_s` | 写入速率 | 字节/秒 | L1 | ❎ | | |
| `cgroup.version` | 控制组版本 | 枚举 | L2 | ❎ | | |
| `cgroup.oom_kills` | 超限终止次数 | 计数或整数 | L2 | ❎ | | |
| `cgroup.groups` | 逐组资源摘要 | 集合（待定） | L2 | ❎ | | |

<a id="group-28"></a>

## 28　虚拟机宿主

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `vm.total` | 虚拟机数量 | 计数或整数 | L1 | ❎ | | |
| `vm.running` | 运行数量 | 计数或整数 | L1 | ❎ | | |
| `vm.paused` | 挂起数量 | 计数或整数 | L1 | ❎ | | |
| `vm.stopped` | 关机数量 | 计数或整数 | L1 | ❎ | | |
| `vm.vcpus` | 分配虚拟核心数 | 计数或整数 | L1 | ❎ | | |
| `vm.allocated_bytes` | 分配内存 | 字节 | L1 | ❎ | | |
| `vm.used_bytes` | 实际使用内存 | 字节 | L1 | ❎ | | |
| `vm.hypervisor` | 管理程序名称 | 纯文本 | L2 | ❎ | | |
| `vm.hypervisor_version` | 管理程序版本 | 纯文本 | L2 | ❎ | | |
| `vm.guests` | 逐虚拟机摘要 | 集合（待定） | L2 | ❎ | | |
| `vm.snapshots` | 虚拟机快照数 | 计数或整数 | L2 | ❎ | | |

<a id="group-29"></a>

## 29　集群与编排

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `k8s.nodes` | 节点数 | 计数或整数 | L1 | ❎ | | |
| `k8s.nodes_ready` | 就绪节点数 | 计数或整数 | L1 | ❎ | | |
| `k8s.pods` | 工作单元总数 | 计数或整数 | L1 | ❎ | | |
| `k8s.pods_running` | 运行中数量 | 计数或整数 | L1 | ❎ | | |
| `k8s.pods_pending` | 等待数量 | 计数或整数 | L1 | ❎ | | |
| `k8s.pods_failed` | 失败数量 | 计数或整数 | L1 | ❎ | | |
| `k8s.restarts` | 容器累计重启次数 | 计数或整数 | L1 | ❎ | | |
| `k8s.replicas_desired` | 期望副本数 | 计数或整数 | L1 | ❎ | | |
| `k8s.replicas_ready` | 就绪副本数 | 计数或整数 | L1 | ❎ | | |
| `k8s.version` | 集群版本 | 纯文本 | L2 | ❎ | | |
| `k8s.cluster_id` | 集群别名 | 标识 | L2 | ❎ | | |
| `k8s.namespace` | 命名空间 | 纯文本 | L2 | ❎ | | |
| `k8s.node_name` | 节点名 | 纯文本 | L2 | ❎ | | |
| `k8s.pod_name` | 工作单元名 | 纯文本 | L2 | ❎ | | |
| `k8s.workloads` | 工作负载摘要 | 集合（待定） | L2 | ❎ | | |
| `k8s.events` | 脱敏事件摘要 | 集合（待定） | L2 | ❎ | | |

<a id="group-30"></a>

## 30　受监控网站与反向代理

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `web.available` | 站点可用 | 布尔 | L0 | ❎ | | |
| `web.requests_per_s` | 请求速率 | 次/秒 | L1 | ❎ | | |
| `web.active_connections` | 活跃连接数 | 计数或整数 | L1 | ❎ | | |
| `web.requests` | 请求总数 | 计数或整数 | L1 | ❎ | | |
| `web.responses_2xx` | 成功响应数 | 计数或整数 | L1 | ❎ | | |
| `web.responses_3xx` | 重定向响应数 | 计数或整数 | L1 | ❎ | | |
| `web.responses_4xx` | 客户端错误数 | 计数或整数 | L1 | ❎ | | |
| `web.responses_5xx` | 服务端错误数 | 计数或整数 | L1 | ❎ | | |
| `web.error_pct` | 请求错误率 | 百分比 | L1 | ❎ | | |
| `web.latency_ms` | 平均耗时 | 毫秒 | L1 | ❎ | | |
| `web.p95_ms` | 第95百分位耗时 | 毫秒 | L1 | ❎ | | |
| `web.p99_ms` | 第99百分位耗时 | 毫秒 | L1 | ❎ | | |
| `web.tx_bytes_per_s` | 响应速率 | 字节/秒 | L1 | ❎ | | |
| `web.rx_bytes_per_s` | 请求速率 | 字节/秒 | L1 | ❎ | | |
| `web.cache_hit_pct` | 缓存命中率 | 百分比 | L1 | ❎ | | |
| `web.upstream_errors` | 上游错误数 | 计数或整数 | L2 | ❎ | | |
| `web.upstream_ms` | 上游平均耗时 | 毫秒 | L2 | ❎ | | |
| `web.sites` | 各站点摘要 | 集合（待定） | L2 | ❎ | | |

<a id="group-31"></a>

## 31　授权站点证书

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `tls.valid` | 证书验证通过 | 布尔 | L0 | ❎ | | |
| `tls.days_left` | 距离到期天数可为负数 | 天 | L1 | ❎ | | |
| `tls.expires_at` | 过期时间 | Unix 秒 | L1 | ❎ | | |
| `tls.issuer` | 签发机构 | 纯文本 | L1 | ❎ | | |
| `tls.protocol` | 协商协议版本 | 枚举 | L1 | ❎ | | |
| `tls.subject` | 证书主体 | 纯文本 | L2 | ❎ | | |
| `tls.names` | 证书域名清单 | 集合（待定） | L2 | ❎ | | |
| `tls.fingerprint` | 公开证书指纹 | 纯文本 | L2 | ❎ | | |
| `tls.last_renewal_at` | 最近续期时间 | Unix 秒 | L2 | ❎ | | |
| `tls.renewal_error` | 续期失败类别 | 枚举 | L2 | ❎ | | |

<a id="group-32"></a>

## 32　解析服务

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `dns.healthy` | 解析自检通过 | 布尔 | L0 | ❎ | | |
| `dns.queries_per_s` | 查询速率 | 次/秒 | L1 | ❎ | | |
| `dns.failures_per_s` | 失败速率 | 次/秒 | L1 | ❎ | | |
| `dns.cache_hit_pct` | 命中率 | 百分比 | L1 | ❎ | | |
| `dns.latency_ms` | 平均解析耗时 | 毫秒 | L1 | ❎ | | |
| `dns.nxdomain_pct` | 不存在域名响应比例 | 百分比 | L1 | ❎ | | |
| `dns.servfail_pct` | 服务失败比例 | 百分比 | L1 | ❎ | | |
| `dns.resolver_id` | 解析器别名 | 标识 | L2 | ❎ | | |
| `dns.zones` | 托管区域数 | 计数或整数 | L2 | ❎ | | |
| `dns.zone_status` | 区域同步摘要 | 集合（待定） | L2 | ❎ | | |

<a id="group-33"></a>

## 33　数据库

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `db.healthy` | 数据库自检通过 | 布尔 | L0 | ❎ | | |
| `db.connections` | 连接数 | 计数或整数 | L1 | ❎ | | |
| `db.active_connections` | 活动连接数 | 计数或整数 | L1 | ❎ | | |
| `db.connection_limit` | 连接上限 | 计数或整数 | L1 | ❎ | | |
| `db.queries_per_s` | 查询速率 | 次/秒 | L1 | ❎ | | |
| `db.transactions_per_s` | 事务速率 | 次/秒 | L1 | ❎ | | |
| `db.latency_ms` | 平均查询耗时 | 毫秒 | L1 | ❎ | | |
| `db.p95_ms` | 查询第95百分位耗时 | 毫秒 | L1 | ❎ | | |
| `db.cache_hit_pct` | 缓存命中率 | 百分比 | L1 | ❎ | | |
| `db.size_bytes` | 数据总量 | 字节 | L1 | ❎ | | |
| `db.reads_per_s` | 读操作速率 | 次/秒 | L1 | ❎ | | |
| `db.writes_per_s` | 写操作速率 | 次/秒 | L1 | ❎ | | |
| `db.engine` | 数据库引擎 | 纯文本 | L2 | ❎ | | |
| `db.version` | 数据库版本 | 纯文本 | L2 | ❎ | | |
| `db.role` | 复制角色 | 枚举 | L2 | ❎ | | |
| `db.slow_queries` | 慢查询数 | 计数或整数 | L2 | ❎ | | |
| `db.deadlocks` | 死锁数 | 计数或整数 | L2 | ❎ | | |
| `db.lock_waits` | 锁等待数 | 计数或整数 | L2 | ❎ | | |
| `db.replica_lag_s` | 复制延迟 | 秒 | L2 | ❎ | | |
| `db.replication_ok` | 复制正常 | 布尔 | L2 | ❎ | | |
| `db.instances` | 各实例统计 | 集合（待定） | L2 | ❎ | | |

<a id="group-34"></a>

## 34　缓存服务

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `cache.healthy` | 服务可用 | 布尔 | L0 | ❎ | | |
| `cache.hit_pct` | 命中率 | 百分比 | L1 | ❎ | | |
| `cache.hits` | 命中数 | 计数或整数 | L1 | ❎ | | |
| `cache.misses` | 未命中数 | 计数或整数 | L1 | ❎ | | |
| `cache.keys` | 条目数 | 计数或整数 | L1 | ❎ | | |
| `cache.evictions` | 淘汰次数 | 计数或整数 | L1 | ❎ | | |
| `cache.expired` | 过期数 | 计数或整数 | L1 | ❎ | | |
| `cache.ops_per_s` | 操作速率 | 次/秒 | L1 | ❎ | | |
| `cache.mem_used_bytes` | 内存使用量 | 字节 | L1 | ❎ | | |
| `cache.mem_limit_bytes` | 内存上限 | 字节 | L1 | ❎ | | |
| `cache.clients` | 客户端连接数 | 计数或整数 | L1 | ❎ | | |
| `cache.engine` | 引擎名称 | 纯文本 | L2 | ❎ | | |
| `cache.version` | 引擎版本 | 纯文本 | L2 | ❎ | | |
| `cache.replication_ok` | 复制健康 | 布尔 | L2 | ❎ | | |
| `cache.persistence_ok` | 持久化健康 | 布尔 | L2 | ❎ | | |

<a id="group-35"></a>

## 35　消息与任务队列

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `queue.healthy` | 队列健康 | 布尔 | L0 | ❎ | | |
| `queue.depth` | 积压数 | 计数或整数 | L1 | ❎ | | |
| `queue.inflight` | 处理中数量 | 计数或整数 | L1 | ❎ | | |
| `queue.published_per_s` | 发布速率 | 次/秒 | L1 | ❎ | | |
| `queue.consumed_per_s` | 消费速率 | 次/秒 | L1 | ❎ | | |
| `queue.consumers` | 消费者数 | 计数或整数 | L1 | ❎ | | |
| `queue.oldest_age_s` | 最早积压时长 | 秒 | L1 | ❎ | | |
| `queue.dead_letters` | 死信数量 | 计数或整数 | L2 | ❎ | | |
| `queue.retries` | 重试数 | 计数或整数 | L2 | ❎ | | |
| `queue.queues` | 逐队列摘要 | 集合（待定） | L2 | ❎ | | |

<a id="group-36"></a>

## 36　备份与恢复

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `backup.healthy` | 最近备份成功 | 布尔 | L1 | ❎ | | |
| `backup.last_success_at` | 上次成功时间 | Unix 秒 | L2 | ❎ | | |
| `backup.last_attempt_at` | 最近尝试时间 | Unix 秒 | L2 | ❎ | | |
| `backup.next_at` | 下次计划时间 | Unix 秒 | L2 | ❎ | | |
| `backup.age_s` | 距上次成功时长 | 秒 | L2 | ❎ | | |
| `backup.duration_s` | 备份用时 | 秒 | L2 | ❎ | | |
| `backup.size_bytes` | 最近备份大小 | 字节 | L2 | ❎ | | |
| `backup.retained` | 保留份数 | 计数或整数 | L2 | ❎ | | |
| `backup.verified` | 校验成功 | 布尔 | L2 | ❎ | | |
| `backup.restore_test_at` | 最近恢复演练时间 | Unix 秒 | L2 | ❎ | | |
| `backup.restore_test_ok` | 恢复演练成功 | 布尔 | L2 | ❎ | | |
| `backup.encrypted` | 备份已加密 | 布尔 | L2 | ❎ | | |
| `backup.destination_id` | 备份目标别名 | 标识 | L2 | ❎ | | |
| `backup.jobs` | 逐备份任务摘要 | 集合（待定） | L2 | ❎ | | |

<a id="group-37"></a>

## 37　安全状态

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `security.firewall_enabled` | 主机防火墙已启用 | 布尔 | L2 | ❎ | | |
| `security.secure_boot` | 安全启动已启用 | 布尔 | L2 | ❎ | | |
| `security.disk_encrypted` | 磁盘加密已启用 | 布尔 | L2 | ❎ | | |
| `security.mac_mode` | 强制访问控制状态 | 枚举 | L2 | ❎ | | |
| `security.audit_enabled` | 审计启用 | 布尔 | L2 | ❎ | | |
| `security.updates_pending` | 待安装安全更新数 | 计数或整数 | L2 | ❎ | | |
| `security.last_patch_at` | 最近补丁时间 | Unix 秒 | L2 | ❎ | | |
| `security.failed_logins` | 窗口失败登录次数 | 计数或整数 | L2 | ❎ | | |
| `security.blocked_requests` | 窗口阻止请求数 | 计数或整数 | L2 | ❎ | | |
| `security.certs_expiring` | 即将过期的证书数 | 计数或整数 | L2 | ❎ | | |
| `security.endpoint_protection` | 端点保护运行正常 | 布尔 | L2 | ❎ | | |
| `security.alerts` | 当前安全告警数 | 计数或整数 | L2 | ❎ | | |
| `security.critical_alerts` | 严重告警数 | 计数或整数 | L2 | ❎ | | |
| `security.integrity_ok` | 文件完整性检查通过 | 布尔 | L2 | ❎ | | |
| `security.last_scan_at` | 最近本机安全检查时间 | Unix 秒 | L2 | ❎ | | |

<a id="group-38"></a>

## 38　资源账单与到期提醒

| ID | 数据含义 | 单位或形式 | 级别 | 准备实现 | Suzu（Agent）最低版本 | Kagami（Board）最低版本 |
|---|---|---|---|---|---|---|
| `billing.currency` | 计价货币 | 枚举 | L2 | ❎ | | |
| `billing.cost_month` | 当月费用 | 数值 | L2 | ❎ | | |
| `billing.cost_estimate` | 预计周期费用 | 数值 | L2 | ❎ | | |
| `billing.balance` | 可用余额 | 数值 | L2 | ❎ | | |
| `billing.renew_at` | 续费时间 | Unix 秒 | L2 | ❎ | | |
| `billing.expires_at` | 实例到期时间 | Unix 秒 | L2 | ❎ | | |
| `billing.auto_renew` | 自动续费 | 布尔 | L2 | ❎ | | |
| `billing.account_alias` | 账单账户别名 | 标识 | L2 | ❎ | | |
