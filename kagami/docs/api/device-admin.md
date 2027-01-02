# MiyaNoKagami 单机管理 API v1

**实现状态：已实现。** [管理接口](../../src/lib/server/api/device-admin.ts)与[数据查询 API](query.md)共用 [HTTP API](http.md) 的鉴权和错误契约；管理页面尚未实现。首版只管理本 Board 上的一台机器，不下发 Agent 配置，不提供批量操作或资产管理。全局配置见[面板设置 API](settings.md)。

## 1. 操作入口

下表路径均相对于 `/api/v1/admin/devices`，`{uuid}` 为规范小写、按 8-4-4-4-12 分组的十六进制设备 UUID。写操作统一使用 POST，沿用现有 JSON 请求、来源检查和内部客户端约定。

| 操作 | 方法与相对路径 | 成功结果 |
|---|---|---|
| 管理列表 | `GET` 集合根路径 | 200，仅风格 0 |
| 接入诊断 | `GET /{uuid}/diagnostics` | 200，接收时间与异常提示 |
| 登记机器 | `POST` 集合根路径，无尾斜杠 | 200，初始配置 |
| 读取单机管理参数 | `GET /{uuid}` | 200，仅配置及版本，不含监控数据 |
| 修改配置 | `POST /{uuid}/update` | 200，保存后的配置 |
| 更换设备密钥 | `POST /{uuid}/rotate-psk` | 200，含新凭证标识的配置 |
| 永久删除 | `POST /{uuid}/delete` | 200，删除回执 |

管理页面尚未实现。客户端可先调用 `GET /api/v1/admin/devices?page=1&page_size=50`，确认 `data.scope="admin"` 后展示机器。列表仍只含 UUID、名称、简介及展示状态，点开一台再读取配置。不得从离线状态推断是否停收。

**管理员如何选择操作**

| 目的 | 提交的变更 | 对已有数据的影响 |
|---|---|---|
| 暂时停止接收 | `enabled=false` | 保留历史和凭证，访客仍可能读到旧数据 |
| 立即撤下公开展示 | `visibility=0` | 访客无法再查询，接收照常 |
| 停收并隐藏 | 一次提交以上两项 | 保留数据，之后可恢复 |
| 彻底移除 | 单独调用删除接口 | 级联删除设备、快照、历史和凭证，无法通过 API 撤销 |

### 请求边界

