# MiyaNoKagami 数据查询 API v1 草案

供评审，尚未实现。六个 GET 接口共用可选管理员 Access JWT。以下路径均以 `/api/v1` 开头，`{uuid}` 代表设备 UUID。

| 路径 | 用途 | 主要参数 |
|---|---|---|
| `/devices` | 全量或分页列出机器 | `all` 或 `page`、`page_size`，可选 `style` |
| `/devices/{uuid}` | 单机资料与当前值 | 可选字段 |
| `/devices/{uuid}/fields` | 发现该机器允许查询的字段 | 无 |
| `/devices/{uuid}/history` | 查询离指定时刻最近的真实历史记录 | `at`，可选字段 |
| `/devices/{uuid}/trends` | 按指定点数绘制趋势 | `range`、`points`、可选 `end` 和字段 |
| `/devices/{uuid}/status-dots` | 绘制设备声明状态点图 | `range`、`points`、可选 `end` |

首页按风格分页获取机器，无需逐台请求权限。进入详情页时先取 `/fields`，按可读字段生成菜单，再请求选中的曲线。下文各例中的权限及历史数据均为示例。

## 1. 身份与请求边界

沿用 [HTTP API v1](api.md) 的 HTTPS、同源校验、响应封装与[认证模式](api.md#22-传递凭证)。浏览器可用 Access Cookie，独立客户端可用 `Authorization: Bearer <access-jwt>`。不接受 URL 令牌、请求体或指定身份的参数。

| 请求情况 | 处理 |
|---|---|
| 无 Authorization 且无 Access Cookie | `public`。即使只有 Refresh Cookie 也按公开请求处理，无需加载管理员密钥 |
| 提供 Access JWT | 复用 `me` 的签名、用途、有效期、会话、认证配置版本和模式检查，全部通过才进入 `admin` |
| Access 为空、签名无效、过期、会话失效，或将 Refresh 当作 Access | 返回 401 及相应认证错误码，不回退到公开查询 |
| Bearer 混用认证 Cookie、认证 Cookie 重名、会话模式不匹配 | 400 `INVALID_REQUEST` |
| Origin 存在且不同源 | 403 `ORIGIN_FORBIDDEN` |
| 验证所需配置缺失或依赖不可用 | 503，保留现有认证错误码。公开策略读取失败也返回 503 |

每次请求独立判定身份，GET 不刷新令牌。成功时 `data.scope` 固定返回 `public` 或 `admin`。管理页面如收到 `public`，应处理登录状态，不能将结果当作完整数据。所有查询响应含错误均设置 `Cache-Control: private, no-store`，不进入共享缓存。

**公开页面如何保持公开视角。** 浏览器查询使用 `credentials: 'omit'` 且不设置 Authorization。按 [SSR 访问边界](api.md#11-ssr-访问边界)，Worker 为公开页面绑定不转发认证凭证的查询客户端，管理页面绑定沿用原请求凭证的客户端。两者保留真实来源并走相同分派，页面只传业务参数，不能指定角色、凭证或内部目标。直接请求 HTTP 数据接口时，携带有效管理员凭证即返回管理员结果。

## 2. 机器可见性和字段选择

不带 Access JWT 时，列表先按[展示策略](display.md)排除私有、未配置及非列表公开的机器，再统计和分页。其余五个接口允许按 UUID 访问非列表公开机器。私有、未配置和不存在的机器对访客一律返回 404 `NOT_FOUND`。有效管理员可访问所有已登记机器，包括尚未命名或已停收的机器，跳过公开模板、黑白名单及 L2 限制。两种身份均遵守字段选择、时间窗口、限流和留存规则。

只接受各接口约定的查询参数。UUID 为小写 8-4-4-4-12 格式。整数为十进制非负安全整数，时间为 UTC Unix 整数秒。重复参数、空值、未知参数、格式错误和超限均返回 400 `INVALID_REQUEST`。沿用[错误契约](api.md#3-错误契约)，不回显原始输入。

### 2.1 三种选法

详情、最近历史和趋势支持下表选择器。`category` 与 `fields` 互斥。

| 选择 | 示例 | 含义 |
|---|---|---|
| 全部 | 不传选择器或 `fields=all` | 当前接口支持且调用者有权读取的全部字段 |
| 一个大类 | `category=mem` | 该大类内所有可读字段，包括内存和 Swap |
| 指定一个或多个 | `fields=cpu.used_pct,mem.used_pct` | 按完整 ID 选择，可跨类，逐项判断权限 |

- 详情只返回最新值，不查历史，不接受 `.trend`。设备资料、声明状态和汇报时间独立于指标选择。
- 最近历史和趋势只接受有历史映射的 `.trend` ID，即使只读取一个历史点也检查趋势权限。`status.trend` 可用于最近历史和状态点图，数值趋势接口只接受其余 15 项。权限互不推导。
- 大类采用 [Board 分类](database.md#2-共用分类表)中的 `sys`、`platform`、`agent`、`cpu`、`mem`、`disk`、`net`、`latency`、`gpu`、`power`、`runtime`、`service`、`virt`、`web`、`data_services`、`ops`、`extra`。按目录映射，不能截取 ID 前缀。负载归 `cpu`，三种延迟归 `latency`，`status.trend` 归 `sys`。趋势沿用来源分类。合法分类暂无支持项时返回空结果。
- 明确指定 ID 时区分大小写。逗号分隔，禁止重复、空项、空白、通配符及混用 `all`。未知、未实现或不属于该接口的 ID 返回 400。合法但无权的 ID 进入拒绝列表，不使整批查询失败。

### 2.2 拒绝列表与空值

按字段取数的响应只用一个 `field_status` 数组列出本次被拒绝访问的字段 ID，无拒绝时返回 `[]`。详情放在 `device` 中，最近历史、趋势和状态点图放在 `data` 中。`style=0` 的列表和权限发现接口不请求指标，不附带该数组。

- 指定多个 ID 时按请求顺序列出被拒绝项，拒绝项不进入 `metrics` 或 `series`。状态点图视为点名 `status.trend`。全部或大类查询只展开可读字段，因此数组为空。管理员的数组始终为空。
- **前端必须逐字段校验。** 任何业务字段和单个采样点都可能是 null。先检查被拒绝列表，再检查键是否存在、类型及值是否有效。已授权但缺值时保留键并返回 null。不得把 0、false 或空数组当成缺值，不再返回空值或不可用字段清单。
- 资源不可用按[容量规则](https://github.com/takuron/miyano/blob/main/protocol/fields.md#5-容量和使用率的判定)处理。若获准读取 `swap.total_bytes` 且上报总量为 0，保留 0，使用率为 null。前端先判断分母，不能除以零。未获准读取总量时不能靠 null 推断总量是 0。

例如点名四项，其中主机名无权访问，Swap 总量为零，内存使用率未提供，返回的设备对象包含以下字段。

```json
{
  "metrics": {"swap.total_bytes": 0, "swap.used_pct": null, "mem.used_pct": null},
  "field_status": ["system.hostname"]
}
```

## 3. 机器列表

`GET /api/v1/devices`

| 参数 | 默认值 | 约束 |
|---|---|---|
| `all` | `false` | `true` 一次返回全部可见机器，供客户端本地分页，不与分页参数混用 |
| `page` | 1 | 从 1 开始，由客户端指定 |
| `page_size` | 50 | 每页机器数，暂定 1～500，超限返回 400 |
| `style` | 0 | 非负整数，选择首页数据组合。全量查询一律使用 0 |

`style=0` 每台机器严格只含 `device_uuid`、`name`、`description`、`status` 四项。`status` 是第 4 节定义的展示状态。无需读取指标分类、摘要或历史。此限制同样适用于管理员。列表不接受 `fields` 和 `category`，自由选择指标使用详情接口。

分页目前仅定义 0，其他编号等前端确定首页布局和字段组合后再登记。分页请求传未定义编号返回 400。全量查询传合法非负整数时忽略其值，始终返回风格 0。响应的 `data.style` 表示实际使用的编号。未来风格增加的指标仍须逐台过滤权限。

```http
GET /api/v1/devices?all=true
GET /api/v1/devices?page=1&page_size=1&style=0
```

第二个请求的示例响应如下。

```json
{
  "ok": true,
  "data": {
    "scope": "public",
    "style": 0,
    "pagination": {"all": false, "page": 1, "page_size": 1, "total": 3, "has_more": true},
    "items": [
      {
        "device_uuid": "00000000-0000-4000-8000-000000000001",
        "name": "东京一号",
        "description": null,
        "status": 8
      }
    ]
  }
}
```

先确定可见机器，再按 `sort_order`、UUID 升序排列。默认排序值为 0。`total` 只统计本次身份可见的机器，不因缺少指标减少。分页跳过 `(page - 1) × page_size` 台，越过末页返回 200、空数组及 `has_more=false`。全量时 `page` 和 `page_size` 均为 null，`has_more=false`，`total` 等于返回台数。全量模式禁止静默截断。排序或权限改变时客户端重新从第一页读取。

## 4. 机器详情

`GET /api/v1/devices/{uuid}`

```http
GET /api/v1/devices/00000000-0000-4000-8000-000000000001
GET /api/v1/devices/00000000-0000-4000-8000-000000000001?category=latency
GET /api/v1/devices/00000000-0000-4000-8000-000000000001?fields=mem.used_pct,system.hostname
Authorization: Bearer <access-jwt>
```

最后一个请求带有效管理员 JWT。内存读数为空，主机名不受公开策略限制。

```json
{
  "ok": true,
  "data": {
    "scope": "admin",
    "device": {
      "device_uuid": "00000000-0000-4000-8000-000000000001",
      "name": "东京一号",
      "group_name": "亚洲",
      "region": "JP",
      "tags": ["VPS"],
      "description": null,
      "location": "东京",
      "provider": null,
      "status": 8,
      "reported_at": 1798128060,
      "declared_status": 8,
      "inspection_status": 8,
      "metrics": {"mem.used_pct": null, "system.hostname": "example-node"},
      "field_status": []
    }
  }
}
```

详情包含风格 0 的四项及展示资料、状态来源、汇报时间和所选指标。未设置的展示文本为 null，标签缺省为 `[]`。

### 展示状态与巡查

下表定义后续自动巡查口径。目前已在[设备主表](display.md)建立周期列，未启动巡查任务。令 P 为 `expected_report_interval_s`（秒），X 为 `offline_after_periods`（周期数）。从 Board 最近一次成功保存的 `received_ms` 起计算已过毫秒，握手、心跳、重复或被拒的报告不重置计时。

| 距上次保存的时间 | 巡查状态 `inspection_status` |
|---|---|
| 从未保存 | null |
| 小于 2P 秒 | 8 |
| 达到 2P 秒且不足 XP 秒 | 4 |
| 达到 XP 秒 | 0 |

`declared_status` 保留设备声明。列表和详情的 `status` 取声明与巡查两者中较严重的一项（0 优先于 4，4 优先于 8），首次汇报前为 null。巡查不覆盖数据库声明、不生成历史点，也不改变状态点图。收到新的有效报告后重新计时，设备主动声明的降级或离线仍然生效。

默认 P=300、X=3，满 600 秒降级，满 900 秒离线。只将 P 调为 60 秒时，降级和离线自动变为 120 秒和 180 秒。全局 `probe.offline_timeout_s` 只描述快照新鲜度，不参与单机巡查。

### 当前指标

- `metrics` 以完整字段 ID 为键，使用[最新快照的业务类型](database.md#32-分类数据与摘要)。保留 0、false 和数组。累计字节数用十进制字符串。有权但缺失时保留 null，未授权则省略。已获授权的容量使用率若明确不可用则为 null。公告只作纯文本。只返回本次快照可提供或计算的值。
- 使用率按[容量规则](https://github.com/takuron/miyano/blob/main/protocol/fields.md#5-容量和使用率的判定)计算，返回使用率不附带隐藏的容量原值。详情可复用内部摘要，摘要缺项时从最新分类按需补算。当前 `summary_fields` 默认为空，不能以摘要缺键判定设备未提供数据。
- 返回 `edge.rtt_ms` 时同时在机器对象中附 `edge_source`（`post` 或 `upgrade`）及 `edge_at`（观测毫秒向下取整到秒）。该指标为空或被过滤时一并省略这两项。

## 5. 单机可查询字段

`GET /api/v1/devices/{uuid}/fields`，无查询参数。只回答调用者获准查询哪些字段。无需先查询详情或扫描历史。

```http
GET /api/v1/devices/00000000-0000-4000-8000-000000000001/fields
```

```json
{
  "ok": true,
  "data": {
    "scope": "public",
    "device_uuid": "00000000-0000-4000-8000-000000000001",
    "current": ["cpu.used_pct", "mem.used_pct"],
    "history": ["cpu.used_pct.trend", "mem.used_pct.trend", "status.trend"]
  }
}
```

- `current` 是详情可选的当前指标，`history` 是允许查询的历史 ID。两者独立，去重后按 ID 升序排列，空集合返回 `[]`。基本资料和当前声明状态随机器可见性返回，不参与指标列表。
- 前端可直接用 `history` 生成最近历史选择器。去掉 `status.trend` 后是可画趋势的 ID，包含 `status.trend` 才请求状态点图。
- 服务端用本地支持目录与有效公开策略求交集。管理员直接取接口支持的完整目录。只核对身份、设备存在性、可见性及适用的展示策略。设备登记在 `probe_devices`，无需联查 `probe_latest`。禁止读取指标列、`summary`、`reported_at`、`probe_history` 或按 `history_fields`、采样情况裁剪权限。禁止逐字段探测数据。
- 不返回可用性标志、样本数、空值清单、私有配置或黑白名单来源。未上报、从未留存或数据已过期均不影响结果。实际取数时仍重新鉴权。身份变化时丢弃旧列表，若 `field_status` 出现新的拒绝项，可重新获取权限。

## 6. 最近历史记录

`GET /api/v1/devices/{uuid}/history`

必填 `at` 为目标 Unix 秒，支持第 2 节的字段选择器。返回同一份历史记录的值和真实 `reported_at`。适合点击图表查看附近实际记录。

```http
GET /api/v1/devices/00000000-0000-4000-8000-000000000001/history?at=1798128030&fields=cpu.used_pct.trend,mem.used_pct.trend,net.rx_bytes_per_s.trend
```

```json
{
  "ok": true,
  "data": {
    "scope": "public",
    "device_uuid": "00000000-0000-4000-8000-000000000001",
    "at": 1798128030,
    "reported_at": 1798128000,
    "metrics": {"cpu.used_pct.trend": 23.5, "mem.used_pct.trend": null},
    "field_status": ["net.rx_bytes_per_s.trend"]
  }
}
```

1. 按[分钟槽位规则](database.md#51-时间范围与保留规则)排除过期行。只在至少包含一个本次获准查询值的记录中选取，不能利用隐藏指标探测汇报时间。无可读字段时直接返回空对象和 `reported_at=null`。
2. 在目标两侧比较 `abs(reported_at - at)`，完全命中优先，等距选较早记录。例中两份记录分别在 1798128000 和 1798128060，距离均为 30 秒。目标在留存区间外也只取仍有效的最近候选，客户端可据实显示时间差。
3. 所选记录缺少某字段时返回 null，不拼接别的时刻。无候选时 `reported_at=null`，获准的键全部为 null 。设备存在时返回 200。
4. 按[历史映射](database.md#52-默认历史指标)读取 13 项可选指标、2 项累计流量和设备声明状态。`load.avg.trend` 取 1 分钟分量，累计字节用十进制字符串。历史未保存资源不可用原因时不推测。

## 7. 趋势采样

`GET /api/v1/devices/{uuid}/trends`

趋势和状态点图共用以下参数。趋势另支持第 2 节的字段选择器，一次可查多条曲线。客户端按绘图区宽度或需要的时间粒度指定点数。

| 参数 | 必填 | 含义 |
|---|---|---|
| `range` | 是 | `24h`、`7d`、`30d`，分别为 86,400、604,800、2,592,000 秒。`1d` 与 `24h` 等价 |
| `points` | 是 | 每条序列的点数 N。正整数，最大为窗口分钟数，即 1,440、10,080、43,200 |
| `end` | 否 | 不含该秒的右边界，默认请求时的 Board 当前 Unix 秒。不得晚于当前秒或小于窗口秒数 |

例如 24 小时每 5 分钟一点用 `points=288`，7 天每小时一点用 `points=168`，30 天每天一点用 `points=30`。多张图需要对齐时使用相同的 `end`、`range` 和 `points`。以下仅取四点便于阅读。

```http
GET /api/v1/devices/00000000-0000-4000-8000-000000000001/trends?fields=cpu.used_pct.trend,mem.used_pct.trend,net.rx_bytes_per_s.trend&range=24h&points=4&end=1798128000
```

```json
{
  "ok": true,
  "data": {
    "scope": "public",
    "device_uuid": "00000000-0000-4000-8000-000000000001",
    "start": 1798041600,
    "end": 1798128000,
    "points": 4,
    "times": [1798052400, 1798074000, 1798095600, 1798117200],
    "series": {
      "cpu.used_pct.trend": [23.5, null, 0, 12.4],
      "mem.used_pct.trend": [null, null, null, null]
    },
    "field_status": ["net.rx_bytes_per_s.trend"]
  }
}
```

### 7.1 参考时间与取样

令 D 为窗口秒数，`start = end - D`。按以下规则划分 N 个左闭右开的区间，索引 i 从 0 开始。每个边界单独计算，避免非整除时累积偏差。

```text
boundary(i) = start + floor(i × D / N)       0 ≤ i ≤ N
times[i] = floor((boundary(i) + boundary(i + 1)) / 2)
```

- `times` 是图表参考时间，不保证该秒有报告。所有授权序列严格返回 N 个位置，`series[id][i]` 对应 `times[i]`。参考时间只由请求窗口决定，不依赖隐藏数据。所有字段被拒绝时返回 `series: {}` 和同样的参考时间网格。
- 在每个区间内，每个指标独立选离参考时间最近的有效观测，等距取较早值。不同指标可能来自不同报告。保留原业务类型，不平均累计计数。点击参考点调用最近历史接口时，实际时间和数值可能不同。
- 区间内没有该指标就写 null，不从相邻区间借值、不插值、不补零。按留存窗口过滤原始记录，超出留存范围的区间也保留位置。禁止返回内部连续段标记或未经授权的时间轴。

## 8. 状态点图

`GET /api/v1/devices/{uuid}/status-dots`

只接受 `range`、`points` 和可选 `end`，使用第 7 节的时间网格。固定检查 `status.trend` 权限，不因当前声明状态可见而开放历史。

```http
GET /api/v1/devices/00000000-0000-4000-8000-000000000001/status-dots?range=7d&points=4&end=1798128000
```

```json
{
  "ok": true,
  "data": {
    "scope": "public",
    "device_uuid": "00000000-0000-4000-8000-000000000001",
    "start": 1797523200,
    "end": 1798128000,
    "points": 4,
    "times": [1797598800, 1797750000, 1797901200, 1798052400],
    "series": {"status.trend": [8, 4, null, 0]},
    "field_status": []
  }
}
```

每点代表区间内最严重的设备声明，短暂故障也能在缩小图表时保留。参考时间是区间中点，不代表状态实际发生时间，也不表示整段持续此状态。

| 区间内有效声明 | 参考值 | 含义 |
|---|---|---|
| 出现过 0 | 0 | 设备声明离线 |
| 没有 0，出现过 4 | 4 | 设备声明降级 |
| 只有 8 | 8 | 设备声明正常 |
| 没有记录 | null | 未知，前端可显示灰点 |

无权时返回 200、`series: {}` 和 `field_status: ["status.trend"]`。有权但整个窗口无记录时返回 N 个 null，`field_status` 为空数组。缺报、接收超时和连接中断不能自动改写为设备声明 0。

## 9. 实现与验收

现有 [API 路由](../src/lib/server/api/router.ts) 只分派认证动作，拒绝查询串。只为新路由开放约定参数。复用 [me 的凭证与会话验证](../src/lib/server/api/auth.ts)，HTTP 与请求专属内部客户端走同一分派。字段 ID 和大类按本地固定目录映射，禁止把请求参数直接拼入 SQL。多条趋势共用一次窗口读取，避免逐点查询。

| 验收场景 | 预期 |
|---|---|
| 六个接口分别使用匿名、有效 Cookie、有效 Bearer、无效 Access | 两种管理员结果一致，匿名依权限过滤，无效凭证 401 |
| 公开、非列表公开、私有、未命名设备混排 | 先判可见性再分页，固定数据集拼接各页与全量一致，无越权总数 |
| `category=mem`、`category=latency`、显式跨类、当前值混入趋势 | 分别包含获准的 Swap、三种延迟、点名字段，最后一种请求 400 |
| 风格 0、全量指定其他风格、分页指定未知风格 | 前两者每行严格四项，后者 400 |
| 同一批查询同时包含拒绝、缺值和零值 | 仅被拒项进入数组，缺值保留 null，零值保留 0 |
| 同一权限下未上报、清空摘要、取消历史留存 | `/fields` 结果完全一致，检查 SQL 未读业务数据或历史表 |
| 权限发现后管理员收紧策略 | 下一次查询按新权限执行，旧权限列表不能作为授权凭证 |
| 历史等距、仅一侧有值、无候选、过期槽位 | 选较早、选唯一有效侧、返回空值、排除过期行 |
| 非整除点数、时间恰在分界、部分或全部缺失 | 刚好 N 点，边界归右侧，末端排除，缺失位置保持 null |
| 同一状态区间含 8、4、0，邻区间缺报 | 分别返回 0 和 null |
| 带管理员 Cookie 渲染公开页，再直接用该 Cookie 请求 API | 公开页只含公开结果，直接请求为管理员结果，两次响应不能共享缓存 |
