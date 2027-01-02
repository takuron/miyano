# MiyaNoKagami 数据查询 API v1

**实现状态：已实现。** 八个 GET 接口共用可选管理员 Access JWT，展示页面尚未实现。仅接受 `/api/v1/*`，无版本和其他版本的路径返回 404。`{uuid}` 代表设备 UUID。

| 路径 | 用途 | 主要参数 |
|---|---|---|
| `/api/v1/devices` | 全量或分页列出机器 | `all` 或 `page`、`page_size`，可选 `style` |
| `/api/v1/devices/{uuid}` | 单机资料与当前值 | 可选字段 |
| `/api/v1/devices/{uuid}/fields` | 发现该机器允许查询的字段 | 无 |
| `/api/v1/devices/{uuid}/history` | 查询离指定时刻最近的真实历史记录 | `at`，可选字段 |
| `/api/v1/devices/{uuid}/trends` | 按指定点数绘制趋势 | `range`、`points`、可选 `end` 和字段 |
| `/api/v1/devices/{uuid}/status-dots` | 绘制 Board 历史状态点图 | `range`、`points`、可选 `end` |
| `/api/v1/devices/{uuid}/stats` | 可用性与覆盖率 | range 或 start，可选 end |
| `/api/v1/devices/{uuid}/traffic` | 连续段流量 | range 或 start，可选 end |

首页按风格分页获取机器，无需逐台请求权限。进入详情页时先取 `/fields`，按可读字段生成菜单，再请求选中的曲线。下文各例中的权限及历史数据均为示例。

## 1. 身份与请求边界

