# MiyaNoKagami 分类配置与临时状态

**实现状态：已实现。** [配置表与本地重建](database.md#82-分类配置与本地重建)及 [probe、display、scheduler 和 http_check 读写](../../src/lib/server/storage/settings.ts)已接入。[认证状态模块](../../src/lib/server/storage/auth-state.ts)提供[管理员认证](../api/authentication.md)专用的会话读写与限流裁决。

## 1. 类别注册表

服务端在 [settings.ts](../../src/lib/server/storage/settings.ts) 的 `settingsCachePolicy` 中按类别写死缓存粒度和 TTL。只有整类和单项两种缓存粒度。设为 `{ mode: 'none' }` 或不登记时直读 D1。新增类别无需修改表结构或编写 SQL。服务端可以读取任意类别，严禁直接将 HTTP 参数当作类别和键向页面暴露数据。

| category | 键和内容 | 默认策略 | Cache API TTL |
|---|---|---|---|
| `probe` | 固定键 summary_fields、history_fields、collection_categories、collection_blacklist | category | 3600 秒 |
| `scheduler` | 固定键 tick_s | none | 禁用 |
| `http_check` | 固定键 degrade_ms、timeout_ms，均为整数毫秒 | none | 禁用 |
| `display` | 固定键 permissions、whitelist、blacklist，见[展示策略](display.md) | none | 禁用 |
| `auth_session` | 每个随机会话 UUID 一行 | none，直接核对 D1 | 禁用 |
| `auth_limit` | 全局或来源摘要的限流窗口 | entry，仅缓存已满额的绝对解禁时间 | 65 秒 |
| 其他类别 | 业务自定义 JSON | none | 禁用 |

前缀移入 category 后，探针四项配置的值、校验与缺省语义见[现有配置规范](database.md#81-首批配置)。两个 auth 类别仅可由认证模块访问，禁止通过通用配置 API、页面数据、导出或日志暴露。JWT 周期密钥不落库。

### 接入观测黑名单

`board_settings` 的 `probe` 类别有两项全局设置，缺行或重置时均取 `[]`。

1. `collection_categories` 只接受 `platform`、`net`。空列表关闭全部对端属性。普通 Agent 字段及本地累计计算不受大类开关影响。
2. 三种连接延迟独立启用，不属于任何采集大类。`latency` 仅用于存储和查询，不能填入采集大类。
3. `collection_blacklist` 按下表完整 ID 逐项排除，优先级最高。允许提前屏蔽尚未开启的字段。两个列表均拒绝重复项、未知项和非字符串元素。

例如只开启 `platform` 并屏蔽城市和接入延迟，可配置以下两行。先写黑名单再开启大类，避免短暂采集不需要的属性。

```json
[
  { "category": "probe", "key": "collection_blacklist", "value": ["location.city", "edge.rtt_ms"] },
  { "category": "probe", "key": "collection_categories", "value": ["platform"] }
]
```

| ID | 来源与校验 | 采集大类 | 级别 |
|---|---|---|---|
| `location.country` | `cf.country` 两位大写字母，排除 XX | platform | L0 |
| `location.region`、`location.city` | `cf.region`、`cf.city` 单行纯文本 | platform | L1 |
| `network.asn`、`network.as_name` | `cf.asn` 正 32 位无符号整数、`cf.asOrganization` 单行纯文本 | platform | L1 |
| `network.ipv4`、`network.ipv6` | 仅使用平台覆盖的 `CF-Connecting-IP`，按实际地址族取一项，不读取转发链 | net | L2 |
| `edge.rtt_ms` | `cf.clientTcpRtt ?? cf.clientQuicRtt` 有限非负毫秒 | 无 | L0 |
| `agent.heartbeat_rtt_ms`、`response_ms` | Agent 提供的心跳和业务往返耗时，按协议校验后过滤 | 无 | L0 |

公网地址观测排除私网、回环、链路本地、运营商共享、文档示例及基准测试地址。IPv4 另排除 `192.0.0.0/24` 中除 `.9` 和 `.10` 外的地址。IPv6 只取无作用域的 `2000::/3`，排除 `2001:db8::/32`、`3fff::/20` 和 `2001:2::/48`。仅影响后续观测，已建立的 WSS 连接在重连时重新采集。

地理、自治系统和地址描述 Cloudflare 看到的对端，可能是 NAT 或代理出口。自建代理须保证来源头可信，否则保持禁采 IP。缺失或非法属性逐项省略，不能用探针同名字段补齐。WSS 只在握手时按本地 probe 缓存提取属性。缓存 TTL 为 3600 秒，命中旧版本时，新禁采的 IP 等属性仍可能暂存于连接内存，直到连接关闭。缓存失效不会自动清空已有连接的属性。每份新报告入库时仍按 D1 当前版本应用采集大类和黑名单。新增允许的属性需等缓存更新后重连才能获得。RTT 仅在首次成功存储时合并握手读数。

配置变更从每台设备下一次 `stored` 开始影响快照和摘要。禁用的延迟停止写新曲线点，禁用 `edge.rtt_ms` 还清除最新观测时间及来源。屏蔽 Agent 延迟不改变其发送内容或业务校验。已有历史和未更新的快照保留。若要立即限制访客读取，另行调整[展示策略](display.md)，当前值与趋势分开授权。容量换算、累计流量、设备管理资料和签名报文不受影响。

### 后台任务配置

[定时巡查](inspection.md)使用固定类别 `scheduler`，键 `tick_s`，使用 `none` 策略。对应 `board_settings` 的逻辑配置如下，`value` 为 JSON 数字，单位秒。

```json
{ "category": "scheduler", "key": "tick_s", "value": 60 }
```

缺行取 60、版本 0。仅接受正安全整数，校验换算到毫秒及任务期限不会溢出。沿用版本条件写入和重置规则。提交后通知 DO 直接复核新版本并更新下次唤醒时间，4 小时校验补偿漏通知。T 不改变设备上报周期、离线判定和 Cron 健康检查频率。写入或重置时传入含 `SCHEDULER` 的后端环境。离线工具只写 D1，等待 Cron 复核。

### HTTP 探测阈值

[HTTP 健康探测](http-checks.md#2-判定顺序)在每批实际出站前从 `board_settings` 直接读取一次 `http_check` 类别。缺行取默认值和版本 0。无需迁移或写入默认行。

| 键 | 默认值 | 含义 |
|---|---:|---|
| `degrade_ms` | 500 | 达到此耗时，即使风格校验成功也记 4 |
| `timeout_ms` | 5000 | 达到此期限记 0，终止仍未结束的请求 |

要求整数毫秒满足 `1 ≤ degrade_ms < timeout_ms ≤ 25000`。调度租约为 45 秒。发起时剩余租约须大于超时阈值加 2 秒，否则保留待办。单键写入和重置同时校验另一项的版本，冲突时重新读取。提高降级阈值超过原超时时先调高超时，降低超时至原降级阈值以下时先调低降级阈值。配置损坏时批次退避，不生成虚假状态。已完成的判定和重试写入的结果不重算。

后端将降级阈值调整为 750 ms 的示例，假定当前超时大于 750 ms。

```ts
const current = await readSettingFresh(env.DB, 'http_check', 'degrade_ms');
const saved = await saveSetting(env, 'http_check', 'degrade_ms', 750, current.revision);
```

## 2. 服务端接口约定

[面板设置 API](../api/settings.md)限定四个固定类别和独立的只读信息。API 对 display 和 http_check 分别整组提交，单项后端函数仍供受信任代码使用。

`env` 提供 `DB` 和可选的 `cache: edgeCache(new URL(request.url).origin)`，省略缓存时只访问 D1，`db` 只传 D1 绑定。无跨类别全表读取入口。probe、display、scheduler 和 http_check 使用已登记的键和类型，其他类别的值按 unknown 返回，由业务模块校验。通用读取能力只提供给受信任的后端代码，通用写入和重置仅支持这四类固定配置。

| 操作 | 行为 |
|---|---|
| `readCategory(env, category)` | 按指定类别返回 values 和 revisions，未登记类别也可读，无记录时返回空映射 |
| `readSetting(env, category, key)` | 返回单键 value 和 revision，遵循类别缓存策略。需要完整状态的认证操作直接读 D1 |
| `saveSetting(env, category, key, value, revision)` | 校验后按版本条件插入或更新，返回成功或冲突 |
| `saveHttpThresholds(db, { values, revisions })` | 同时校验两个阈值与版本，原子保存，版本冲突返回 false |
| `saveDisplayPolicy(db, { values, revisions })` | 同时检查三个版本，原子保存全局策略，冲突返回 false |
| `resetSetting(env, category, key, revision)` | 固定配置写回默认值并递增版本，避免删除后版本重复。动态状态按业务条件删除 |

- 缺失固定键使用代码默认值和版本 0，缺失动态键表示不存在。D1 非法记录报错，不能当作默认值。插入只允许预期版本 0 且行不存在，成功后版本为 1。更新必须同时匹配 category、key、revision，并递增版本，updated_at 取 D1 当前 Unix 秒。
- 使用 `readCategoryFresh(db, category)` 或 `readSettingFresh(db, category, key)` 直接读 D1，两者都不读取或回填缓存。上报提交使用 `readProbeSettings` 复用并行预读，冲突时忽略预读值并回填最新结果。
- 普通 entry 缓存单个 value 和 revision。登录限流类别设置 `projectionOnly: true`，只缓存业务允许的部分结果。读取这些类别的完整记录时直接查 D1，避免把解禁时间误当成计数器，或把刷新摘要写入 Cache API。
- 单项缓存共用 `readCachedEntry`，未命中、失效或损坏时调用直读函数。空结果不缓存。业务可以主动调用 Fresh 函数获取最新数据，无需切换类别策略。

## 3. 缓存策略

[后端缓存](../../src/lib/server/storage/edge-cache.ts)使用独立命名空间 `kagami-backend-v1`。删除只影响当前来源和数据中心。其他节点可能保留旧配置直至过期或淘汰。管理读取使用 Fresh 接口，上报提交按 D1 版本检查。

| 策略 | 类别读取 | 单键读取 | 写入成功后 |
|---|---|---|---|
| none | 限定类别查 D1 | 限定类别和键查 D1 | 不操作 Cache API |
| category | 先读整类缓存，未命中从 D1 取整类并回填 | 优先从整类缓存 提取，未命中只查 D1 单键，不用局部值覆盖整类 | 删除本地类别缓存 |
| entry | 直接查该类别的 D1 行 | 优先读单项缓存，未命中查单行并按白名单回填 | 删除或更新对应单项 |

整类缓存使用 `settings:v2:<category>`，与旧 `probe:v1:settings` 隔离。模式绑定与会话失效语义见[统一会话验证](../api/authentication.md#4-统一会话验证)。不因一次 Cache API 失败中止已确认的 D1 提交。缓存损坏时回源，禁止将缓存故障解释为缺省配置或授权成功。

### 探针接收兼容性

- [协议认证](../../src/lib/server/protocol/auth.ts)并行读取凭证密文、限流提示和 probe 类别缓存。握手只预读设备凭证和 probe 类别缓存，设备启用状态及凭证有效性仍由 D1 复核。
- [报告提交](../../src/lib/server/storage/reports.ts)只有在需要写入新快照时才读取 probe 类别。所有配置版本子查询同时限定 `category='probe'` 和类别内的键。缺行版本仍为 0。
- 保留提交时对 summary_fields、history_fields、collection_categories、collection_blacklist 的原子版本检查，冲突后跳过缓存重读并重算。修改摘要字段仍须同步清空旧摘要、递增设备版本。认证状态更新不得使 probe 缓存失效。
- 同步修改配置调用点、测试夹具和类型，禁止将新表行直接交给旧版解码器。Agent 线上字段、签名与 ACK 均不变。

## 4. 动态状态

仅供认证后端从 `storage/auth-state.ts` 导入。这些业务函数不通过通用配置入口导出。

| 读取函数 | 返回值 |
|---|---|
| `readSessionView(env, sid, credentialVersion)` | 会话版本、凭证版本、模式、remember 与截止时间。按 sid 直读 D1，过期、版本不符或不存在时返回 null |
| `readSessionFresh(db, sid)` | 完整会话与 revision，不读写 Cache API。调用方核对期限、凭证版本及刷新材料 |
| `readLoginBlockedUntil(env, key)` | 查询当前分钟的绝对解禁时间（UTC Unix 秒），无有效封禁提示返回 null |
| `readLoginLimitFresh(db, key)` | D1 限流窗口、计数与 revision。缺行返回 null |

`auth_session` 的 key 为 sid。普通会话 value 示例使用占位版本值。

```json
{
  "version": 1,
  "credential_version": "<version>",
  "mode": "cookie",
  "remember": false,
  "created_at": 1798128000,
  "expires_at": 1798131600
}
```

免登录会话另存 `generation`（从 0 开始）和 `refresh_hash`（原始 Refresh JWT 的 SHA-256 摘要，Base64URL 无填充）。expires_at 始终由首次登录决定。轮换只更新摘要、代数和行版本，不能新建已被注销的会话。定期在登录、刷新时有界清除已过期和旧凭证版本的会话。

`auth_limit` 的 key 为 `global` 或 `ip.<来源摘要>`，value 包含窗口起点 window_start 和计数 attempts。窗口切换时复用同一键。禁止保存原始 IP。

`readLoginBlockedUntil` 按元素查询 `auth:v1:limit:<key>`。仅接受当前 UTC 分钟末尾的下一整分钟起点。未命中、格式错误、过期、过远或 Cache API 故障时调用 `readLoginLimitFresh`，后者复用 `readSettingFresh`。当前窗口全局达到 30 次或单来源达到 5 次时，只缓存 `window_start + 60`，不缓存计数和放行结果。65 秒 TTL 只负责清理，不能延长封禁。手动重置计数后，其他数据中心的旧提示可能在当前分钟内造成误拒。

登录同时检查全局和当前来源。命中有效封禁可提前返回 429。未命中仍须在验证密码前用 D1 原子申请额度，不能用读取结果直接放行或在应用层读后加一。D1 出错时停止验证。`reserveLogin` 通过同一个 D1 批次检查并递增两项额度，每批最多回收 8 条旧来源记录。`createSession` 原子淘汰旧会话，`rotateSession` 条件更新当前代，`revokeSession` 删除匹配会话。

## 5. 验收

1. 用相同 key 在两个类别写入测试记录，验证整类、单键、版本条件更新与缓存删除互不影响。检查无整表读取，未知类别和损坏值被拒绝。
2. 验证三种策略的 Cache API 命中、缺失、损坏、不可用、强制回源、写入冲突和默认值恢复。单键未命中不得覆盖整类缓存。
3. 验证认证数据不进入 probe 缓存或配置导出。另验两个会话并发刷新互不覆盖，同一会话同一代只有一次成功。
4. 运行现有存储和跨通道回归，增加旧缓存、摘要重建、历史配置冲突重算和独立调试库重建用例。

## 运维临时状态

`board_settings` 的 maintenance/clear 存放[手动清理](../api/operations.md#手动清理)的一次性确认信息。notification_metrics 和每个 notify:渠道UUID 类别分别以 accepted、failure 为键，value 为 true，revision 记录自动投递对应结果次数，updated_at 记录最近 UTC 秒。摘要按投递租约与出队或失败更新一起提交。以上内部类别不经设置 API 暴露，不用缓存。
