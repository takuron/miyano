# HTTP 探测 API v1

**后端和请求专属 SSR 客户端已实现。** 页面待开发。 配合[HTTP 健康探测开发方案](../backend/http-checks.md)使用。路径相对于 `/api/v1`，`{id}` 为规范小写 UUID。沿用 [HTTP API](http.md) 的成功及错误封装、来源校验和请求专属 SSR 客户端。所有响应均为 `private, no-store`。读取接口不触发探测。

[请求专属客户端](../../src/lib/server/api/router.ts)提供 `httpChecks(page)`、`httpCheck(id)`、`httpCheckDots(id, params)` 和 `httpCheckStats(id, range)`。管理端另有 `httpCheckConfig(id)`、`httpCheckLogs(id, cursor)`、`createHttpCheck()`、`updateHttpCheck(id)`、`deleteHttpCheck(id)`，写方法只转交管理页面收到的显式 POST。公开渲染不转发访问凭证。

## 1. 可见性与读取

| visibility | 访客列表 | 访客按 ID 查详情、状态散点和统计 | 管理员列表与按 ID 查询 |
|---|---|---|---|
| 0 私有（默认） | 隐藏 | 404 | 可见 |
| 1 非列表公开 | 隐藏 | 可见 | 可见 |
| 2 列表公开 | 可见 | 可见 | 可见 |