沿用 [HTTP API v1](http.md) 的 HTTPS、同源校验、响应封装与[认证模式](http.md#22-传递凭证)。浏览器可用 Access Cookie，独立客户端可用 `Authorization: Bearer <access-jwt>`。不接受 URL 令牌、请求体或指定身份的参数。

| 请求情况 | 处理 |
|---|---|
| 无 Authorization 且无 Access Cookie | `public`。即使只有 Refresh Cookie 也按公开请求处理，无需加载管理员密钥 |
| 提供 Access JWT | 复用 `me` 的签名、用途、有效期、会话、认证配置版本和模式检查，全部通过才进入 `admin` |
| Access 为空、签名无效、过期、会话失效，或将 Refresh 当作 Access | 返回 401 及相应认证错误码，不回退到公开查询 |
| Bearer 混用认证 Cookie、认证 Cookie 重名、会话模式不匹配 | 400 `INVALID_REQUEST` |
| Origin 存在且不同源 | 403 `ORIGIN_FORBIDDEN` |
| 验证所需配置缺失或依赖不可用 | 503，保留现有认证错误码。公开策略读取失败也返回 503 |

每次请求独立判定身份，GET 不刷新令牌。成功时 `data.scope` 固定返回 `public` 或 `admin`。管理页面如收到 `public`，应处理登录状态，不能将结果当作完整数据。所有查询响应含错误均设置 `Cache-Control: private, no-store`，不进入共享缓存。

**公开页面如何保持公开视角。** 浏览器查询使用 `credentials: 'omit'` 且不设置 Authorization。按 [SSR 访问边界](http.md#11-ssr-访问边界)，Worker 为公开页面绑定不转发认证凭证的查询客户端，管理页面绑定沿用原请求凭证的客户端。两者保留真实来源并走相同分派，页面只传业务参数，不能指定角色、凭证或内部目标。直接请求 HTTP 数据接口时，携带有效管理员凭证即返回管理员结果。

## 2. 机器可见性和字段选择

不带 Access JWT 时，列表先按[展示策略](../backend/display.md)排除私有、未配置及非列表公开的机器，再统计和分页。其余七个接口允许按 UUID 访问非列表公开机器。私有、未配置和不存在的机器对访客一律返回 404 `NOT_FOUND`。有效管理员可访问所有已登记机器，包括尚未命名或已停收的机器，跳过公开模板、黑白名单及 L2 限制。两种身份均遵守字段选择、分页、点数、时间窗口和留存限制。当前未另设查询频率配额。

只接受各接口约定的查询参数。UUID 为小写 8-4-4-4-12 格式。整数为十进制非负安全整数，时间为 UTC Unix 整数秒。重复参数、空值、未知参数、格式错误和超限均返回 400 `INVALID_REQUEST`。沿用[错误契约](http.md#3-错误契约)，不回显原始输入。

### 2.1 三种选法

详情、最近历史和趋势支持下表选择器。`category` 与 `fields` 互斥。

| 选择 | 示例 | 含义 |
|---|---|---|
| 全部 | 不传选择器或 `fields=all` | 当前接口支持且调用者有权读取的全部字段 |
| 一个大类 | `category=mem` | 该大类内所有可读字段，包括内存和 Swap |
| 指定一个或多个 | `fields=cpu.used_pct,mem.used_pct` | 按完整 ID 选择，可跨类，逐项判断权限 |

- 详情只返回最新值，不查历史，不接受 `.trend`。设备资料、声明状态和汇报时间独立于指标选择。
- 最近历史和趋势只接受有历史映射的 `.trend` ID，即使只读取一个历史点也检查趋势权限。`status.trend` 可用于最近历史和状态点图，数值趋势接口只接受其余 15 项。权限互不推导。
- 大类采用 [Board 分类](../backend/database.md#2-共用分类表)中的 `sys`、`platform`、`agent`、`cpu`、`mem`、`disk`、`net`、`latency`、`gpu`、`power`、`runtime`、`service`、`virt`、`web`、`data_services`、`ops`、`extra`。按目录映射，不能截取 ID 前缀。负载归 `cpu`，三种延迟归 `latency`，`status.trend` 归 `sys`。趋势沿用来源分类。合法分类暂无支持项时返回空结果。
- 明确指定 ID 时区分大小写。逗号分隔，禁止重复、空项、空白、通配符及混用 `all`。未知、未实现或不属于该接口的 ID 返回 400。合法但无权的 ID 进入拒绝列表，不使整批查询失败。

### 2.2 拒绝列表与空值

按字段取数的响应只用一个 `field_status` 数组列出本次被拒绝访问的字段 ID，无拒绝时返回 `[]`。详情放在 `device` 中，最近历史、趋势和状态点图放在 `data` 中。`style=0` 的列表和权限发现接口不请求指标，不附带该数组。

- 指定多个 ID 时按请求顺序列出被拒绝项，拒绝项不进入 `metrics` 或 `series`。状态点图视为点名 `status.trend`。全部或大类查询只展开可读字段，因此数组为空。管理员的数组始终为空。
- **前端必须逐字段校验。** 任何业务字段和单个采样点都可能是 null。先检查被拒绝列表，再检查键是否存在、类型及值是否有效。已授权但缺值时保留键并返回 null。不得把 0、false 或空数组当成缺值，不再返回空值或不可用字段清单。
- 资源不可用按[容量规则](https://github.com/takuron/miyano/blob/main/protocol/spec/fields.md#5-容量和使用率的判定)处理。若获准读取 `swap.total_bytes` 且上报总量为 0，保留 0，使用率为 null。前端先判断分母，不能除以零。未获准读取总量时不能靠 null 推断总量是 0。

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

每次查询根据[设备主表](../backend/display.md)中的周期即时计算展示结果，无需等待后台巡查。令 P 为 `expected_report_interval_s`（秒），X 为 `offline_after_periods`（周期数）。从 Board 最近一次成功保存的 `received_ms` 起计算已过毫秒，握手、心跳、重复或被拒的报告不重置计时。

| 距上次保存的时间 | 巡查状态 `inspection_status` |
|---|---|
| 从未保存 | null |
| 小于 2P 秒 | 8 |
| 达到 2P 秒且不足 XP 秒 | 4 |
| 达到 XP 秒 | 0 |

`declared_status` 保留设备声明。列表和详情的 `status` 取声明与巡查两者中较严重的一项（0 优先于 4，4 优先于 8），首次汇报前为 null。后台巡查只补写历史状态，保留最新快照中的设备声明。收到新的有效报告后重新计时，设备主动声明的降级或离线仍然生效。

按[补点规则](../backend/inspection.md#补点规则方案-a)，Board 最早在满 2P 时补写第一个缺报点（R + P）的降级状态，R 为最后成功接收时间。第 X 个缺报点在满 (X+1)P 后才可补写离线状态。巡查保留最近一期，只尝试再往前两期。恢复后不再补写旧缺口，漏跑或队列超限也可能留下空格。固定汇报周期不保证每期都有记录。历史接口的 `reported_at` 也可以是补点计划时间，响应结构保持兼容。

默认 P=300、X=3，满 600 秒降级，满 900 秒离线。只将 P 调为 60 秒时，降级和离线自动变为 120 秒和 180 秒。降级和离线只使用单机配置。

### 当前指标

- `metrics` 以完整字段 ID 为键，使用[最新快照的业务类型](../backend/database.md#32-分类数据与摘要)。保留 0、false 和数组。累计字节数用十进制字符串。有权但缺失时保留 null，未授权则省略。已获授权的容量使用率若明确不可用则为 null。公告只作纯文本。只返回本次快照可提供或计算的值。
- 使用率按[容量规则](https://github.com/takuron/miyano/blob/main/protocol/spec/fields.md#5-容量和使用率的判定)计算，返回使用率不附带隐藏的容量原值。详情直接读取所选的最新分类，按需计算使用率。当前 `summary_fields` 默认为空，不能以摘要缺键判定设备未提供数据。
- `platform` 可查询 `location.country`、`location.region`、`location.city`、`network.asn`（整数）、`network.as_name`。`net` 可查询 `network.ipv4`、`network.ipv6`。除 ASN 外均为字符串。这些[接入观测](../backend/settings.md#接入观测黑名单)仅有当前值，独立于管理员维护的位置和服务商。默认模板仅公开其中的国家代码。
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

1. 按[分钟槽位规则](../backend/database.md#51-时间范围与保留规则)排除过期行。只在至少包含一个本次获准查询值的记录中选取，不能利用隐藏指标探测汇报时间。无可读字段时直接返回空对象和 `reported_at=null`。
2. 在目标两侧比较 `abs(reported_at - at)`，完全命中优先，等距选较早记录。例中两份记录分别在 1798128000 和 1798128060，距离均为 30 秒。目标在留存区间外也只取仍有效的最近候选，客户端可据实显示时间差。
3. 所选记录缺少某字段时返回 null，不拼接别的时刻。无候选时 `reported_at=null`，获准的键全部为 null。设备存在时返回 200。
4. 按[历史映射](../backend/database.md#52-默认历史指标)读取 13 项可选指标、2 项累计流量和 Board 历史状态。有权且请求 `status.trend` 时可能命中纯状态点，其他字段保持 null。`load.avg.trend` 取 1 分钟分量，累计字节用十进制字符串。历史未保存资源不可用原因时不推测。

## 7. 趋势采样

`GET /api/v1/devices/{uuid}/trends`

趋势和状态点图共用以下参数。趋势另支持第 2 节的字段选择器，一次可查多条曲线。客户端按绘图区宽度或需要的时间粒度指定点数。

| 参数 | 必填 | 含义 |
|---|---|---|
| `range` | 是 | `24h`、`7d`、`30d`，分别为 86,400、604,800、2,592,000 秒。`1d` 与 `24h` 等价 |
| `points` | 是 | 每条序列的点数 N。正整数，最大为窗口分钟数，即 1,440、10,080、43,200 |
| `end` | 否 | 请求的右边界上限，默认 Board 当前 Unix 秒。不得晚于当前秒或小于窗口秒数。服务端按第 7.1 节向下对齐，返回窗口不含对齐后的结束秒 |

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

显式传入的 `end` 和默认当前秒均由服务端向下对齐，客户端无需新增参数。返回的 `start`、`end` 表示实际查询窗口，`end` 可能早于请求的时间。以 UTC 12:04:59 请求 24 小时 288 点为例，窗口为前一天 12:00:00 至当天 12:00:00，最后一个参考时间为 11:57:30。当前读数仍可通过详情接口获取。

每个采样区间通常对应一个对齐步长。若单点覆盖超过两小时，就把它均分为多个不超过两小时的对齐步长，避免点数很少时把整个窗口回退数天。每个点仍覆盖原定区间，采样次数不变。

令 D 为窗口秒数，N 为请求点数，E 为请求的右边界上限。从 Unix 纪元起计算每个整数秒边界，区间左闭右开。点数不能整除窗口秒数时，相邻区间宽度最多相差一秒。

```text
stride = ceil(D / (N × 7200))
ticks = N × stride
first = floor(((E + 1) × ticks - 1) / D) - ticks
boundary(i) = floor((first + i × stride) × D / ticks)    0 ≤ i ≤ N
start = boundary(0)
end = boundary(N)
times[i] = floor((boundary(i) + boundary(i + 1)) / 2)
```

- `times` 是图表参考时间，不保证该秒有报告。所有授权序列严格返回 N 个位置，`series[id][i]` 对应 `times[i]`。参考时间只由请求窗口决定，不依赖隐藏数据。所有字段被拒绝时返回 `series: {}` 和同样的参考时间网格。
- 每个区间从留存范围内选最多三份不同的报告，纯状态点不占数值样本名额，所有获准指标共用这组样本。每次在**整个区间**随机选一个起始分钟，沿时间向后取第一份未选过的报告，走到区间末尾后从区间开头继续。三个起点可以落在同一段时间内。报告间隔不均匀时，长空档后的报告更容易被选中。
- 使用轻量的 32 位线性同余伪随机序列。每个区间按设备、绝对起始秒和区间宽度独立生成种子。窗口滚动、字段拆分和缓存淘汰均不会改变重叠区间的取样结果，前提是该区间的留存范围和历史数据未变。
- 各字段独立忽略样本中的 null，三个有效值取中位数，两个取算术平均值，一个取原值，没有有效值返回 null。累计字节使用十进制整数字符串，按整数大小排序，仅有两个有效值时取较大者。零值正常参与计算。
- 不因极端值或字段缺失增加样本，不跨区间借值，不插值或补零。抽样可能遗漏短时变化，也可能漏掉只在未选报告中出现的指标。区间中点只作绘图参考，点击调用最近历史接口时，实际时间和数值可能不同。超出留存范围的区间保留空点。禁止返回内部连续段标记或未经授权的时间轴。

### 7.2 区间缓存

趋势和状态点图在 Worker 内通过 [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) 的独立命名空间 `kagami-series-v1` 缓存整个对齐窗口的序列。同一数据中心可复用结果。跨数据中心、缓存提前淘汰、内容损坏或不可用时重新从 D1 计算，回填失败不影响查询。曲线不写入 KV，无需额外绑定。

| 窗口 | 数值趋势缓存时间 | 状态点图缓存时间 |
|---|---:|---:|
| 24h 或 1d | 5 分钟 | 5 分钟 |
| 7d | 30 分钟 | 30 分钟 |
| 30d | 60 分钟 | 30 分钟 |

- 每次先验证身份、可见性和字段权限。按请求来源、接口、设备、窗口秒数、点数、对齐后的结束时间及排序后的获准字段集合区分缓存。相同字段改变顺序可复用，拒绝项始终按本次请求顺序计算。无获准字段时跳过缓存和历史表。
- 只保存内部曲线和校验信息。凭证轮换、同一 UUID 重新登记、窗口内新增报告会使旧结果失效。缓存代次包含设备的 `history_revision`，巡查实际写入历史时同批递增，其他数据中心读取新修订后也会拒绝旧缓存。最新汇报越过窗口末端后，后续正常汇报不会继续使该窗口失效。命中时按当前留存范围清空过期点，部分过期的第一格单独重算。
- HTTP 与 SSR 查询都由 Worker 通过 `waitUntil` 后台回填趋势和状态点图。查询不等待写入，回填完成前的并发请求可能重复读取历史。缺少后台执行上下文时同步等待。回填失败不改变本次响应，迟到的旧结果仍须通过下一次查询的代次与时间校验。
- [缓存实现](../../src/lib/server/storage/series-cache.ts)不保存最终 HTTP 响应、JWT 或鉴权结论。对外保持 `Cache-Control: private, no-store`。最近历史接口仍按精确的 `at` 查询，不参与对齐和缓存。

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

每点代表区间内最严重的历史状态，短暂故障也能在缩小图表时保留。参考时间是区间中点，不代表状态实际发生时间，也不表示整段持续此状态。

| 区间内历史状态 | 参考值 | 含义 |
|---|---|---|
| 出现过 0 | 0 | 离线 |
| 没有 0，出现过 4 | 4 | 降级 |
| 只有 8 | 8 | 正常 |
| 没有记录 | null | 未知，前端可显示灰点 |

无权时返回 200、`series: {}` 和 `field_status: ["status.trend"]`。有权但整个窗口无记录时返回 N 个 null，`field_status` 为空数组。只聚合存储的历史点，包含巡查补写的 4 和 0。尚未落库的时段保持空白。

## 9. 实现与验收

[API 路由](../../src/lib/server/api/router.ts) 只对[设备查询](../../src/lib/server/api/query.ts)开放约定参数。认证接口继续拒绝查询串。复用 [me 的凭证与会话验证](../../src/lib/server/api/auth.ts)，HTTP 与请求专属内部客户端走同一分派。字段 ID 和大类按本地固定目录映射，禁止把请求参数直接拼入 SQL。[历史读取](../../src/lib/server/storage/queries.ts)先检查权限，缓存未命中时交给[趋势采样](../../src/lib/server/storage/trends.ts)用一条 D1 语句处理全部获准曲线。大区间按设备和分钟槽位主键定位，按实际汇报秒排除过期记录。区间不超过 180 秒时，按最小汇报间隔最多只有三份报告，直接按槽位范围读取。返回给 Worker 的样本最多 3N 份，D1 读取行数还包括中间结果、排重和跳过过期槽位的开销。回归用例见[查询测试](../../tests/query.test.mjs)。

| 验收场景 | 预期 |
|---|---|
| 八个接口分别使用匿名、有效 Cookie、有效 Bearer、无效 Access | 两种管理员结果一致，匿名依权限过滤，无效凭证 401 |
| 公开、非列表公开、私有、未命名设备混排 | 先判可见性再分页，固定数据集拼接各页与全量一致，无越权总数 |
| `category=mem`、`category=latency`、显式跨类、当前值混入趋势 | 分别包含获准的 Swap、三种延迟、点名字段，最后一种请求 400 |
| 风格 0、全量指定其他风格、分页指定未知风格 | 前两者每行严格四项，后者 400 |
| 同一批查询同时包含拒绝、缺值和零值 | 仅被拒项进入数组，缺值保留 null，零值保留 0 |
| 同一权限下未上报、清空摘要、取消历史留存 | `/fields` 结果完全一致，检查 SQL 未读业务数据或历史表 |
| 权限发现后管理员收紧策略 | 下一次查询按新权限执行，旧权限列表不能作为授权凭证 |
| 历史等距、仅一侧有值、无候选、过期槽位 | 选较早、选唯一有效侧、返回空值、排除过期行 |
| 非整除点数、时间恰在分界、部分或全部缺失 | 刚好 N 点，边界归右侧，末端排除，缺失位置保持 null |
| 同一趋势区间三份报告的 CPU 为 100、0、7，内存为 0、null、20 | 分别返回 7 和 10，字段缺值不触发额外取样 |
| 请求 24 小时 288 点，结束时间分别为 12:00:01 和 12:04:59 | 同一数据中心、相同获准字段集合可复用窗口，最后一点均为 11:57:30 |
| 命中前权限收紧、设备重新登记、缓存故障 | 重新过滤、旧数据失效、正常回源 |
| 同一状态区间含 8、4、0，邻区间缺报 | 分别返回 0 和 null |
| 带管理员 Cookie 渲染公开页，再直接用该 Cookie 请求 API | 公开页只含公开结果，直接请求为管理员结果，两次响应不能共享缓存 |

## 区间统计与流量

`GET /api/v1/devices/{uuid}/stats` 和 `GET /api/v1/devices/{uuid}/traffic`，对应 `deviceStats(uuid, params)`、`deviceTraffic(uuid, params)`。沿用第 1、2 节的凭证、可见性和 field_status。只接受下列时间参数。返回 device_uuid、scope、field_status、start、end 和 stats 或 traffic。

- 预设 range 为 24h（默认）、1d、7d、30d。自定义时传 start，不能同时传 range。end 默认 Board 当前秒，不能晚于当前秒。均为非负 UTC Unix 整数秒，跨度 60～2592000 秒。非法、重复或未知参数返回 400。自然日和结算日由调用者按时区转换后提交。
- 统计按 [start, end) 计算，不对齐时间网格。需要 status.trend，无权时 stats 为 null。每个历史状态从该秒持续到下一点、当前配置的一个预期周期或窗口结束，取最早者。起点前仍覆盖窗口的点也计入。未观测、过期和间断部分均为未知。包括已写入的巡查补点，不追推缺口。修改预期周期会改变历史估算。
- stats 返回 normal_seconds、degraded_seconds、offline_seconds、unknown_seconds，合计等于窗口长度。coverage_ratio 为已覆盖秒数占比。availability_ratio 为正常和降级秒数占已覆盖秒数的比例，normal_ratio 只计正常。无覆盖时后两项为 null。
- 流量按方向要求 net.tx_total_bytes.trend 或 net.rx_total_bytes.trend。未授权方向不进入 traffic。分别在保留窗口与请求闭区间的交集中取最早和最晚有对应累计值的点。tx、rx 各含 first_at、last_at、bytes。前两项为实际端点，无点时为 null。仅两点不同、连续段相同且差值非负时返回十进制字节字符串，包括 "0"。否则 bytes 为 null。只代表 (first_at, last_at]，不得当作完整账期或用速率插值。见[连续段规则](../backend/database.md#53-任意两个历史点的流量差分)。

```http
GET /api/v1/devices/00000000-0000-4000-8000-000000000001/stats?range=7d
GET /api/v1/devices/00000000-0000-4000-8000-000000000001/traffic?start=1798000000&end=1798086400
```
