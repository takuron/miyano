# MiyaNoKagami 全局配置表

面板提供 **10 项可在线修改的设置**和 **10 项只读信息**。用管理员身份请求 `GET /api/v1/admin/settings?include_readonly=true` 可查看其中 19 项，汇报地址需单独读取。省略查询参数时只返回可修改设置。当前尚无设置页面，读写使用[面板设置 API](../api/settings.md)。

| 想做的事 | 去哪里修改 |
|---|---|
| 选择采集项、历史曲线、公开字段，调整调度周期或探测阈值 | [在线设置](#1-在线设置)，通过 API 写入 D1 |
| 改管理员用户名、更换密码、调整探针入口或 HTTP 探测许可 | [部署配置](#3-部署配置)，更新 Worker Secret 或变量 |
| 核对配置状态、程序和模板版本 | [只读信息](#2-只读信息)，版本随程序发布 |
| 调整某台设备的可见性、上报周期、离线判定或权限覆盖 | [单机管理 API](../api/device-admin.md)，按设备 UUID 修改 |

表中 `类别.键名` 对应读取路径 `/api/v1/admin/settings/类别/键名`。例如 `display.permissions` 对应 `GET /api/v1/admin/settings/display/permissions`。下面列出的默认值只在缺行或重置时使用，实际值以当前面板的响应为准。

## 1. 在线设置

### 采集、摘要和历史

这四项分别保存。值均为不重复的字符串数组，只接受完整 ID，不接受通配符或 null。**保存数组会替换原列表**。如果只想增加一项，先读取并保留其余条目。

| 配置 | 默认值 | 作用与约束 |
|---|---|---|
| `probe.summary_fields` | `[]` | 选取写入设备摘要的当前指标。仅接受面板支持的当前字段 ID。空数组不存业务指标。成功保存会清空旧摘要，随各设备下一份成功存储的报告重建。 |
| `probe.history_fields` | 下列全部 13 项 | 选择后续历史点保留的可选曲线。使用原字段 ID，不加 `.trend`。空数组停存这 13 项，仍保留状态、汇报时间和有效累计流量。已有历史不变。 |
| `probe.collection_categories` | `[]` | 启用 Board 观测到的对端属性，只接受 `platform` 和 `net`。空数组关闭两类，三种连接延迟独立启用。不会更改 Agent 的发送授权。 |
| `probe.collection_blacklist` | `[]` | 排除下表中的具体观测项，优先于大类开关。可预先屏蔽未开启的字段。空数组不额外排除。 |

**历史曲线的 13 个可选值**如下，可直接用作 `history_fields` 的值。

```json
[
  "cpu.used_pct", "cpu.steal_pct", "load.avg",
  "mem.used_pct", "swap.used_pct", "disk.used_pct",
  "disk.read_bytes_per_s", "disk.write_bytes_per_s",
  "net.rx_bytes_per_s", "net.tx_bytes_per_s",
  "response_ms", "agent.heartbeat_rtt_ms", "edge.rtt_ms"
]
```

| 采集大类 | 可写入 `collection_blacklist` 的 ID |
|---|---|
| `platform` | `location.country`、`location.region`、`location.city`、`network.asn`、`network.as_name` |
| `net` | `network.ipv4`、`network.ipv6`，均为对端公网地址 |
| 无需开启大类 | `edge.rtt_ms`、`agent.heartbeat_rtt_ms`、`response_ms` |

例如希望保留国家信息并排除城市，先将 `location.city` 加入黑名单，再开启 `platform`。该大类还会启用地区、ASN 和自治系统名称，如不需要也要逐项排除。

[接入观测](../backend/settings.md#接入观测黑名单)按 D1 当前策略过滤后再写入。WSS 只在握手时取对端属性，缓存最长 3600 秒，新开放的属性可能需等缓存更新再重连。停采不会抹去已有记录。若要立即限制访客访问，请同时检查下面的展示权限和单机覆盖。

### 公开展示

以下三项必须一起保存或重置。它们决定访客可读取的可选字段，不影响上报、留存或管理员读取权限。

| 配置 | 默认值 | 作用与约束 |
|---|---|---|
| `display.permissions` | `2` | 全局基础模板，整数 1～6。只有单机可以选择 0 继承全局。 |
| `display.whitelist` | `[]` | 在基础模板上额外公开的当前字段或历史权限 ID。数组内不得重复。 |
| `display.blacklist` | `[]` | 从本层授权结果移除的 ID。数组内不得重复。同一 ID 同时在本层两份名单中时禁止公开。 |

| 编号 | 模板 | 初始公开范围 |
|---|---|---|
| 1 | `none` | 不选可选字段，仍显示可见设备的基本资料和当前状态 |
| 2 | `default` | 已支持的 L0 字段 |
| 3 | `all` | 全部支持的字段和趋势，含主机名、IP 地址等 L2 信息，未来新增字段也可能公开 |
| 4 | `minimal` | 探针健康状态及 CPU、内存、Swap、磁盘使用率 |
| 5 | `standard` | 默认范围加运行时间、核心数、负载、容量和实时网速 |
| 6 | `monitoring` | 标准范围加 CPU 分项、磁盘 IO、累计流量和 16 项历史权限 |

通过 `GET /api/v1/admin/settings/display/fields` 获取可选 ID 和风险等级，通过 `GET /api/v1/admin/settings/display/templates` 获取各模板完整字段。当前值和历史单独授权，例如 `cpu.used_pct` 和 `cpu.used_pct.trend`。公开趋势可能暴露最近读数。

**全局黑名单仍可能被单机白名单覆盖。** 设备选择独立模板时，完全跳过全局模板和名单。保存前可[预览全局权限](../api/settings.md#2-展示编辑)，再根据[单机覆盖规则](../backend/display.md)检查具体设备。要隐藏整台设备，请设为私有。

### 调度和 HTTP 探测

| 配置 | 默认值 | 作用与约束 |
|---|---|---|
| `scheduler.tick_s` | `60` 秒 | 后台调度的基础时间格，单项保存。必须为正安全整数，当前毫秒时间加 60 个时间格仍须是安全整数。保存后通知调度器复核，影响 HTTP 探测排期，不改变单机上报或离线周期。 |
| `http_check.degrade_ms` | `500` 毫秒 | 耗时达到此值，即使检查成功也判为降级（4）。 |
| `http_check.timeout_ms` | `5000` 毫秒 | 耗时达到此值判为超时（0），终止未完成的请求。 |

两个 HTTP 阈值必须整组保存或重置，均为整数毫秒，满足 `1 ≤ degrade_ms < timeout_ms ≤ 25000`。从下一批探测开始使用，旧结果不重算。地址、周期和检查风格按[具体探测目标](../api/http-checks.md)设置。

## 2. 只读信息

请求 `GET /api/v1/admin/settings/readonly` 获取常规只读项。也可以单独读取，例如 `GET /api/v1/admin/settings/readonly/admin_username`。只读项没有 `revision`，不支持在线保存或重置。

| 配置 | 类型及当前值或缺省行为 | 含义与修改方式 |
|---|---|---|
| `readonly.admin_username` | 字符串，无默认账号 | 当前管理员用户名。修改 `ADMIN_USERNAME` 后重新登录。认证配置不可用时无法通过此接口找回用户名。 |
| `readonly.probe_base_url` | 字符串或 null，仅限单项读取 | 通过 `GET /api/v1/admin/settings/readonly/probe_base_url` 取得当前访问域名下的 HTTPS 父入口，可直接填写 Suzu 的 `base_url`。路径缺失或非法时为 null。改变域名或 `PROBE_PATH` 后同步 Agent。 |
| `readonly.probe_path_configured` | 布尔值，缺失或非法为 `false` | `PROBE_PATH` 是否通过格式检查。修改入口后同步 Agent。 |
| `readonly.psk_master_key_configured` | 布尔值，缺失或非法为 `false` | `PSK_MASTER_KEY_V1` 是否通过编码和长度检查。不能证明它能解密已登记的设备凭证。 |
| `readonly.http_check_url_policy` | 字符串，新模板为 `public` | `public` 允许管理员直接添加合规公网 HTTPS 目标，`allowlist` 只允许登记的完整 URL，`disabled` 禁止出站。通过 `HTTP_CHECK_ALLOWED_URLS` 切换。 |
| `readonly.http_check_allowed_url_count` | 非负整数，默认 `0` | `HTTP_CHECK_ALLOWED_URLS` 中规范化去重后的地址数量。公网模式和禁用模式均为 0，是否允许探测应看 `http_check_url_policy`。 |
| `readonly.api_version` | 字符串 `"v1"` | 面板 HTTP API 版本，随实现该接口版本的程序发布。 |
| `readonly.protocol_version` | 整数 `1` | 探针通信协议版本，随支持相应协议的程序发布。 |
| `readonly.field_registry_revision` | 整数 `10` | 当前面板采用的字段总表修订号，维护字段实现和分级时同步更新。 |
| `readonly.permission_templates_revision` | 整数 `1` | 内置展示模板修订号，维护模板时同步更新。 |

后四项由[设置接口](../../src/lib/server/api/settings.ts)报告。修改版本数字不会改变实际能力。内置模板由[展示模块](../../src/lib/server/storage/display.ts)手工维护，公共 JSON 仅供参考。部署者选择模板只需修改 `display.permissions`。

## 3. 部署配置

本地在 `kagami/.dev.vars` 设置测试值并重启本地 Worker。部署时在对应 Worker 环境中更新下表的 Secret 或变量，使新配置生效后再核对只读信息。设置 API 不返回密码记录、密钥或许可地址列表。

| 部署项 | 约束与修改方法 |
|---|---|
| `ADMIN_USERNAME` | Secret，1～128 个 UTF-8 字节，精确匹配，保留空白。直接替换为新用户名。 |
| `ADMIN_PASSWORD_PHC` | Secret，在 `kagami/` 执行 `pnpm admin:password`，交互输入新密码，保存工具输出的完整 PHC 记录。不要填写明文密码。 |
| `ADMIN_JWT_SECRET` | Secret，独立随机的 32 字节，标准 Base64 编码。按[管理员配置步骤](../../README.md#管理员认证-api)生成新值并替换。 |
| `PROBE_PATH` | Secret，随机父路径，以斜杠开头，每段仅限英文字母、数字、下划线和短横线，禁止占用 `/api` 及其子路径。缺失或非法时入口关闭。更换后同步各 Agent 的 `base_url`。 |
| `NOTIFICATION_MASTER_KEY_V1` | 可选 Secret，独立 32 字节随机数的规范标准 Base64，且不得与 PSK 主密钥或 JWT 密钥相同。仅用于 D1 [通知渠道](../api/notifications.md)凭证封装。无此项仍记录事件，不启动自动派发；丢失后需重新录入渠道凭证。 |
| `PSK_MASTER_KEY_V1` | Secret，独立的 32 个随机字节，规范标准 Base64，末尾保留 `=`。首次部署时配置。已有设备时直接替换会导致原凭证无法解密，恢复时应使用原密钥。 |
| `HTTP_CHECK_ALLOWED_URLS` | Worker 变量，模板预设 `public`，无需逐条配置。如需收紧范围，填写完整 HTTPS 地址组成的 JSON 数组字符串。显式 `[]`、变量缺失、格式错误或任一地址非法时关闭出站。仅允许公网域名、443 端口和固定路径，不含凭证、查询串或片段。按[HTTP 健康探测说明](../../README.md#http-健康探测)更新，无法隔离内网访问时保持空数组。 |

三个管理员 Secret 必须同时有效。修改任何一项都会使原会话失效，需要重新登录。管理员认证配置缺失或无效时，先在部署环境修复。探针上报使用独立凭证。

## 4. 在线修改与响应示例

所有请求使用 HTTPS 和有效管理员 Access JWT。Cookie 模式的 POST 需要同源 Origin。请求体为 UTF-8 的 `application/json` 扁平对象，最多 4096 字节。下例版本仅作示范，实际操作请先读取最新版本。

### 单项保存和重置

先请求 `GET /api/v1/admin/settings/scheduler/tick_s`，未设置过时响应为

```json
{"ok":true,"data":{"category":"scheduler","key":"tick_s","value":60,"default":60,"revision":0,"readonly":false}}
```

向 `POST /api/v1/admin/settings/scheduler/update` 提交

```json
{"key":"tick_s","value":30,"revision":0}
```

成功响应返回新版本

```json
{"ok":true,"data":{"key":"tick_s","value":30,"revision":1}}
```

要恢复默认值，向 `POST /api/v1/admin/settings/scheduler/reset` 提交 `{"key":"tick_s","revision":1}`。成功后值为 60，版本为 2。`probe` 使用相同形式，路径中的类别改为 `probe`，值使用字符串数组。

### 整组保存和重置

先请求 `GET /api/v1/admin/settings/http_check`，从 `data.values` 取当前值，从 `data.revisions` 分别取两个版本。即使只改一项，也要带上另一项的现值和版本。向 `POST /api/v1/admin/settings/http_check/update` 提交

```json
{"degrade_ms":750,"timeout_ms":5000,"degrade_ms_revision":2,"timeout_ms_revision":1}
```

成功响应中两项版本均递增

```json
{"ok":true,"data":{"values":{"degrade_ms":750,"timeout_ms":5000},"revisions":{"degrade_ms":3,"timeout_ms":2}}}
```

要整组恢复默认值，向 `POST /api/v1/admin/settings/http_check/reset` 提交 `{"degrade_ms_revision":3,"timeout_ms_revision":2}`。展示策略同理，提交三个值及其版本，重置时仅提交三个版本，见[展示策略请求示例](../api/settings.md#3-保存与重置)。

版本冲突时返回 409 `SETTING_CONFLICT`，整次修改不生效。重新读取、合并自己的变更后再提交。400 表示请求结构或设置值有误，405 表示方法不支持，其他错误见[接口约定](../api/settings.md)。重置会写回默认值并递增版本，不会退回版本 0。
