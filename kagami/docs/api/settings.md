# 面板设置 API v1

[设置接口](../../src/lib/server/api/settings.ts)通过[统一分派](../../src/lib/server/api/router.ts)供 HTTP 和 SSR 使用。基础路径为 `/api/v1/admin/settings`，无尾斜杠。所有操作均需管理员 Access JWT 和有效会话，沿用[单机管理请求边界](device-admin.md#请求边界)。Cookie 写入须同源。成功与错误均返回 JSON 和 `Cache-Control: private, no-store`。管理页面尚未实现。

各项默认值、取值范围、部署变量和修改步骤见[全局配置表](../guide/config.md)。

## 1. 读取

下表路径相对于基础路径。GET 不带请求体。仅根路径接受可选的单个 `include_readonly=true` 或 `false`，默认 false。

| 路径 | 请求专属客户端 | 成功响应的 data |
|---|---|---|
| 根路径 | `settings({ include_readonly: true })` 或 `settings()` | 四类配置按类别名分组，可选附加 `readonly` |
| `/{category}` | `settingsCategory(category)` | 固定配置返回 `{values, revisions}`，只读组直接返回键值 |
| `/{category}/{key}` | `setting(category, key)` | 单项值、类别、键、只读标记，可修改项另含默认值和版本 |

可修改项管理读取直接访问 D1。缺行返回代码默认值、版本 0，坏行不会被当成默认值。单项只查目标行，整类读取同时检查类别约束。多个类别独立读取。版本为非负安全整数，保存时分别核对。

| 类别 | 键 | 约束 |
|---|---|---|
| `probe` | `summary_fields`、`history_fields`、`collection_categories`、`collection_blacklist` | [字段数组及默认值](../backend/database.md#81-首批配置)，不可重复。历史留存使用原字段 ID |
| `display` | `permissions`、`whitelist`、`blacklist` | [全局展示策略](../backend/display.md)，默认 2 和两个空数组 |
| `scheduler` | `tick_s` | 正整数秒，默认 60，换算后的调度期限须安全 |
| `http_check` | `degrade_ms`、`timeout_ms` | 整数毫秒，1 ≤ 降级阈值 < 超时阈值 ≤ 25000，默认 500、5000 |

例如 `GET /api/v1/admin/settings/scheduler/tick_s` 缺行时返回

```json
{"ok":true,"data":{"category":"scheduler","key":"tick_s","value":60,"default":60,"revision":0,"readonly":false}}
```

`GET /api/v1/admin/settings/readonly/admin_username` 单独读取管理员用户名

```json
{"ok":true,"data":{"category":"readonly","key":"admin_username","value":"admin","readonly":true}}
```

`readonly` 还提供 `probe_path_configured`、`psk_master_key_configured`（按各自格式校验的布尔值，不保证实际连通）、`http_check_url_policy`（`public`、`allowlist` 或 `disabled`）、`http_check_allowed_url_count`（名单中有效地址去重数量，其他模式为 0）、`api_version`（"v1"）、`protocol_version`（1）、`field_registry_revision` 和 `permission_templates_revision`（整数）。这些值来自部署配置和程序常量，不落库。不返回许可地址列表、密码记录、密钥、会话及限流数据。

**单独查看汇报地址。** 管理员显式请求 `GET /api/v1/admin/settings/readonly/probe_base_url` 或调用 `setting('readonly', 'probe_base_url')`。成功响应的 `data.value` 是可填入 Suzu `base_url` 的 HTTPS 父入口，末尾含斜杠。路径未配置或无效时返回 null。地址使用本次 API 请求的来源（含非默认端口），忽略转发头。存在多个域名时，请从探针可访问的域名查询。此值不代表凭证配置或连通性检查通过。

整组 `/readonly` 和 `?include_readonly=true` 均省略该项。管理界面应在管理员主动查看时单独请求，不写入页面初始数据、日志、持久缓存或错误消息。

## 2. 展示编辑

| 方法与路径 | 客户端 | data |
|---|---|---|
| GET `/display/templates` | `displayTemplates()` | `default` 为默认编号，`templates` 为全部六个模板 |
| GET `/display/templates/{id}` | `displayTemplate(id)` | `id`、`name`、完整的 `fields`、`max_level`（空集为 null）和 `includes_trends` |
| GET `/display/fields` | `displayFields()` | `fields` 数组，每项含 `id`、`category`、`level`（0～2）、`kind`（current 或 trend），有关联项时附 `trend_id` 或 `current_id` |
| POST `/display/preview` | `previewDisplay()` | `permissions`、`effective_fields`、`field_count`、`sensitive_fields`（L2）及 `trend_fields` |

例如预览精简模板并增加 CPU 历史权限

```json
{"permissions":4,"whitelist":["cpu.used_pct.trend"],"blacklist":["swap.used_pct"]}
```

预览只计算全局可选字段，忽略设备覆盖、可见性和是否已有数据，不写库。基本信息和当前状态不在可选字段中。授权趋势可能通过最近的点暴露当前读数。对私有标识和 IP 等 L2 字段应在保存前提醒管理员。公开策略不改变采集和留存。

## 3. 保存与重置

POST `/{category}/update` 和 `/{category}/reset` 分别对应 `updateSettings(category)` 和 `resetSettings(category)`。客户端只转交管理页面显式提交的原始 JSON。请求为最多 4096 字节的扁平对象，拒绝重复、未知或缺失成员。仅以下形式合法。

**probe、scheduler 单项更新。** 提交 `key`、`value` 和该项的 `revision`，重置时省略 `value`。成功的 data 返回这三个字段，值为提交结果，版本加一。

```json
{"key":"collection_categories","value":["platform"],"revision":0}
```

采集设置影响后续新快照，已有 WSS 连接的行为见[接入观测说明](../backend/settings.md#接入观测黑名单)。更改摘要字段会清空旧摘要，调度周期提交后通知调度器。

**display、http_check 整组更新。** 每个键同时提交值及其 `键名_revision`。所有版本匹配才原子保存。重置只提交全部版本，写回整组默认值。成功的 data 返回 `{values,revisions}`，每个版本加一。以下为首次保存示例。

```json
{"permissions":5,"whitelist":[],"blacklist":["cpu.arch"],"permissions_revision":0,"whitelist_revision":0,"blacklist_revision":0}
```

```json
{"degrade_ms":750,"timeout_ms":6000,"degrade_ms_revision":0,"timeout_ms_revision":0}
```

若上例成功，重置 HTTP 阈值的请求为

```json
{"degrade_ms_revision":1,"timeout_ms_revision":1}
```

错误沿用[公共契约](http.md#3-错误契约)。请求结构、查询参数或版本非法返回 400 `INVALID_REQUEST`，配置值或组合非法返回 400 `INVALID_SETTING`。未知读取路径或键返回 404，向只读资源 POST 返回 405。409 `SETTING_CONFLICT` 需要重新读取并核对修改。存储异常返回 503，禁止直接覆盖冲突。
