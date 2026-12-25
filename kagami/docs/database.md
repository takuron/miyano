# MiyaNoKagami · D1 数据库字段规范 v1

**设计稿，尚未迁移。** 本文定义 [Board 接收与分析核心](ingestion.md) 的四张表。第 9 节给出建表 SQL 和查询示例。账号、探针入口和独立 HTTP 请求任务不在本规范内。

依据 [Report v1](https://github.com/takuron/miyano/blob/main/protocol/report.md)、[传输规范第 6 节](https://github.com/takuron/miyano/blob/main/protocol/transport.md)、[字段规则](https://github.com/takuron/miyano/blob/main/protocol/fields.md) 和[字段总表修订 8](https://github.com/takuron/miyano/blob/main/protocol/field-registry.json)。线上格式不变。数据库的类型转换、摘要和历史短键仅在 Board 内使用。

## 1. 核心模型

`device_uuid` 是唯一设备标识。登记、上报、展示、查询和凭证关联均使用同一个规范小写 UUID。数据库采用 TEXT，线上二进制包仍使用 UUID16。UUID 可以公开，知道 UUID 不授予任何读写权限。各 Board 独立分配，注销后禁止将旧 UUID 分给另一台设备。

| 表 | 主键 | 行数与职责 |
|---|---|---|
| `probe_latest` | `device_uuid` | 每台设备一行，保存登记身份、接收状态、最新快照、摘要和实时流量累计 |
| `probe_history` | `(device_uuid, slot)` | 每台最多 8,640 行。每五分钟保留首份报告的选定指标和该时刻有统计的方向对应的累计字节数 |
| `probe_credentials` | `device_uuid` | 每台已配置设备一行，独立保存加密的 PSK 和轮换信息 |
| `board_settings` | `key` | 每个全局配置项一行，无设备外键 |

历史和凭证用同名外键引用最新表。登记时在同一事务创建最新行和凭证行。缺凭证或禁用的设备拒绝认证。禁用保留数据，注销删除最新行并级联清除历史和凭证。全局设置独立保留。

`probe_latest` 与 `probe_history` 使用相同的 **16 个业务分类列和 1 个扩展列**。分类决定数据放在哪里，字段注册表决定每项数据的含义和公开等级。新增同类指标只需在对应 JSON 对象中增加键，列结构保持稳定。

最新分类、摘要和历史短键各自选择保留范围。某项指标能够出现在设备详情中，不代表它会出现在首页或历史曲线中。首页移除一张卡片，也不会删除原始指标或中断已选曲线。

## 2. 共用分类表

保留字段注册表的 38 个细组和 612 个预定义 ID。下表按原分组归入数据库列，数量包含预留项，不代表每台设备必须上报这些字段。

| 列名 | 对应的注册表分组 | ID 数 |
|---|---|---:|
| `sys` | 状态与公告、操作系统与内核、主机身份与时间、系统清单与事件 | 54 |
| `platform` | 云平台与地理、资源账单与到期提醒 | 27 |
| `agent` | 探针自身 | 25 |
| `cpu` | 处理器、调度与负载 | 40 |
| `mem` | 物理内存、交换空间 | 39 |
| `disk` | 存储空间与IO、硬盘健康与阵列 | 52 |
| `net` | 主机网络计数、网络身份与配置、连接与协议栈、流量配额与计费 | 67 |
| `latency` | 授权目标的连通性 | 27 |
| `gpu` | 图形与计算加速器 | 26 |
| `power` | 传感器与机箱、整机供电与能耗、不间断电源 | 37 |
| `runtime` | 资源压力、进程与资源限制 | 19 |
| `service` | 托管服务、定时任务 | 27 |
| `virt` | 容器与运行时、资源控制组、虚拟机宿主、集群与编排 | 59 |
| `web` | 受监控网站与反向代理、授权站点证书、解析服务 | 38 |
| `data_services` | 数据库、缓存服务、消息与任务队列 | 46 |
| `ops` | 备份与恢复、安全状态 | 29 |
| `extra` | 后续新增且已明确允许的分组 | 0 |
| **合计** | **38 个细组** | **612** |

**物理类型。** 表中每个列名都对应两张表各一个可空的 `TEXT` 列，默认 SQL `NULL`，非空时必须是 JSON 对象。最新表使用完整 ID，历史表使用第 5.2 节的列内短键。整列无数据时统一写 SQL `NULL`。按注册表分组映射，例如 `swap.used_pct` 归入 `mem`，不能仅按点号前缀拆分。

三个延迟字段统一归入 `latency`，优先于它们原有的分组归属。表内数量已包含这一调整。每个字段在完整快照中只归属一个分类。`extra` 仅接纳已明确定义且没有合适分类的新字段，不能用于保存任意未登记的上报数据。

| 延迟 ID | 观测方 | 含义 |
|---|---|---|
| `edge.rtt_ms` | Board | 连接对端到 Cloudflare 接入节点的平滑往返延迟。HTTPS 按请求观测，WSS 按握手观测 |
| `agent.heartbeat_rtt_ms` | Agent | 当前 WSS 连接上最近一次有效心跳的往返延迟 |
| `response_ms` | Agent | 上一次能够明确匹配的上报至确认的往返耗时，包含 Board 处理时间 |

三项都以毫秒计。未知时留空，真实的零值有效。三种延迟不能相互代填，握手观测不能当作每次上报都产生的新测量。

## 3. 设备与最新快照表 `probe_latest`

**一行代表一台已登记设备。** 设备身份在登记后保持稳定。收到新的有效快照后，当前数据整体替换。注册后还没有数据、设备主动报告离线、设备长期未上报是三个独立状态。

### 3.1 身份与状态

各表中“必填”表示 `NOT NULL`，“可空”默认 SQL `NULL`。整数时间均为 UTC，精度随字段注明。业务层验证 UUID 格式、输入来源、数值精度和跨字段条件，数据库约束见第 9 节。

| 字段 | D1 类型与默认 | 含义与写入条件 |
|---|---|---|
| `device_uuid` | TEXT 主键，必填 | 规范小写 UUID，按 8-4-4-4-12 分组，登记后不可变 |
| `enabled` | INTEGER 必填，默认 1 | 1 允许认证，0 停止接收。独立于整机声明状态 |
| `status` | INTEGER 可空 | Agent 声明，0 离线、4 降级、8 正常。未上报时为 NULL，过期或连接中断不改写 |
| `reported_at` | INTEGER 可空 | 最近已保存 Report 的正整数 Unix 秒。参与去重、最小间隔、流量终点和历史分段 |
| `received_ms` | INTEGER 可空 | Board 收齐最近已保存 Report 的 Unix 毫秒。提交、重传、握手及心跳时间不得代填 |
| `edge_at_ms` | INTEGER 可空 | 当前 `latency` 中 `edge.rtt_ms` 的观测时间，Unix 毫秒 |
| `edge_source` | TEXT 可空 | `post` 表示 HTTPS 请求，`upgrade` 表示 WSS 握手，与观测时间及读数同步存在或缺省 |

可选指标 `agent.sampled_at` 仅在最新表的 `agent` 分类中按完整键保存，表示本机采样完成的 Unix 秒。允许缺失或重复，不参与排序、历史分段、限流或 ACK 匹配。两张表都使用 `reported_at` 表示汇报时间。

首次上报前，`status`、`reported_at`、`received_ms` 同时为空。首次存储后三者同时有值。即使握手已产生接入观测，设备仍可能从未汇报。包头 `signed_at` 仅供逐包认证，重签不能改变已存报告的时间。

### 3.2 分类数据与摘要

| 字段 | D1 类型与默认 | 内容 |
|---|---|---|
| 第 2 节逐列列出的 17 个分类 | TEXT 可空 | 已校验且本端支持的本次观测。分类对象中点号属于键名，如 `{"cpu.used_pct":23.5}` |
| `summary` | TEXT 必填，默认 `{}` | 可重建的 JSON 摘要对象，见第 4 节 |

原始 Report 的 `v` 始终为字符串。验签和业务校验完成后才做下列转换。不要把存储对象重新序列化用于原包验签。

| 业务格式 | 分类 JSON 值 | 约束 |
|---|---|---|
| `count` | 整数 | 精确到 2⁵³−1，时间和区间起点另查边界 |
| `measure`、`percent` | 数字 | 按十进制原文先判范围及最多八位小数，百分比为 0～100 |
| `load` | 三个数的数组 | 按 1、5、15 分钟排序 |
| `bool01` | 布尔值 | 字符串 "0"、"1" 分别转为 false、true |
| `plainText`、`privateIP` | 字符串 | 先校验单行文本或私网地址，保留原文，禁止把文本 "0" 转为数字 |

每次 `stored` 完整替换 Agent 数据并重建或清空摘要。空数组和仅含未知键的报告也清空旧指标、消息与采样时间。未知键和 Agent 伪造的 Board 字段在值转换前跳过，不进 `extra`。Board 独立维护接入 RTT，更新混合来源的 `latency` 列时保留最新可信观测。握手只修改观测及相关缓存，不生成历史点。

### 3.3 接收与并发控制

| 字段 | D1 类型与默认 | 含义 |
|---|---|---|
| `t1` | INTEGER 可空 | 最近一次获准进入汇报判定的 D1 原子裁决时刻，UTC Unix 毫秒 |
| `t2` | INTEGER 可空 | 倒数第二次获准的裁决时刻，单位同上 |
| `t3` | INTEGER 可空 | 倒数第三次获准的裁决时刻，单位同上 |
| `revision` | INTEGER 必填，默认 0 | 行版本，每次修改递增，防止跨实例相互覆盖 |
| `write_token` | TEXT 可空 | 条件更新成功的本次内部随机标记。与新版本共同约束同批历史写入，不发送给 Agent |
| `traffic_state` | TEXT 必填，默认 `{}` | 六项计数的去重进度和连续性信息，见第 3.4 节 |
| `tx_total_bytes` | TEXT 必填，默认 `'0'` | 自登记以来确认计入的上行总字节数 |
| `rx_total_bytes` | TEXT 必填，默认 `'0'` | 自登记以来确认计入的下行总字节数 |

WSS 与 POST 跨实例共用三个名额。D1 执行原子条件更新时取一次数据库当前时间 `t`，单位为毫秒。窗口为 `(t−60000, t]`。三个时间按实际获准顺序保存，允许同毫秒重复，空位只在末尾。`received_ms` 记录收齐时间，不参与配额计算。

1. 认证或格式校验失败不进入数据库配额判定。若数据库时钟回退至 `t < t1`，返回 `busy`，保持原记录。
2. 若 `t3` 非空且 `t - t3 < 60000`，返回 `rate`，不改变任何时间字段。恰好相差 60,000 毫秒时允许通过。
3. 获准时在同一条更新中按旧值赋值 `(t1, t2, t3) = (t, t1, t2)`。再按下表处理本次汇报时间 s。配额与业务结果一起提交，版本冲突或事务回滚不消耗名额。

| 裁决 | 配额 | 快照及历史 |
|---|---|---|
| s 不晚于已存时间 | 计入，回 ignored | 不刷新快照、接收时间和历史 |
| 新报告间隔 1～59 秒 | 计入，拒绝 interval | 保持原值 |
| 首份或间隔至少 60 秒 | 计入，提交后回 stored | 替换当前值，按第 5 节尝试写历史 |

### 3.4 Board 本地累计上传和下载字节数

**用途。** `net.tx_bytes` 和 `net.rx_bytes` 表示各自的区间字节数。区间可能重叠，五分钟历史点又只保留段内首份报告。直接求和可能重复计数，也可能漏掉段内其他报告。Kagami 因此在本地维护累计值，按第 5.3 节用两个端点相减得到区间流量。两个累计字段仅供 Board 存储和查询，Suzu 无需采集或发送。

**每次保存新报告时先去重累计，再判断是否写历史。** 累计只覆盖本 Board 能确认的区间。设备重启、凭证轮换、摘要重建和历史槽位复用都不清零。

- 上行取 `net.tx_bytes`，下行取 `net.rx_bytes`。Agent 仍按字节上报，原始区间写入 `net` 分类。速率 B/s 不能积分代替区间计数。
- `traffic_state` 按完整字段 ID 独立保存上述两项及 `net.tx_errors`、`net.rx_errors`、`net.tx_dropped`、`net.rx_dropped` 的进度。错误和丢弃按次数另记 `total` 十进制字符串，禁止混入字节数。最新表的两个累计列供下次计算直接读取。禁止从历史点反推当前累计。
- 两个总量均用规范非负十进制字符串存储。只允许 "0" 或无前导零的 ASCII 数字。用 TypeScript `BigInt` 计算 `next = BigInt(previous) + BigInt(deltaBytes)`，再用 `toString()` 绑定为 TEXT。禁止用 JS Number、SQL 浮点或 64 位整数计算累计与差分。
- `start`、`end` 是上次可信区间的起止 Unix 秒，`value` 是当次完整原始计数。流量方向另存 `segment`，取这一段连续可信区间中第一份计入报告的 `reported_at`。该值仅用于判断两端间是否连续。缺项时保留去重进度，当前分类仍按本次报告完整替换。

**两处写入使用同一次计算结果。** 下表中的 JSON 键均在对应表的 `net` 分类列内。最新表的完整键名含字面点号。历史表只使用短键，不设独立累计列。

| 方向 | Agent 区间字节 | 最新表快速累加列 | 最新表 JSON 键 | 历史表 JSON 键 |
|---|---|---|---|---|
| 上传 | `net.tx_bytes` | `tx_total_bytes` | `net.tx_total_bytes` | `u` |
| 下载 | `net.rx_bytes` | `rx_total_bytes` | `net.rx_total_bytes` | `d` |

**缺项处理采用方案 A。** 两个方向独立处理。Board 按本次有效数据决定是否生成累计字段，无需推断缺项原因。仅在该报告入选历史时执行最后一列的操作。

| 本次该方向的统计结果 | 最新表内部累计列 | 最新表 net | 历史表 net |
|---|---|---|---|
| 有可信正增量 | 加上新增字节 | 写更新后的累计 | 写累计和连续段标记 |
| 有可信零增量 | 保持不变 | 写当前累计，含 "0" | 写当前累计和连续段标记 |
| 未提供或无法确定增量 | 保持不变 | 省略本方向累计键 | 同时省略本方向累计键和连续段标记 |

缺项时不得用内部列、上一份快照或后续报告补齐该端点。合法的原始区间值仍按本次快照保存。

以 B、E、V 分别表示本次 `net.window_start`、`reported_at` 和原始计数，B₀、E₀、V₀ 表示旧进度。先校验所有已知值，要求 0 < B < E，缺少起点的计数或孤立起点跳过。各方向分别执行下表。

| 情形 | 新增字节 | 进度及连续性 |
|---|---:|---|
| 首份可信区间 | V | 记录 (B,E,V)，令 segment = E |
| B = E₀ | V | 更新进度，沿用连续段 |
| B > E₀ | V | 保留已有总量，存在空档，令 segment = E |
| B = B₀，E > E₀，V ≥ V₀ | V − V₀ | 仅计延伸部分，保存完整新 V，沿用连续段 |
| 数值回退或其他重叠 | 未知 | 不累加，保留可信进度，令 segment 为空。下一次可计入时重新开始连续段 |
| 本次未提供该方向 | 未知 | 不累加，不动旧进度。若后续报告覆盖遗漏区间，可继续原段 |
| 已有累计但去重进度丢失 | 未知 | 不累加，记下本次 E 为 `resume_at`，清空连续段。后续只在 B ≥ 此固定边界时恢复，计入 V 并开始新段 |

从未收到过某方向时，对应状态键缺省。已有进度即使累计为零也须保留。恢复时若无法证明从未统计，按进度丢失处理。总量本身损坏或丢失时暂停相关差分，恢复一致备份或清除受影响的旧历史后重新建立基线，禁止静默重置。

例如，此前已累计上传 1,000 字节，本次新区间另上传 600 字节。最新表的 `tx_total_bytes` 更新为 `"1600"`，原始区间值 `net.tx_bytes` 仍为 600。下载方向本次缺省，内部累计不变。同一次提交产生下面三个 JSON 对象，最后一个只在该报告入选历史时写入。

**最新表 net**

```json
{"net.window_start":1700000000,"net.tx_bytes":600,"net.tx_total_bytes":"1600"}
```

**最新表 traffic_state**

```json
{"net.tx_bytes":{"start":1700000000,"end":1700000300,"value":600,"segment":1700000000}}
```

**历史表 net**

```json
{"u":"1600","us":1700000000}
```

更新时再次比对设备 UUID、启用状态、最新行版本和验签用的凭证版本。在同一 D1 批次中提交配额、快照、流量进度、累计列和符合条件的历史点。条件写入落空时，历史语句也必须受本次写入标记与新版本约束。冲突重读重算，提交结果未知返回 busy。确认提交后才签发 stored ACK。ignored、拒绝和重复投递均不再次累计。

## 4. 首页摘要 `summary`

**页面需要什么，就缓存什么。** 首页摘要没有固定的业务字段清单。顶层是 JSON 对象，使用完整键名。每个值可以是数字、字符串、布尔值、数组、对象或 JSON `null`。使用历史曲线的短键会让首页依赖历史字典，因此首页始终保留完整名称。

以下是服务端内部摘要示例。

```json
{
  "cpu.used_pct": 23.5,
  "mem.used_pct": 52.3,
  "disk.used_pct": 38.7,
  "load.avg": [0.36, 0.41, 0.28],
  "net.rx_bytes_per_s": 16384,
  "agent.heartbeat_rtt_ms": 14,
  "message": "计划维护",
  "ui.maintenance": true,
  "ui.swap": {"state": "unavailable"},
  "ui.next_window": null
}
```

- **原始指标**沿用注册表中的完整 ID 和单位。摘要可以只选择部分指标，例如只展示内存使用率，隐藏具体容量。
- **展示数据**可以使用独立的完整键名，例如 `ui.swap`。这类键仅描述页面需要的内容，不要求 Agent 上报，也不自动纳入历史。
- **缺键与空值**有不同含义。缺键表示当前摘要没有该项。JSON `null` 表示页面明确缓存一个空值。数字 0、布尔 false、空数组都应按原值保留。
- **有效性**取决于当前快照和摘要字段配置。二者变化时重建或清空摘要，清空摘要不影响完整分类数据。

## 5. 历史记录表 `probe_history`

**一行保留一台设备在一个五分钟段内首份成功保存的报告。** 同一报告的各项指标共用一行，只有状态也占用该段。历史不复制 `summary`、完整设备档案、主机名、内网地址、公告、凭证或接收配额。

| 字段 | D1 类型与默认 | 含义与约束 |
|---|---|---|
| `device_uuid` | TEXT 必填 | 复合主键第一列，外键引用 `probe_latest.device_uuid`，删除时级联 |
| `slot` | INTEGER 必填 | 复合主键第二列，设备内的循环槽位 0～8,639 |
| `reported_at` | INTEGER 必填 | 首份报告的实际汇报时间，正整数 Unix 秒。用于时间范围过滤、排序和防止旧周期覆盖 |
| `status` | INTEGER 必填 | 该报告的设备声明，0 离线、4 降级、8 正常 |
| 第 2 节的 17 个分类 | TEXT 可空 | 第 5.2 节允许的历史短键对象。无有效值的分类写 NULL，复用时整列替换 |

### 5.1 时间范围与保留规则

| 项目 | V1 约定 |
|---|---|
| 时间分段 | 每段 5 分钟，以 UTC 整点的第 0、5、10 分钟等为边界 |
| 每段取值 | 按 `reported_at` 取该段首份 stored 报告。后续报告仍可更新最新快照 |
| 每台设备每天 | 最多 288 个历史点 |
| 每台设备历史窗口 | 当前段及之前 8,639 段，约 30 天 |
| 槽位复用 | 新周期进入同一槽位后，整行覆盖先前周期的历史点 |
| 数据中断 | 未收到有效报告的时间段留空，图表呈现断点，禁止填充假零值 |

令 `bucket = floor(reported_at / 300)`，每段为左闭右开区间。`slot = bucket % 8640`，与设备 UUID 共同定位历史行。不同设备相同槽位互不影响。

写入时冲突更新条件为新 bucket 严格大于旧 bucket。同段保持首份，跨轮换时替换整行。窗口末段 C 取 Board 当前 UTC 分段与该设备最新已存汇报分段的较大值。这样即使设备时钟在允许范围内快 5 秒并提前跨段，仍可保存该段首份报告。读取仅返回 [C−8639, C] 的段，按 `reported_at` 排序。上报过旧时只更新符合协议的当前快照，跳过过期历史。清除设备时启用外键并按设备清除全部槽位。

例如，某台设备在 10:01、10:03 和 10:05 上报。10:03 的最新快照显示第二份数据，10:00 至 10:05 时间段的历史点仍为 10:01。10:05 的数据属于下一段。此策略不能保证保留段内峰值或每次状态变化。

槽位限制控制每台设备最多占用的历史行数。长期离线的设备可能仍有过期记录留在原槽位，超出时间窗口的内容不可作为当前历史展示。注销设备时，其历史记录也属于该设备的清除范围。

### 5.2 默认历史指标

历史表内部使用固定短键以减少重复名称，完整语义由“分类列 + 短键”共同确定。默认选择以下 13 项曲线指标，另有两个按统计结果自动保存的累计字段。未选中的可选曲线或没有有效测量结果的项直接省略。

| 分类列 | 短键 | 完整字段 ID | 记录内容 |
|---|---|---|---|
| `cpu` | `c` | `cpu.used_pct` | 保留数值 |
| `cpu` | `w` | `cpu.steal_pct` | 保留数值 |
| `cpu` | `l` | `load.avg` | 只取 1 分钟分量 |
| `mem` | `m` | `mem.used_pct` | 按容量规则计算 |
| `mem` | `s` | `swap.used_pct` | 按容量规则计算 |
| `disk` | `d` | `disk.used_pct` | 按容量规则计算 |
| `disk` | `i` | `disk.read_bytes_per_s` | 保留数值 |
| `disk` | `o` | `disk.write_bytes_per_s` | 保留数值 |
| `net` | `r` | `net.rx_bytes_per_s` | 保留数值 |
| `net` | `t` | `net.tx_bytes_per_s` | 保留数值 |
| `latency` | `a` | `response_ms` | 上一份无歧义的业务往返 |
| `latency` | `h` | `agent.heartbeat_rtt_ms` | 最近一次有效心跳 |
| `latency` | `e` | `edge.rtt_ms` | 仅记录本段新观测，见下文 |

**累计字段固定映射。** 下面两项与速率短键 `t`、`r` 分开保存。累计字节数以十进制字符串原样复制，不能用 B/s 代替。

| 分类列 | 短键 | 完整字段 ID | 记录内容 |
|---|---|---|---|
| `net` | `u` | `net.tx_total_bytes` | 截至本次汇报的累计上传字节数 |
| `net` | `d` | `net.rx_total_bytes` | 截至本次汇报的累计下载字节数 |

`net` 中的 `us`、`ds` 是 Board 内部的连续段标记，分别与 `u`、`d` 成对出现，值取第 3.4 节对应方向的 segment。它们不登记为业务字段，不对外返回。若累计、速率等网络键均缺省，整列写 SQL NULL。历史点写入后不追改同段首份的值。

`latency.e` 仅在观测和入选报告处于同一 UTC 分段、观测已发生且可确认归属时写入。跨段复用的旧握手 RTT 只保留在最新表。

容量、CPU 占用率以百分比表示，网络和磁盘速率以 B/s 表示，三种延迟以 ms 表示。`load.avg` 只保留 1 分钟分量。新增同类曲线可使用该列的新短键，已经分配的短键和单位保持稳定。

### 5.3 任意两个历史点的流量差分

取同一设备两个仍在窗口内的历史点 A、B，满足 A.reported_at < B.reported_at。第 9.1 节的查询从两个 `net` 对象取数。每个方向独立判定，任一端缺少该方向或连续段不同，实际区间流量为未知。两端都有值但连续性不足时，内部差值仅表示两次提交间新确认的字节数，不得分摊到缺失时段。

```ts
// 先确认两个端点属于同一连续段，避免将缺项转为零。
const txBytes = a.u != null && b.u != null && a.us != null && a.us === b.us
    ? BigInt(b.u) - BigInt(a.u) : null;
const rxBytes = a.d != null && b.d != null && a.ds != null && a.ds === b.ds
    ? BigInt(b.d) - BigInt(a.d) : null;
```

差值覆盖 (A.reported_at, B.reported_at]。负差值表示数据不一致，应停止该方向计算并检查。大整数按十进制字符串输出。

| 汇报时间 | 上行原始区间 | 下行原始区间 | 本次增加 B（上 / 下） | 累计 B（上 / 下） | 历史 |
|---|---|---|---|---|---|
| 10:00 | 09:55 起 100 B | 09:55 起 200 B | 100 / 200 | 100 / 200 | A |
| 10:01 | 09:55 起 350 B | 09:55 起 300 B | 250 / 100 | 350 / 300 | 同段不写 |
| 10:05 | 10:01 起 50 B | 10:01 起 0 B | 50 / 0 | 400 / 300 | B |

假设 10:00 的 ACK 丢失，10:01 的延伸区间仅计入差额。A 到 B 上传 300 字节，下载 100 字节。即使 A 后重传获得 ignored，结果也不变。后续统计绝不能把每行累计值相加。

## 6. 缺失值与数据一致性

### 6.1 容量语义

内存、磁盘、Swap 独立判定。明确提供的总量优先。没有提供总量时，已用与可用均存在才允许相加得到分母。有效具体值能算出使用率时优先于上报百分比。

| 同一份报告 | 最新分类 | 首页与历史 |
|---|---|---|
| 已用 0，总量大于 0 | 保留已用 0 和总量 | 使用率为 0%，历史可以记录 0 |
| 总量为 0，或仅提供的已用和可用均为 0 | 保留明确的零容量 | 首页可显示“不可用”，历史不写百分比，不回退到备用百分比 |
| 只有已用 0 | 保留已用 0 | 使用率未知，不补为 0% |
| 仅有百分比 0 | 保留百分比 0 | 正常显示与记录 0% |
| 整个资源未共享 | 该资源的键均缺失 | 未提供，不显示历史旧值作为当前值 |

### 6.2 存储与展示边界

当前阶段只定义接收、存储和内部统计。设备认证通过后，最新表按来源与值校验规则保存所有受支持的有效字段。摘要和历史的字段选择只决定各自保存的内容，不影响最新快照。跨设备筛选读取最新分类，历史查询只使用已留存的记录。

本阶段不设计逐设备公开权限，也不增加相关表、列或全局设置。字段总表中的隐私等级保留供后续展示阶段使用。数据库记录和内部摘要不能直接作为公开响应，服务端输出过滤留待展示阶段设计。

## 7. 设备凭证表 `probe_credentials`

每台设备每个 Board 使用独立的 32 字节随机 PSK。服务端需要用原密钥校验 Report 和签发 ACK。D1 只持久化经认证加密的凭证，主密钥按版本保存在 [Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) 中。以下为拟定的内部封装，不改变传输协议的 HMAC 算法和签名上下文。

| 字段 | D1 类型与默认 | 含义与约束 |
|---|---|---|
| `device_uuid` | TEXT 主键，必填 | 外键引用 `probe_latest.device_uuid`，删除时级联 |
| `psk_encrypted` | BLOB 必填 | 32 字节密文后接 16 字节认证标签，共 48 字节 |
| `nonce` | BLOB 必填 | 12 字节随机 IV，每次加密重新生成，同一主密钥下不得复用 |
| `key_version` | INTEGER 必填 | 加密本行的 Board 主密钥版本，正整数 |
| `revision` | INTEGER 必填，默认 1 | 该设备的凭证修订号，替换 PSK 或重新加密时递增 |
| `created_at` | INTEGER 必填 | 登记时刻，UTC Unix 秒，轮换时保留 |
| `updated_at` | INTEGER 必填 | 最近更新时刻，UTC Unix 秒，不早于创建时间 |

1. **登记。** 先把标准 Base64 配置解码为 32 字节，再使用 [Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/) 的 AES-256-GCM 封装。[GCM 参数](https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams)采用 96 位随机 IV 和 128 位标签。附加认证数据为 UTF-8 编码的 `kagami/psk/v1|设备UUID|主密钥版本|凭证修订号`，竖线为字面分隔符，UUID 使用规范小写文本，两个版本号均为无前导零的十进制。密文和 nonce 使用原始字节绑定。
2. **认证。** WSS 握手、WSS 每条 Report 和 POST 均按 UUID 查询启用状态及当前凭证。只在服务端内存解密并执行 HMAC。未知、禁用或缺少凭证拒绝认证。主密钥不可用或解密失败视为服务端故障，拒绝处理并返回 busy，不回显内部异常。快照提交再核对最新行和凭证行各自的 revision。
3. **轮换。** 替换设备 PSK 需要同步更新对应 Agent。轮换 Board 主密钥时先保留旧版本解密能力，分批重新封装相同 PSK，逐行条件更新并核验，Agent 无需调整。启停设备递增最新行的 revision。凭证轮换不修改历史或累计值。
4. **隔离。** 主密钥独立备份，恢复时核对所有密钥版本。严禁将主密钥或明文 PSK 放入普通配置、日志、KV、摘要、历史和浏览器响应。常规监控查询不得联查凭证。

## 8. 全局配置表 `board_settings`

一行保存一个经服务端定义的 Board 级配置项。通过键独立读取和更新，无需改写设备快照。默认值由代码定义，空表可启动。

| 字段 | D1 类型与默认 | 含义与约束 |
|---|---|---|
| `key` | TEXT 主键，必填 | 小写点分名称，限服务端已登记的键。点号属于完整键名 |
| `value` | TEXT 必填 | 一个合法的 JSON 值，按具体键校验类型、范围及嵌套字段 |
| `revision` | INTEGER 必填，默认 1 | 本键的配置版本，按旧版本条件更新，成功后递增 |
| `updated_at` | INTEGER 必填 | Board 写入时的 UTC Unix 秒。并发控制使用版本号 |

### 8.1 建议首批配置

| 键 | JSON 类型及缺省值 | 作用与边界 |
|---|---|---|
| `probe.offline_timeout_s` | 正整数，900 | 距最近存储的 `received_ms` 超过该秒数时标记数据过期。未汇报单独判断，不改写 status |
| `probe.summary_fields` | 字符串数组，`[]` | 摘要候选完整 ID，空数组不缓存业务指标。只接受支持且不重复的键 |
| `probe.history_fields` | 字符串数组，缺省为第 5.2 节的 13 个完整 ID | 只允许 13 项曲线字典的子集。空数组停存 13 项可选曲线，仍保存状态、汇报时间和本次有效的累计短键。仅对后续新点生效 |

仅接受已知键及匹配的值。缺行使用缺省值，显式空数组可覆盖默认列表。上述配置均不接受 JSON null。首次创建发生冲突时重读，更新时比较 revision。恢复默认可将值写回缺省值并递增版本。配置损坏时停止使用异常值。摘要字段选择变化时清空或重建相关摘要。协议时间窗、最小汇报间隔、历史槽位布局、密钥和完整探针入口不放入此表。

## 9. 建表参考 SQL

四表采用 STRICT 类型约束及 WITHOUT ROWID。服务端校验 UUID 格式、分类、累计短键的十进制格式、跨字段关系和配置语义。下列 SQL 面向空库。尚无已发布的业务表迁移。若本地已按旧草案建表，先备份，再用原设备 UUID 关联并从汇报时间重算槽位。旧草案若已按位保存累计值，迁移时先确认单位及能否整除 8，再用整数除法一次性转换为字节。历史只迁移有可信连续段的方向到 `net`，保留同列其他指标。旧历史若缺少逐份去重进度，不能从速率或稀疏样本重建累计值。应隔离旧历史，从新基线启用差分。

```sql
CREATE TABLE probe_latest (
    device_uuid TEXT PRIMARY KEY CHECK (
        length(device_uuid) = 36 AND substr(device_uuid, 9, 1) = '-'
        AND substr(device_uuid, 14, 1) = '-' AND substr(device_uuid, 19, 1) = '-'
        AND substr(device_uuid, 24, 1) = '-' AND length(replace(device_uuid, '-', '')) = 32
        AND replace(device_uuid, '-', '') NOT GLOB '*[^0-9a-f]*'
    ),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    status INTEGER CHECK (status IN (0, 4, 8)),
    reported_at INTEGER CHECK (reported_at BETWEEN 1 AND 9007199254740991),
    received_ms INTEGER CHECK (received_ms >= 0),
    edge_at_ms INTEGER CHECK (edge_at_ms >= 0),
    edge_source TEXT CHECK (edge_source IN ('post', 'upgrade')),
    t1 INTEGER CHECK (t1 >= 0),
    t2 INTEGER CHECK (t2 >= 0),
    t3 INTEGER CHECK (t3 >= 0),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    write_token TEXT,
    tx_total_bytes TEXT NOT NULL DEFAULT '0' CHECK (
        tx_total_bytes = '0' OR (tx_total_bytes GLOB '[1-9]*' AND tx_total_bytes NOT GLOB '*[^0-9]*')
    ),
    rx_total_bytes TEXT NOT NULL DEFAULT '0' CHECK (
        rx_total_bytes = '0' OR (rx_total_bytes GLOB '[1-9]*' AND rx_total_bytes NOT GLOB '*[^0-9]*')
    ),
    traffic_state TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(traffic_state) AND json_type(traffic_state) = 'object'),
    summary TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary) AND json_type(summary) = 'object'),
    sys TEXT CHECK (sys IS NULL OR (json_valid(sys) AND json_type(sys) = 'object')),
    platform TEXT CHECK (platform IS NULL OR (json_valid(platform) AND json_type(platform) = 'object')),
    agent TEXT CHECK (agent IS NULL OR (json_valid(agent) AND json_type(agent) = 'object')),
    cpu TEXT CHECK (cpu IS NULL OR (json_valid(cpu) AND json_type(cpu) = 'object')),
    mem TEXT CHECK (mem IS NULL OR (json_valid(mem) AND json_type(mem) = 'object')),
    disk TEXT CHECK (disk IS NULL OR (json_valid(disk) AND json_type(disk) = 'object')),
    net TEXT CHECK (net IS NULL OR (json_valid(net) AND json_type(net) = 'object')),
    latency TEXT CHECK (latency IS NULL OR (json_valid(latency) AND json_type(latency) = 'object')),
    gpu TEXT CHECK (gpu IS NULL OR (json_valid(gpu) AND json_type(gpu) = 'object')),
    power TEXT CHECK (power IS NULL OR (json_valid(power) AND json_type(power) = 'object')),
    runtime TEXT CHECK (runtime IS NULL OR (json_valid(runtime) AND json_type(runtime) = 'object')),
    service TEXT CHECK (service IS NULL OR (json_valid(service) AND json_type(service) = 'object')),
    virt TEXT CHECK (virt IS NULL OR (json_valid(virt) AND json_type(virt) = 'object')),
    web TEXT CHECK (web IS NULL OR (json_valid(web) AND json_type(web) = 'object')),
    data_services TEXT CHECK (data_services IS NULL OR (json_valid(data_services) AND json_type(data_services) = 'object')),
    ops TEXT CHECK (ops IS NULL OR (json_valid(ops) AND json_type(ops) = 'object')),
    extra TEXT CHECK (extra IS NULL OR (json_valid(extra) AND json_type(extra) = 'object')),
    CHECK (json_type(net, '$."net.tx_total_bytes"') IS NULL OR
           (json_type(net, '$."net.tx_total_bytes"') = 'text'
            AND json_extract(net, '$."net.tx_total_bytes"') = tx_total_bytes)),
    CHECK (json_type(net, '$."net.rx_total_bytes"') IS NULL OR
           (json_type(net, '$."net.rx_total_bytes"') = 'text'
            AND json_extract(net, '$."net.rx_total_bytes"') = rx_total_bytes)),
    CHECK ((status IS NULL) = (reported_at IS NULL)),
    CHECK ((reported_at IS NULL) = (received_ms IS NULL)),
    CHECK ((edge_at_ms IS NULL) = (edge_source IS NULL)),
    CHECK ((edge_at_ms IS NULL) = (json_type(latency, '$."edge.rtt_ms"') IS NULL)),
    CHECK (t2 IS NULL OR (t1 IS NOT NULL AND t1 >= t2)),
    CHECK (t3 IS NULL OR (t2 IS NOT NULL AND t2 >= t3))
) STRICT, WITHOUT ROWID;

CREATE TABLE probe_history (
    device_uuid TEXT NOT NULL REFERENCES probe_latest(device_uuid) ON DELETE CASCADE,
    slot INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 8639),
    reported_at INTEGER NOT NULL CHECK (reported_at BETWEEN 1 AND 9007199254740991),
    status INTEGER NOT NULL CHECK (status IN (0, 4, 8)),
    sys TEXT CHECK (sys IS NULL OR (json_valid(sys) AND json_type(sys) = 'object')),
    platform TEXT CHECK (platform IS NULL OR (json_valid(platform) AND json_type(platform) = 'object')),
    agent TEXT CHECK (agent IS NULL OR (json_valid(agent) AND json_type(agent) = 'object')),
    cpu TEXT CHECK (cpu IS NULL OR (json_valid(cpu) AND json_type(cpu) = 'object')),
    mem TEXT CHECK (mem IS NULL OR (json_valid(mem) AND json_type(mem) = 'object')),
    disk TEXT CHECK (disk IS NULL OR (json_valid(disk) AND json_type(disk) = 'object')),
    net TEXT CHECK (net IS NULL OR (json_valid(net) AND json_type(net) = 'object')),
    latency TEXT CHECK (latency IS NULL OR (json_valid(latency) AND json_type(latency) = 'object')),
    gpu TEXT CHECK (gpu IS NULL OR (json_valid(gpu) AND json_type(gpu) = 'object')),
    power TEXT CHECK (power IS NULL OR (json_valid(power) AND json_type(power) = 'object')),
    runtime TEXT CHECK (runtime IS NULL OR (json_valid(runtime) AND json_type(runtime) = 'object')),
    service TEXT CHECK (service IS NULL OR (json_valid(service) AND json_type(service) = 'object')),
    virt TEXT CHECK (virt IS NULL OR (json_valid(virt) AND json_type(virt) = 'object')),
    web TEXT CHECK (web IS NULL OR (json_valid(web) AND json_type(web) = 'object')),
    data_services TEXT CHECK (data_services IS NULL OR (json_valid(data_services) AND json_type(data_services) = 'object')),
    ops TEXT CHECK (ops IS NULL OR (json_valid(ops) AND json_type(ops) = 'object')),
    extra TEXT CHECK (extra IS NULL OR (json_valid(extra) AND json_type(extra) = 'object')),
    CHECK ((json_type(net, '$.u') IS NULL AND json_type(net, '$.us') IS NULL)
        OR (json_type(net, '$.u') IS 'text' AND json_type(net, '$.us') IS 'integer'
            AND json_extract(net, '$.us') BETWEEN 1 AND reported_at)),
    CHECK ((json_type(net, '$.d') IS NULL AND json_type(net, '$.ds') IS NULL)
        OR (json_type(net, '$.d') IS 'text' AND json_type(net, '$.ds') IS 'integer'
            AND json_extract(net, '$.ds') BETWEEN 1 AND reported_at)),
    PRIMARY KEY (device_uuid, slot),
    CHECK (slot = (reported_at / 300) % 8640)
) STRICT, WITHOUT ROWID;

CREATE TABLE probe_credentials (
    device_uuid TEXT PRIMARY KEY REFERENCES probe_latest(device_uuid) ON DELETE CASCADE,
    psk_encrypted BLOB NOT NULL CHECK (length(psk_encrypted) = 48),
    nonce BLOB NOT NULL CHECK (length(nonce) = 12),
    key_version INTEGER NOT NULL CHECK (key_version > 0),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (key_version, nonce)
) STRICT, WITHOUT ROWID;

CREATE TABLE board_settings (
    key TEXT PRIMARY KEY CHECK (length(key) > 0),
    value TEXT NOT NULL CHECK (json_valid(value) AND json_type(value) <> 'null'),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT, WITHOUT ROWID;
```

### 9.1 主键与读取边界

最新行与凭证按 UUID 主键查询，历史表复合主键的第一列支持按设备定位。下例读取两个历史点，绑定参数依次为 UUID、较早和较晚的汇报秒。调用方先验证时间顺序和保留窗口。查询同时匹配槽位和实际时间，防止把已轮换的槽位当作原点。必须取得两条匹配记录才计算差值，不能把缺行视为零。

```sql
SELECT reported_at,
       json_extract(net, '$.u') AS u, json_extract(net, '$.d') AS d,
       json_extract(net, '$.us') AS us, json_extract(net, '$.ds') AS ds
FROM probe_history
WHERE device_uuid = ?1
  AND slot IN ((?2 / 300) % 8640, (?3 / 300) % 8640)
  AND reported_at IN (?2, ?3)
ORDER BY reported_at;
```

### 9.2 验收边界

| 场景 | 预期 |
|---|---|
| 同一 UUID 在同一毫秒内连续裁决四次，初始配额为空 | 前三次可获准，三个时间相同。第四次 rate 且不改记录 |
| 三个名额均在 0 ms 占用，随后在 59,999 和 60,000 ms 裁决 | 前者 rate，后者可获准。超额请求不延长窗口 |
| 上传缺项，下载实测零增量 | 最新表上传累计列保持原值，两个 net 对象均省略上传累计，历史无 us。下载累计和 ds 照常写入 |
| 登记后从未上报 | 状态、汇报时间和接收时间均为空，摘要为 `{}` |
| 只提交状态 0 和空指标 | 保存离线声明及汇报时间，保留内部累计列，当前和新历史点均无累计键及连续段标记 |
| 两份报告汇报时间相差 60 秒，采样时间相同或均缺失 | 均可参与正常裁决。同段内只留首份，跨段各保留一份 |
| 同一报告重签后经另一通道送达 | 在配额内回 ignored，回显原汇报时间，历史和接收时间不变 |
| 相隔 8,640 段的两份报告 | 复用同一槽位，覆盖旧分类，未提供的分类恢复为 SQL NULL |
| 注销后登记另一台设备 | 使用新 UUID，旧历史和凭证已级联清除，全局配置不受影响 |
| 累计超过 2⁵³ 或 2⁶³ | 十进制文本往返无损，按 BigInt 做差 |
| 上行有空档，下行连续且增量为零 | 上行标为不完整，下行可报告 0 字节 |
| 认证后、提交前凭证轮换 | 旧凭证版本无法提交，重新认证 |
| 两个管理员按同一配置版本更新 | 最多一个更新成功，另一方重读 |
