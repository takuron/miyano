# miyano 通信协议 v1

**状态：v1 已由 Suzu 与 Kagami 实现，当前两端按此 v1 报文交互。** 部分可选采集字段、Board 分析能力和通知能力仍属计划，见[字段总表](reference/field-registry.md)与 [Kagami 文档](../kagami/docs/README.md)。miyano 使用本协议让 Rust 探针（Agent）向部署在 Cloudflare Workers 的面板服务（Board）主动上报最新设备快照，Board 在处理后返回签名确认。协议允许设备只声明状态，所有指标和附带消息均可隐藏。

文档按用途分为 [`spec/`](spec/)（传输、Report 封装与字段规则）、[`reference/`](reference/)（字段总表与权限模板）和 [`schemas/`](schemas/)（Report 与字段值 JSON Schema）。

传输层负责送达、认证与确认。Report 封装层校验设备状态和通用键值结构。业务层决定哪些字段可用、如何解释和展示。“必须”和“禁止”是互操作要求，“建议”和“推荐”是实现选择。联调向量固定了示例的原始字节，其他合法 JSON 无须采用相同排版。

| 要实现的功能 | 查阅位置 |
|---|---|
| 拼接入口、配置设备身份、建立 WSS、发送 POST、处理心跳 | [传输与交互规范](spec/transport.md) 第 1～4 节 |
| 编解码二进制包、签名、接收 ACK、限流、去重 | [传输与交互规范](spec/transport.md) 第 5～6 节 |
| 汇报调度、重连、降级、错误恢复 | [传输与交互规范](spec/transport.md) 第 7～8 节 |
| 距上次汇报的流量、断线恢复和重复区间 | [字段解释与展示](spec/fields.md) 第 6.1～6.3 节 |
| 设备状态、汇报时间、开放键值结构 | [Report 封装](spec/report.md) |
| 来源判定、字段值校验、单位、隐私和展示 | [字段解释与展示](spec/fields.md) · [值格式库](schemas/field-values.schema.json) |
| 按分组查询字段含义、公开级别、实现计划和两端最低版本 | [字段总表](reference/field-registry.md) · [JSON 总表](reference/field-registry.json) |
| 选择可选字段的基础权限范围 | [权限模板](reference/permission-templates.md) · [参考 JSON](reference/permission-templates.json) |
| 校验解析后的 Report 对象 | [JSON Schema Draft 2020-12](schemas/report-v1.schema.json) 及[封装规范](spec/report.md)第 4 节的额外检查 |
| 联调和验收 | [传输规范](spec/transport.md)第 9 节的握手和四个完整包、[封装验收](spec/report.md)和[业务用例](spec/fields.md) |

**扩展规则**　传输层和封装层不依赖键名清单、字段数量或实现计划。Board 只解释本端支持且来源为 Agent 的条目。未知键和 Board 专属键一律跳过，不影响其他数据。Suzu 也忽略 ACK 中不认识的附加成员。所有扩展字节均在签名范围内。

[Suzu 探针参数](../suzu/docs/guide/probe.md)记录已实现的采集口径与后续计划。新增一个可选指标时，只需定义业务口径和授权方式，更新采集与展示实现，无需改动二进制包、Report Schema 或版本号。

## 一次上报如何完成

协议描述一个 Agent 向一个 Board 汇报的过程。向多个 Board 汇报是 [Suzu 的本地配置](../suzu/docs/guide/config.md)，Agent 为每个目标独立执行本协议。线上不增加目标列表、Board 标识或其他目标的进度。每个 Board 只按本端的设备 UUID 判断重复和限流。

部署时，双方配置同一 HTTPS 父入口。每台设备预先登记固定的 `device_uuid` 和独立的 32 字节预共享密钥（PSK）。设备注册、密钥分发、浏览器读取面板数据、历史保留和远程命令均在 v1 范围之外。

下图采用默认参数，假设首次写入成功但 ACK 丢失，连接仍然可用。为便于阅读，省略独立运行的 Ping/Pong。

```mermaid
sequenceDiagram
    participant A as Agent
    participant B as Board
    A->>B: GET ws，携带三个认证头
    B-->>A: 101 Switching Protocols
    A->>B: Report，汇报时间 s，签发时间 t
    B->>B: 验签、校验负载、限流、提交快照
    B--xA: ACK，回显 s，stored（丢失）
    Note over A: 等待 30 秒，仍无匹配 ACK
    A->>B: Report，原始 JSON 不变，更新签发时间和 MAC
    B->>B: 再次验证并计入配额，已有相同汇报
    B-->>A: ACK，回显 s，ignored
    A->>A: 验签并匹配设备与汇报，结束重试
```

Agent 可配置为仅用 HTTPS POST。启用 WSS 时，首次可重试建连失败即改用 POST，连续两次 WSS 业务确认超时也可在下一次允许发送时改用 POST。请求体和响应体分别与 WSS 的 Report 和 ACK 使用相同的二进制格式。Board 可直接处理从未握手的合法 POST。切换通道时沿用原汇报、尝试次数和限流窗口。

**时间与区间。** Agent 生成报告时读取最新内存快照。所有汇报间隔、顺序、去重、ACK 匹配和网络计数区间都以 `reported_at` 为准。本地采样时间只作为可选指标随快照发送。收发字节、错误和丢弃共用 `net.window_start`，断线后可跨周期汇总。详见[业务规则第 6 节](spec/fields.md)。

## 实现时要区分的字段和事件

| 字段或事件 | 谁产生 | 另一端如何处理 |
|---|---|---|
| 包头 Version | 发送方 | 值为 `0x01`，决定传输布局。Report 的 JSON `version` 独立检查 |
| `device_uuid` | 注册时分配 | 选取 PSK，按设备统一限流和保存。重连后保持不变 |
| `reported_at` | Agent | 设备 UUID 与汇报时间共同标识快照。Board 在 ACK 中回显，包括迟到的汇报 |
| `agent.sampled_at` | Agent 本地采样任务 | 可选的 `data` 条目。Board 自行选择是否用于展示采样时间或数据时效，不参与协议裁决 |
| `signed_at` | 每次发包的一方 | 按接收方时钟检查有效期。重发时重新取值，ACK 使用 Board 自己的时钟 |
| Report 的 `status` | Agent | `0` 离线、`4` 降级、`8` 正常。三种状态都能配空数组 |
| ACK 的 `status` | Board | `stored` 表示已提交，`ignored` 表示已有相同或更新的汇报。验签并匹配后均停止重试 |
| 101、Pong、HTTP 200 | 对端传输层 | 分别表示升级、心跳响应、HTTP 请求成功。只有匹配且有效的 ACK 才能确认上报 |

## 建议的联调顺序

1. 固定测试时钟，使用传输规范第 9 节的测试密钥，先核对 Upgrade 签名，再核对示例 Report 的 117 个字节。设备上线前更换测试凭证。
2. 清空测试设备的快照和限流记录，以 POST 提交示例 Report，预期得到 102 字节的 `stored` ACK。重置测试状态后，通过 WSS 重复同一测试。
3. 保留已提交的快照，模拟回执丢失，在 30 秒后提交重签包。核对 103 字节的 `ignored` ACK，并确认原快照及在线时间未变。
4. 换用混合指标、隐藏指标、过密汇报和非法载荷，分别检查显示、拒绝和冷却。修改 JSON 做负面测试时重新签名，以便检验负载校验分支。