- 仅 HTTPS。所有接口均须有效的管理员 Access JWT，逐次核验会话，先鉴权再判断设备是否存在。仅有 Refresh 或设备 PSK 不授予管理权限。无匿名降级，不隐式续期。
- 沿用[凭证模式](http.md#22-传递凭证)。Cookie 模式 POST 必须携带同源 Origin，Bearer 不得混用认证 Cookie。任意模式若有 Origin 均须同源。
- 精确路径，除后台列表外无查询参数。GET 无请求体。POST 为 UTF-8 `application/json` 扁平对象，最多 4096 字节，允许下文指定的字符串数组。拒绝未知键、重复键、嵌套对象、类型转换和越界整数。所有响应含错误均为 JSON，设置 `Cache-Control: private, no-store`。
- [SSR 客户端](http.md#11-ssr-访问边界)提供 `registerDevice()`、`deviceConfig(uuid)`、`updateDevice(uuid)`、`rotateDevicePsk(uuid)`、`deleteDevice(uuid)`，复用同一分派。写调用仅消费一次原始管理页面 POST，不从页面参数重建身份或请求体。加载和预取不得触发写操作。

## 2. 登记与读取管理参数

### 2.1 登记机器

`POST /api/v1/admin/devices`

登记时必须提交以下五项。表单可预选启用接收和私有展示，提交时需显式传值，缺项返回 400 `INVALID_REQUEST`。

| 字段 | 登记要求 |
|---|---|
| `device_uuid` | 设备 UUID，在本 Board 内唯一 |
| `psk_base64` | 本机在此 Board 的独立密钥，示例使用占位符 |
| `name` | 展示名称，去除首尾空白后为 1～128 个 UTF-8 字节，私有机器登记时也须填写 |
| `enabled` | 布尔值，`true` 允许接收，`false` 从登记起停收 |
| `visibility` | 0 私有，1 非列表公开，2 列表公开。与接收开关独立 |

可同时提交第 3 节其余可写字段，校验规则相同。省略时，简介、分组、地区、位置和服务商为 `null`，标签及黑白名单为空数组，排序为 0，巡查周期为 300 秒，离线阈值为 3 个周期，权限模板为 0（继承全局）。登记不接受版本参数。

```json
{
  "device_uuid": "00112233-4455-4677-8899-aabbccddeeff",
  "psk_base64": "<本机在此 Board 独享的随机 32 字节密钥的标准 Base64>",
  "name": "东京一号",
  "enabled": true,
  "visibility": 0,
  "group_name": "亚太"
}
```

- 新机器由管理客户端生成 UUID，已有 Agent 直接使用其顶层 `device_uuid`。每个 Board 单独生成 PSK，标准 Base64 带填充、无空白，解码后恰好 32 字节。客户端在提交前妥善保存并配置到对应的 `[[boards]]`。
- Board 按[凭证存储规范](../backend/database.md)加密 PSK，按提交的初始配置原子创建主行、空快照和凭证。任一步失败全部回滚。重复登记返回 409，绝不覆盖原凭证。接收开关和公开范围从首次提交起生效，无需再调用更新接口。
- PSK 仅在登记和轮换请求中接收。响应、日志、错误、页面水合数据和缓存不得含明文 PSK、主密钥或完整探针入口。禁止回读密钥，遗失后走轮换。

### 2.2 读取单机管理参数

`GET /api/v1/admin/devices/{uuid}`

仅需路径中的 UUID 和管理员 Access JWT，无查询参数和请求体。私有、停收和从未上报的机器均可读取。接口只读取设备配置及生成凭证标识所需的元数据，不读取快照、摘要或历史。返回单机保存的模板和名单，保留 `permissions=0` 的继承含义。

| 管理员要查看的内容 | 携带 Access JWT 的请求 |
|---|---|
| 编辑表单、接收开关、巡查参数、公开策略、配置版本 | `GET /api/v1/admin/devices/{uuid}` |
| 机器状态、汇报时间、当前监控指标 | `GET /api/v1/devices/{uuid}` |
| 历史记录、趋势、状态点图 | [数据查询 API](query.md) 的 `/history`、`/trends`、`/status-dots` |

管理员可直接在管理页面查看私有机器的监控数据，保持 `visibility=0` 即可。页面调用查询 API 时应确认返回的 `data.scope` 为 `admin`。配置响应不含任何监控字段，`updated_at` 仅表示主表配置更新时间。

下例为读取第 2.1 节刚登记的设备。登记、修改和轮换成功也返回同一结构。

```json
{
  "ok": true,
  "data": {
    "device_uuid": "00112233-4455-4677-8899-aabbccddeeff",
    "revision": 1,
    "credential_tag": "a2830f9bc926107b52d59d5719b37e28a2830f9bc926107b52d59d5719b37e28",
    "updated_at": 1798128000,
    "enabled": true,
    "expected_report_interval_s": 300,
    "offline_after_periods": 3,
    "name": "东京一号",
    "description": null,
    "group_name": "亚太",
    "region": null,
    "location": null,
    "provider": null,
    "tags": [],
    "sort_order": 0,
    "visibility": 0,
    "permissions": 0,
    "whitelist": [],
    "blacklist": []
  }
}
```

### 2.3 并发与重试

后续三个 POST 均须带上读取到的 `revision` 和 `credential_tag`。两者都是写入前提，不能作为认证凭证。

- `revision` 是主表正安全整数版本。一次配置保存只递增一次，同时更新 `updated_at`（UTC Unix 整数秒）。即使提交相同值也递增。探针上报不影响配置编辑。
- `credential_tag` 是不透明的凭证标识。取当前凭证随机 nonce 的 SHA-256 小写十六进制摘要，不返回原始 nonce、密文或 PSK 摘要。轮换、重新封装或同 UUID 重新登记后标识变化，防止旧表单命中新登记时重置为 1 的版本。
- 服务端核对标识后，在 D1 条件写入中同时匹配 UUID、主表版本和已核对的凭证版本与 nonce。不得先读版本再无条件写。冲突时重读并由管理员决定是否重新提交。成功响应取本次提交的结果。
- 超时或提交结果未知时先 GET 核对，不自动重放写请求。若无法确定生效的 PSK，使用最新版本显式轮换至新密钥。

## 3. 局部修改

`POST /api/v1/admin/devices/{uuid}/update` 除两个写入前提外，至少提交下表一项。省略保留原值，数组整体替换，`[]` 清空。仅可空文本接受 `null`。先合并并校验最终状态，再一次提交，任何一项无效则整次失败。

| 可写字段 | 约束与含义 |
|---|---|
| `enabled` | 布尔值，仅控制接收 |
| `name` | 最多 128 字节。登记必填，后续仅私有机器可清空，不自动取主机名 |
| `description` | 可空，最多 1024 字节 |
| `group_name`、`region`、`location`、`provider` | 各可空，最多 128 字节 |
| `tags` | 最多 16 个互异字符串，每个最多 64 字节，保留顺序 |
| `sort_order` | 有符号 32 位整数，升序，同值按 UUID 排序 |
| `expected_report_interval_s` | 整数秒 P，至少 60，建议匹配 Agent 的汇报周期 |
| `offline_after_periods` | 整数周期 X，至少 3，P × X 不超过 9007199254740 秒 |
| `visibility` | 0 私有，1 非列表公开（知道 UUID 可查），2 列表公开 |
| `permissions` | 0 继承全局，1 无可选字段，2 默认 L0，3 全部（含 L2 和趋势），4 精简，5 标准，6 综合监控，见[模板查询](settings.md#2-展示编辑) |
| `whitelist`、`blacklist` | 各为不重复的完整字段 ID 数组，区分大小写，拒绝未知或未实现项，同层黑名单优先 |

文本和标签去首尾空白后按 UTF-8 计长，拒绝空串、空字符和未配对的代理码位，按纯文本展示。UUID、时间、快照、累计值、声明状态和预留的 `asset_metadata` 均不可编辑。巡查按[查询规则](query.md#展示状态与巡查)从最近一次成功接收起算，满 2P 降级、满 XP 离线，不改变 Agent 的采样或发送周期。启停、修改 P 或 X 时重设补点起点，保留已写历史。

例如一次调整巡查周期并公开 CPU 当前值。保存成功返回第 2 节的完整配置，示例中 `revision` 变为 2，凭证标识不变。

```json
{
  "revision": 1,
  "credential_tag": "a2830f9bc926107b52d59d5719b37e28a2830f9bc926107b52d59d5719b37e28",
  "expected_report_interval_s": 60,
  "visibility": 2,
  "permissions": 1,
  "whitelist": ["cpu.used_pct"]
}
```

### 公开策略生效范围

登记和修改通过校验后直接生效。展示资料、当前状态等基本信息随可见性开放。名单只控制可选字段，按[单机覆盖规则](../backend/display.md)计算。当前值和 `.trend` 分开授权，开放趋势会同时开放已留存的历史点。管理界面应提示模板 3 可能公开主机名、私网地址等 L2 数据及后续新增字段。

## 4. 轮换与删除

### 更换 PSK

`POST /api/v1/admin/devices/{uuid}/rotate-psk` 只接受两项写入前提和必填的新 `psk_base64`，格式同登记。

```json
{
  "revision": 2,
  "credential_tag": "a2830f9bc926107b52d59d5719b37e28a2830f9bc926107b52d59d5719b37e28",
  "psk_base64": "<新随机密钥的标准 Base64>"
}
```

成功返回完整配置，新 `credential_tag` 替代旧值。仅递增凭证版本，保留主表版本、启停状态、快照、历史和流量累计。无双密钥过渡期。建议先暂停该目标上报，提交后同步对应 Agent 配置并重启。停收或轮换导致 Suzu 收到 HTTP 401 时，该目标会停止，单独恢复 Board 接收不能保证 Agent 自动恢复。

### 永久删除

`POST /api/v1/admin/devices/{uuid}/delete` 仅接受两项写入前提和必填的 `confirm_uuid`。管理页显示名称、UUID 和清除范围，要求管理员输入目标 UUID，与路径逐字一致后提交。无需预先停收。

```json
{
  "revision": 2,
  "credential_tag": "a2830f9bc926107b52d59d5719b37e28a2830f9bc926107b52d59d5719b37e28",
  "confirm_uuid": "00112233-4455-4677-8899-aabbccddeeff"
}
```

删除示例接续第 3 节保存结果。若已轮换，须换用轮换响应中的新标识。成功回执如下。

```json
{"ok":true,"data":{"device_uuid":"00112233-4455-4677-8899-aabbccddeeff","deleted":true}}
```

按外键级联清除 D1 中该设备的关联数据，保留全局设置和其他机器。重复删除返回 404。后续查询先核验设备存在性和权限，不能因命中旧曲线缓存返回数据。删除不承诺同步物理清除所有边缘缓存副本。

停收、轮换和删除均以 D1 提交为界。已有 WSS 连接及 POST 在提交报告时仍须满足启用和凭证条件。不得用旧授权提交新数据。此前已提交的报告可能仍有 ACK 在途。管理调用不产生探针 ACK，不改变 v1 报文。

## 5. 错误和验收

沿用[错误契约](http.md#3-错误契约)，错误不回显输入。以下列出管理端主要分支。

| HTTP | code | 处理 |
|---|---|---|
| 400 | `INVALID_JSON`、`INVALID_REQUEST` | 检查格式、字段、跨字段条件、确认 UUID 和版本参数 |
| 401 / 403 | 沿用认证及来源错误 | 恢复登录或修正来源，不执行设备操作 |
| 404 | `NOT_FOUND` | 设备不存在，刷新列表 |
| 409 | `DEVICE_EXISTS` | UUID 已登记，禁止覆盖 |
| 409 | `DEVICE_CONFLICT` | 配置或凭证已变，重读 |
| 413 / 415 | `PAYLOAD_TOO_LARGE`、`UNSUPPORTED_MEDIA_TYPE` | 检查请求体大小和媒体类型 |
| 503 | `AUTH_NOT_CONFIGURED`、`SERVICE_UNAVAILABLE` | 认证、D1 或所需主密钥不可用，先核对结果 |

```json
{"ok":false,"error":{"code":"DEVICE_CONFLICT","message":"Device conflict."}}
```

**[临时 D1 验收用例](../../tests/device-admin.test.mjs)**

1. HTTP 与 SSR 分别验证匿名、过期、已撤销、跨源和正常请求。鉴权失败不得泄露 UUID 是否存在或密钥内容。
2. 登记缺少必填项时拒绝写入，显式传入 `enabled=false`、`visibility=0` 时保留原值。重复登记及中途失败不产生孤立行。两个客户端持同一版本并发更新、轮换或删除，最多一个成功。删除后同 UUID 重登，旧删除请求不能命中新记录。
3. 验证省略、清空、零值、周期边界及超限请求。公开时单独清空名称失败，同时改为私有并清空成功。
4. 核对管理参数响应仅含第 2.2 节列出的字段。私有机器上报后，管理员可通过查询 API 读取监控值，匿名查询详情返回 404。收紧权限后复查匿名列表、详情、历史和已缓存曲线。
5. 使用临时 D1 和测试凭证，验证停收、轮换、删除与旧 WSS、POST 重传并发时的写入结果和级联范围。

## 6. 兼容性

[初始建表](../../migrations/0001_board.sql)包含巡查字段，Agent 报文保持兼容。登记、删除、启停、修改 P 或 X 成功后按 UUID 提醒调度器复查。仅修改展示资料不触发复查。提醒失败不回滚管理操作，由四小时 Cron 保底校验。内部工具登记的未命名私有设备仍可读取和编辑，公开前须补齐名称。同一 Suzu 的所有目标使用相同的设备 UUID，各 Board 分别登记并使用独立 PSK。注销后禁止把 UUID 转给另一台机器，现有数据库不保留注销记录，无法检查历史归属。

## 后台列表

`GET /api/v1/admin/devices?page=1&page_size=50&style=0` 和 `adminDevices(params)` 专供管理员，未登录返回 401。支持 page（从 1 开始）、page_size（1～500），默认分别为 1、50。仅支持 style 0（默认），不支持 all、筛选、未知参数或重复参数。结果沿用[风格零](query.md#3-机器列表)分页结构，scope 固定 admin。每项严格只有 device_uuid、name、description、status。管理参数在详情页单独获取。

## 接入诊断

`GET /api/v1/admin/devices/{uuid}/diagnostics` 和 `deviceDiagnostics(uuid)`。需管理员，无参数，未登记为 404。返回 device_uuid、enabled、observed_at、first_report_received、last_received_at、last_reported_at、expected_interval_s、reported_interval_s、declared_status、inspection_status、credential_updated_at 和 warnings。时间为 UTC 整秒，前者接收时间来自 Board，汇报时间来自 Agent。没有报告时观测值为 null，实际配置周期仅在 Agent 授权上报时可知。

- DISABLED 表示停收，不能由展示状态反推。
- AWAITING_FIRST_REPORT 表示等待首次有效报告。从登记和巡查起点中较晚的时间算起，达到期望周期乘离线期数改为 FIRST_REPORT_OVERDUE。诊断不生成事件。
- REPORT_OVERDUE 表示已有报告且巡查结果为降级或离线。INTERVAL_MISMATCH 表示目标周期与预期不同。
- 本接口没有未认证请求的归因数据。不能据缺报推断密钥或网络一定错误。