公开页面和管理页面共用以下 GET 接口，沿用[设备查询身份规则](query.md#1-身份与请求边界)。服务端根据请求凭证决定 `data.scope`，不接受 `scope`、`admin` 等提权参数。

- **公开列表**。直接请求 `GET /api/v1/http-checks?page=1`，不携带管理员凭证，返回 `scope=public`。只列 `visibility=2`，先过滤再计数、排序与分页。已登录的浏览器预览公开页面时使用 `credentials: 'omit'` 且不添加 Authorization，公开 SSR 客户端同样不转发凭证。
- **管理员读取**。在相同路径携带有效管理员 Access Cookie 或 Bearer，返回 `scope=admin`。列表、详情、状态散点和统计均忽略目标的 `visibility`，可读取私有、非列表公开和停用目标。管理页面须检查返回范围。无效或已撤销的 Access JWT 返回 401，不降级成访客。配置和原始日志仍需第 3 节管理接口。
- **按 ID 读取**。每次请求在查询日志或聚合前重新核对目标的存在性与可见性。不可见和不存在一律 404。停用只停止调度，撤下公开展示需设为私有。名称和说明可能被访客读取，按纯文本渲染。

| GET 路径 | 行为 |
|---|---|
| `/http-checks` | `page` 为正整数，默认 1，固定每页 20 条。按 `sort_order` 升序、公开 UUID 升序稳定分页 |
| `/http-checks/{id}` | `data.item` 返回一个列表项，可用于非列表公开服务的直达页 |
| `/http-checks/{id}/status-dots` | [自选时间区间及点数](#11-状态散点)，按时间分格返回状态和实际探测时间 |
| `/http-checks/{id}/stats` | `range=24h\|7d\|30d`，默认 24h。按请求时刻向前计算，拒绝其他值 |

列表和详情的公共字段仅含导航用 UUID、名称、说明和最近 30 天内最新 30 个状态点。管理员额外获得 `enabled, interval_s, style, visibility, sort_order, revision`。URL 只从单项管理配置读取。访问公开页面不暴露 URL、HTTP 响应码、内部整数 ID、排期、主机分组或配置版本。

```json
{
  "ok": true,
  "data": {
    "scope": "public",
    "page": 1,
    "page_size": 20,
    "total": 1,
    "items": [{
      "id": "00000000-0000-4000-8000-000000000001",
      "name": "搜索服务",
      "description": "站内检索",
      "points": [
        { "observed_at": 1800000003, "status": 0 },
        { "observed_at": 1800000187, "status": 4 },
        { "observed_at": 1800000372, "status": 8 }
      ]
    }]
  }
}
```

**展示数据新鲜度。** HTTP 与 SSR 每次从 D1 核对可见性和配置版本。列表与详情按目标共用最近点，最多缓存 60 秒。统计最多缓存 300 秒。散点按跨度不超过 24 小时、7 天、30 天分别最多缓存 60、300、1800 秒，窗口内的记录跨格或过期时提前失效。新记录可能延迟出现，管理配置和原始日志直读 D1。缓存不改变响应的起止秒和点数。详见[展示缓存](../backend/http-checks.md#展示缓存)。

点按实际发起时间升序，`observed_at` 为 UTC Unix 整数秒。状态限 0 超时、4 降级、8 健康。按[全局阈值](../backend/settings.md#http-探测阈值)判定，默认达到 500 ms 降级、达到 5000 ms 超时。调整阈值不改变历史结果。末点同时提供最近时间与状态，空数组表示窗口内没有记录。禁止按配置周期倒推时间。

### 1.1 状态散点

`GET /api/v1/http-checks/{id}/status-dots`

前端可按时间选择器的起止秒和图表宽度指定点数，也可用预设时长。此接口从[探测日志](../backend/http-checks.md#状态散点查询)读取整个请求区间，不受列表最近 30 条的限制，不触发外部请求。

| 参数 | 规则 |
|---|---|
| `start` | 自选起点，UTC Unix 整数秒，不含该秒。与 `range` 二选一 |
| `range` | 预设 `24h`、`1d`、`7d` 或 `30d`，由 `end` 减去对应秒数计算 start |
| `end` | UTC Unix 整数秒，含该秒。默认请求时的当前秒，不得晚于当前秒 |
| `points` | 必填正整数 N，最小 1，最大 `floor((end − start) / 60)`，最多 43,200 点 |

窗口统一沿用 HTTP 探测统计的 `(start, end]`，精确保留请求边界。与[设备状态点图](query.md#8-状态点图)共用最严重状态的判定和 `times`、`series` 结构，HTTP 探测不对齐到设备时间网格。起止秒须为非负安全整数，时长为 60～2,592,000 秒。未知、重复、空值、缺少必填参数、非十进制整数、起止颠倒、同时指定 start 和 range 或超出范围均返回 400。合法窗口超出日志保留期的部分留空，不缩短窗口。

```http
GET /api/v1/http-checks/00000000-0000-4000-8000-000000000001/status-dots?start=1800000000&end=1800001200&points=4
```

示例假设列表中的三条记录之后，在 1800001200 秒又出现一次超时。首格同时有 0 和 4，因此返回 0 及其实际发起时间。

也可以请求 `GET /api/v1/http-checks/{id}/status-dots?range=24h&points=96`，得到最近 24 小时每 15 分钟一格的状态。

```json
{
  "ok": true,
  "data": {
    "scope": "public",
    "id": "00000000-0000-4000-8000-000000000001",
    "start": 1800000000,
    "end": 1800001200,
    "points": 4,
    "times": [1800000150, 1800000450, 1800000750, 1800001050],
    "series": {"status.trend": [0, 8, null, 0]},
    "observed_at": [1800000003, 1800000372, null, 1800001200]
  }
}
```

- 令 `b(i) = start + floor(i × (end − start) / N)`，从 i = 0 开始，第 i 格覆盖 `(b(i), b(i+1)]`。恰好落在公共边界的记录只计入前一格。不能整除时各格长度最多相差一秒。
- `times[i]` 为两端点平均值向下取整，仅用于绘图定位。`series["status.trend"][i]` 为该格最严重的状态，按 0 超时、4 降级、8 健康的顺序取最小值。`observed_at[i]` 为产生该值的实际探测时间，同一最严重状态出现多次时取最近一次。悬停显示实际时间。
- 三个数组始终等长且有 N 项。无记录时状态和观测时间均为 `null`，参考时间照常返回。空格不补 0、不沿用上次结果。管理员和访客使用相同的点图格式。比率统计使用全部实际记录，不能把每格最严重值当作统计样本。

## 2. 健康率和 HTTP 可达率

`GET /api/v1/http-checks/{id}/stats?range=24h` 示例。窗口为 `(start, end]`，单位为 UTC Unix 整数秒。按[统计口径](../backend/http-checks.md#健康率和-http-可达率)计数，返回 0～1 的比率，展示层负责百分比格式化。

```json
{
  "ok": true,
  "data": {
    "scope": "public",
    "range": "24h",
    "start": 1799913600,
    "end": 1800000000,
    "samples": 5,
    "healthy": 1,
    "degraded": 2,
    "timeout": 2,
    "reachable": 3,
    "health_ratio": 0.2,
    "http_reachability_ratio": 0.6
  }
}
```

`samples = healthy + degraded + timeout`。健康率为 `healthy / samples`，HTTP 可达率为 `reachable / samples`。已收到响应头后正文超时同时计入 `timeout` 和 `reachable`。无记录时所有计数为 0，两项比率为 `null`。页面同时显示窗口与样本量。

## 3. 管理接口

仅管理员 Access JWT 可访问。沿用[单机管理请求边界](device-admin.md#请求边界)，日志 GET 额外允许下述分页参数。写操作均为 POST，所有管理路径相对于 `/api/v1/admin/http-checks`。管理列表使用第 1 节接口并检查 `scope=admin`。

| 方法 | 相对路径 | 请求与成功结果 |
|---|---|---|
| POST | 集合根路径 | 创建，返回配置、UUID 和初始 `revision=1` |
| GET | `/{id}` | 返回单项配置、UUID 和版本，含目标 URL |
| GET | `/{id}/logs` | 分页读取最近 30 天的原始探测结果，含 HTTP 响应码 |
| POST | `/{id}/update` | 提交当前 `revision` 和至少一个待改字段，返回保存后的配置和递增版本 |
| POST | `/{id}/delete` | 提交当前 `revision`，永久删除并返回 `data.id` 和 `data.deleted=true` |

新增请求示例

```json
{
  "name": "搜索服务",
  "description": "站内检索",
  "url": "https://search.example.com/health",
  "enabled": true,
  "interval_s": 180,
  "style": 102,
  "visibility": 0,
  "sort_order": 10
}
```

- 必填 `name, url, enabled, interval_s, style`。名称去首尾空白后占 1～128 个 UTF-8 字节。说明为可空纯文本，最多 512 个 UTF-8 字节，默认 null。可见性为整数 0、1 或 2，默认 0。排序为有符号 32 位整数，默认 0。
- 新部署默认允许管理员直接添加合规的公网 HTTPS 地址。若 `readonly.http_check_url_policy` 为 `allowlist`，仅接受部署者许可的完整 URL；为 `disabled` 时不能新增。地址遵守[出站限制](../backend/http-checks.md#4-出站请求与存储)，示例域名仅作占位。开关为布尔值。风格限整数 0、101 或 102。Board 固定发送 `User-Agent: MiyaNoKagami-HTTP-Probe/1.0`，目标站可按[标识前缀](../backend/http-checks.md#固定探测标识)拒绝。
- `interval_s` 为至少 60 的安全整数秒，换算及期限计算不得溢出。允许 90 秒等非整分钟值。它表示期望间隔，[HTTP 模块](../backend/http-checks.md#3-调度接入)按全局调度轮次错峰。周期短于全局调度周期时每轮最多一次。目标周期按最近的整轮换算，半轮向上，至少一轮。全局周期为 60 秒时，90 秒从旧版交替间隔 1、2 轮改为每 2 轮一次，接口仍返回原始配置 90。实际请求至少相隔 60 秒，受预算和冷却限制，漏跑不补发。未提供强制定时或手动绕过冷却的入口。
- 拒绝未知字段（含 `user_agent`、`headers`）、重复键、字符串数字、非整数和越界值，返回 400。版本冲突返回 409 `HTTP_CHECK_CONFLICT`。若部署者已撤销许可，仍可保留原地址停用或删除目标。更换 URL 或风格清除旧日志，界面提交前提示。改名、改周期、排序、停用或调整可见性保留日志。保存后提醒调度器，提醒丢失由全量复核修复。

## 探测日志查询

`GET /api/v1/admin/http-checks/{id}/logs` 按实际发起时间降序每页最多 100 条。首次省略查询参数，后续携带上一页的 `?cursor=...`。返回 `data.items` 与 `data.next_cursor`。每条仅含 `observed_at, status, http_code`，无响应头时 `http_code=null`。不返回正文、耗时或异常文本。

游标绑定目标 UUID 和上一页末条的实际发起秒，下一页严格取更早的记录，每页重验身份并应用[30 天窗口](../backend/http-checks.md#30-天保留与容量)。非法或跨目标游标返回 400。新增记录刷新首页可见，无下一页时游标为 null。游标不授予访问权限。
