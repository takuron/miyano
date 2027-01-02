# MiyaNoKagami 后端周期接收、HTTP 请求与分析轮换

面向个人自部署、每台设备通常 300 秒上报一次的场景。首版沿用一个 SvelteKit Worker 和一个 D1 数据库。范围限于 Agent 周期上报接收、Board 定时 HTTP 请求、数据分析与轮换。HTTP 请求分为[服务健康探测](http-checks.md)与外部指标拉取，后者的具体来源和格式待定。Cache API 缓存加密凭证、解禁时间和全局设置。Worker 可提前拒绝超额报告，只有 D1 可以批准提交。现有接收路径不依赖调度器。[定时巡查](inspection.md)使用单个 Durable Object（DO）和 Alarm，[事件发送](notifications.md)共用调度预算。

**实现状态：接收与存储已实现。** 已实现 [D1 十一表建库](../../migrations)、业务字段转换、按设备裁决、流量累计和历史槽位写入。入口为服务端 [commitReport](../../src/lib/server/storage/reports.ts)，调用边界见[开发说明](../../README.md)。第 2 节已实现 WSS 和 HTTPS POST 接入、验签、签名 ACK 和[本地联调](../../README.md#本地上报调试)。HTTP 服务探测与固定槽覆盖已实现，外部指标拉取和独立分析轮换仍属计划，已提供[数据查询 API](../api/query.md)。

协议依据为 [v1 总览](https://github.com/takuron/miyano/blob/main/protocol/README.md)、[传输规范](https://github.com/takuron/miyano/blob/main/protocol/spec/transport.md) 第 5～9 节、[Report 封装](https://github.com/takuron/miyano/blob/main/protocol/spec/report.md) 和[字段规则](https://github.com/takuron/miyano/blob/main/protocol/spec/fields.md)。下文的表名、保留期、调度周期和部署步骤均为 Board 设计选择，不改变 v1 报文。

## 1. 模块与数据流

```text
WSS 握手 → 身份校验 → 二进制消息 ─┐
HTTPS POST → 限长读取原始请求体 ──┴→ 验签 → 严格解析 → 字段校验
                                                        ↓
                                             按设备裁决 + D1 提交
                                                        ↓
                                               签名 ACK 或错误

4 小时 Cron → 检查调度 DO 并提醒完整声明校验
DO Alarm → 按预算分派 → 设备巡查模块 → D1 状态检查与批量补点
                     → HTTP 模块 → 请求与校验 → D1 服务探测日志
                     → 分析模块 → 重算已结束的窗口 → 提交汇总与分批清理（预留）
```

| 位置（相对 kagami） | 状态 | 职责 |
|---|---|---|
| [src/worker.ts](../../src/worker.ts) | 已实现 | 优先路由 WSS 和 HTTPS POST，普通页面交给 SvelteKit |
| `src/lib/server/protocol/` | 已实现 | [路由](../../src/lib/server/protocol/router.ts)分派 [WSS](../../src/lib/server/protocol/socket.ts) 和 [HTTPS POST](../../src/lib/server/protocol/http.ts)，[共用处理](../../src/lib/server/protocol/report.ts)负责验签、解析、提交与签发 ACK |
| `src/lib/server/ingest/` | 已实现 | [字段目录](../../src/lib/server/ingest/catalog.ts)、值校验、容量计算、流量去重和候选快照生成；未另设 `src/lib/server/fields/` 目录 |
| `src/lib/server/storage/`、`migrations/` | 已实现 | 设备和凭证管理、全局设置、D1 原子配额判定、条件写入与历史槽位轮换 |
| `src/lib/server/inspection/` | 已实现 | DO 调度器和代码注册的任务模块，见[定时巡查](inspection.md) |
| `src/lib/server/analysis/` | 未实现 | 规划中的时间分桶、缺口标记、聚合和清理 |

构建与运行只依赖 `kagami/`。在仓库维护阶段将支持的字段定义和测试向量同步到面板内，记录来源修订号，仓库级检查对照协议。部署按钮复制子目录后仍能独立测试和构建。字段总表修订 10 排除 16 个只供读取的趋势 ID 后，余下的 612 个 ID 中，计划项为 71 个 Agent 字段、8 个 Board 观测项和 2 个 Board 本地统计项。按实际支持的键解释，不能用计划清单限制通用封装。

## 2. 接收顺序

1. **入口。** 从 Worker Secret 读取固定父路径，支持多段路径。精确匹配 `ws` GET Upgrade 和 `report` HTTPS POST。拒绝查询串、编码分隔符、重复或末尾斜杠，无别名、无重定向。POST 要求未压缩的 `application/octet-stream`，允许首次直接提交。声明超长立即拒绝，未知长度累计超限即停。只从包头读取 UUID 和签发时间，不依赖握手、Cookie 或连接状态。按来源防洪泛属于后续入口策略，独立于设备配额。
2. **握手与连接。** 检查三个认证头的唯一性、格式、时钟、启用状态和 `probe/v1/ws-upgrade` 签名后才升级。使用 [Workers WebSocketPair](https://developers.cloudflare.com/workers/runtime-apis/websockets/)，连接内保留握手 UUID、处理中的标记和最近一次已提交的计算状态。每条消息重新认证，UUID 不符关闭 1008，同连接并发关闭 1013 及 `rate`，前一提交可能已成功。原生 Ping/Pong 不写业务表。
3. **逐包认证。** 收齐包时记录 UTC Unix 毫秒，向下取整为 Unix 秒 r。检查总长 60～65,536 字节、版本、方向、UUID、无符号大端时间和含两端的 `[r−30, r+5]` 秒窗口。按 UUID 查当前有效密钥，用 `crypto.subtle.verify` 校验 `probe/v1/agent-report` 与原始头、原始 JSON 的拼接。禁止先解析或重新序列化。
4. **封装。** 拒绝 BOM、非法 UTF-8、未配对代理码、重复对象成员和多份 JSON。普通 `JSON.parse` 会丢失重复成员信息，需能检查原始成员和数字的解析器。严格校验四个顶层成员、整数范围、`reported_at ≤ signed_at` 和所有条目。解码后的 `k` 全局唯一，未知键也参与。允许 `status` 为 0、4、8，均可带空数组。
5. **业务。** 在值转换前丢弃未知键和 Board 专属键，不记录其原文。已知 Agent 字段先按完整字符串精确判界，再转换。计数上限为 2⁵³−1，小数最多八位。校验私网地址、容量关系和区间起点。消息按字段规则第 7 节检查解码后的单行纯文本、禁用字符、1～512 个 Unicode 标量与 2,048 字节上限。任一已知字段非法则整包拒绝，不占配额。
6. **提交与回复。** 按第 4 节提交，确认结果后以 Board 当前时间、设备 UUID 和 `probe/v1/board-ack` 签发二进制 ACK。始终回显请求的 `reported_at`。POST 成功返回 200、二进制媒体类型和 `Cache-Control: no-store`。WSS 在原连接回复。错误不带 ACK，具体映射沿用传输规范第 8 节。

**运行时边界。** [Worker 入口](../../src/worker.ts) 在适配器之前检查可见 URL。在 HTTPS 上处理升级和上报请求，精确匹配 `PROBE_PATH` 和子路径，拒绝查询串和未知升级路径。Workers [WebSocketPair](https://developers.cloudflare.com/workers/runtime-apis/websockets/) 在 `accept()` 前设置 `binaryType = 'arraybuffer'`，控制帧由运行时处理。SvelteKit 构建输出路径见 [wrangler.adapter.jsonc](../../wrangler.adapter.jsonc)。线上入口仍需核验代理和边缘 URL 规范化行为。

**对端属性。** [接入观测模块](../../src/lib/server/ingest/observations.ts)只从 Cloudflare 请求提取[允许的字段](settings.md#接入观测黑名单)。POST 在通过认证和时序检查后按本轮设置读取。WSS 验签后复用预读的 probe 配置，缺失或损坏才回源。按该配置筛选的属性绑定握手 UUID 和凭证 nonce。若边缘缓存仍是旧版本，握手可能暂存当前已禁采的属性，详见[配置时效](settings.md#接入观测黑名单)。每次提交都按当前大类和黑名单重新过滤，并与摘要、历史配置一起原子检查版本。对端属性不覆盖设备主表。

三种连接延迟不受采集大类限制，默认全部保留。黑名单中的 Agent 延迟在完成业务校验后过滤，不进入快照、摘要和历史。黑名单中的接入 RTT 不从请求或旧值补入。

**WSS 接入延迟。** 认证成功后，将有限非负的 `clientTcpRtt ?? clientQuicRtt`、握手到达时刻、UUID、凭证修订号与 nonce 暂存到连接会话，直接升级。握手不单独写入 D1。首份 `stored` 只合并匹配当前设备和凭证的观测，按原观测时刻与最新行比较，提交后清除。相同身份的 `ignored` 不消耗观测，事务失败不提前清除。连接关闭时丢弃未提交观测，重连重新测量。

**POST 接入延迟。** 请求到达时记录观测时刻，使用运行时提供的 `request.cf?.clientTcpRtt ?? request.cf?.clientQuicRtt`，只接受有限非负毫秒值。收齐请求体后另取时间检查签发窗口。只有 `stored` 才在同一批次写入新观测、快照及相应历史，不额外执行独立的 RTT 写入。发生并发冲突后重新比较观测时刻，保留较新的读数。缺少本次 RTT 时保留已有读数，禁采 RTT 时清除。

**接收缓存。** [认证模块](../../src/lib/server/protocol/auth.ts)握手时并行预读设备密文和 probe 类别缓存，WSS 和 POST 报告并行查下列三项。[后端缓存](../../src/lib/server/storage/edge-cache.ts)在 [Workers Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) 中使用独立命名空间 `kagami-backend-v1`。键只含当前请求的 origin、固定前缀和编码后的业务键，不含探针路径、请求头或原始报文。只有同一来源、同一数据中心的请求能复用结果。缓存丢失、损坏或不可用时回源，后台写失败不改变 ACK。不会为未知设备创建负缓存。

- `probe:v1:credential:<UUID>` 只缓存 D1 密文、nonce、主密钥版本和凭证修订号，TTL 900 秒。命中时在 Worker 内解封后逐包验签。握手检查 D1 启用状态、修订号和 nonce。所有获准的报告在原子更新内再次匹配身份。缓存过旧或验签失败时重新读取 D1，重新封装同一 PSK 后也可继续上报。
- `probe:v1:rate:<UUID>` 仅在 D1 获准且满额后回填绝对解禁时间 `t3 + 60000`，TTL 65 秒。验签、封装及业务校验通过后再用 Worker 当前 Unix 毫秒计算剩余时间。仅在 `1000 < 剩余毫秒 ≤ 60000` 时直接返回 `rate`。命中不更新配额、缓存或快照。剩余恰好一秒、已过期、缺失、超出窗口或格式无效时均交给 D1。时间值决定是否拒绝，TTL 只负责清理。
- `settings:v2:probe` 只缓存 probe 类别的配置行及版本，TTL 3600 秒。缺行使用代码默认值。写入摘要或历史前原子核对对应的配置修订号，冲突后绕过缓存重读并重算。管理端读配置直接访问 D1，更新时向 `saveSetting` 传入当前来源的缓存上下文，提交成功后尝试删除本地缓存。其他数据中心仍可能命中旧值，版本检查仍然有效。

[分类配置](settings.md)的 D1 回源和提交时的配置版本检查均限定 probe 类别。认证会话与登录限流不参与探针配置读取、缓存和版本比较。现有上报协议、配额及 ACK 保持不变。

**误拒边界。** 正常运行时解禁时间保持不变或推迟，滞后的旧值通常只增加 D1 请求。最后一秒留给数据库裁决，可降低 Worker 时钟落后或排队导致的误拒风险。超过容错的时钟偏差、人工重置配额或恢复旧备份仍可能触发一次或多次提前拒绝。手动清空配额后，其他数据中心可能在原窗口结束前继续拒绝。旧 PSK 命中尚未失效的密文时可能先收到 `rate`，不能借此提交或取得 ACK。

**连接内复用。** 整批提交成功后，通过 `UPDATE … RETURNING` 取回行版本、上次汇报时间、接入观测和流量计算状态。仅在同一 WSS 连接、同一 UUID 和相同凭证 nonce 下复用，断线即丢弃。每次 POST 均独立处理，未命中满额拒绝条件时从 D1 读取最新设备状态。其他连接抢先提交时，旧版本无法通过条件更新，下一轮重新读取 D1。

| 凭证已命中且无冲突时的场景 | 单份报告的 D1 往返次数 |
|---|---:|
| 直接拒绝超额提交 | 0 |
| WSS 首次存储或 POST 存储，配置未命中 | 3 |
| WSS 首次存储或 POST 存储，配置命中 | 2 |
| 同一 WSS 连接后续存储，配置命中 | 1 |

表中不计握手和缓存未命中导致的额外凭证读取。一次批量请求包含多条 SQL，[D1 用量按实际读写行数计算](https://developers.cloudflare.com/d1/platform/pricing/)。每次常规报告最多并行发出三次缓存查找，另有按需回填，应计入 [Workers 调用限制](https://developers.cloudflare.com/workers/platform/limits/)。跨数据中心、切换域名和提前淘汰都会增加 D1 读取。

旧版 [KV 按键计量](https://developers.cloudflare.com/kv/platform/pricing/)。按每台每 300 秒一次、无重试计算，每天 288 份报告，合并读取仍计 864 次键读取。若凭证每 900 秒到期即回填，每台每天约写 96 次，11 台约 1,056 次，已超过免费计划的 1,000 次写入。实际取决于上报时刻、命中率和重连情况。新版不调用 KV。容量评估应优先记录 D1 的 `rows_written`、`rows_read`，分别统计正常上报、重传和历史查询。

**D1 写入预算。** 在临时 D1 用同一设备依次提交两份相隔 300 秒的新报告，再重复第二份。逐条相加 `db.batch` 返回的 `meta.rows_written`，两次 `stored` 各写 2 行（快照、历史），获准的 `ignored` 写 1 行（滑动窗口）。按 300 秒周期，100 台每天正常写入约 57,600 行，改为 60 秒则约 288,000 行。免费计划每天 100,000 行写入，还需为重传、管理操作和同账户其他数据库预留空间。该估算基于本地样本，线上以 D1 实际统计为准。

## 3. D1 监控数据

设备、快照、历史和配置表的字段、类型、键、建表 SQL 和轮换规则以 [D1 数据库字段规范](database.md) 为准。HTTP 探测、内部事件与通知表分别见 [HTTP 健康探测](http-checks.md#d1-配置表与探测日志表)和[内部事件与通知](notifications.md)。

- `probe_devices` 以 `device_uuid` 登记设备，保存启停、展示资料、权限与巡查周期。登记时原子创建主行、空快照和凭证。注销时级联删除快照、历史及凭证。
- `probe_latest` 每台已登记设备一行，维护接收配额、当前快照、接入观测和流量进度。上报只替换 Agent 提供的当前数据，不能覆盖 Board 独立观测。
- `probe_history` 逐份保存窗口内的 stored 报告，按 `reported_at` 所在的 UTC 分钟定位，按 `(device_uuid, slot)` 循环使用每台设备的 43,200 个槽位。无指标时也可保留状态。
- [滚动巡查](inspection.md)按需读取最新收报时间。报告不写巡查进度。启用通知时仅在产生事件后异步提醒 DO。恢复收报后旧待补点不再生效。
- `board_settings` 按类别与键保存配置和状态，与设备生命周期独立。
- `probe_credentials` 按设备 UUID 保存加密凭证，启停设备只更新设备主行，轮换凭证更新凭证版本，让并发提交能核对验签时的有效凭证。禁止向日志或缓存暴露明文密钥、认证头和完整入口。

## 4. 跨实例一致性与 ACK

Agent 定期主动汇报，默认 300 秒，最短 60 秒。Board 不按自己的时钟向 Agent 索取补报。收齐时刻用于检查 `signed_at`，通过认证后即使数据库排队也不重新计算签名时间窗。D1 原子裁决时刻 t（Unix 毫秒）用于配额，`reported_at`（s）用于快照顺序与新报告间隔。可选的 `agent.sampled_at` 只描述本地采样。

| 按顺序判断 | 设备配额 | 业务变更 | 返回 |
|---|---|---|---|
| 认证、结构或业务值无效 | 不占 | 无 | 按协议拒绝 |
| 满额缓存满足提前拒绝条件 | 不占，不延长窗口 | 无 | rate |
| 同 UUID 在 `(t−60000, t]` 已有 3 次获准记录 | 不占，不延长窗口 | 无 | rate |
| s ≤ 最近已存时间 L | 占一次 | 保持快照和原收齐时间 | ignored |
| 0 < s−L < 60 秒 | 占一次 | 无 | interval |
| 无 L 或 s−L ≥ 60 秒 | 占一次 | 替换快照，提交流量进度，按槽位规则写历史 | stored |

两个限流错误用 HTTP 429、`Retry-After: 60`、`X-Probe-Error` 或 WSS 1013 和对应原因。只在 `stored` 时更新最后成功接收时间。即使声明离线，也要正常提交。握手、心跳、重复包不能证明有新数据。

**兼容性。** 限流由收齐时刻改为原子裁决时刻。并发乱序或靠近 60 秒窗口边界时，获准结果可能变化。报文、签名和 ACK 格式不变，Agent 无需更新。已有按收齐时间写入配额的试验库可在停止接收满 60 秒后清空三个过期时刻再切换。

**按版本条件写入。** 首轮优先复用连接内状态，缺失或冲突时从 D1 主库读设备及接收状态，在 TypeScript 中计算候选结果。使用 [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/) 顺序执行同一事务内的语句。不要在网络往返之间持有事务。每次提交最多尝试 4 次，保存快照时额外比对摘要和历史配置的版本。

1. 每次尝试生成独立的内部随机写入标记。首条条件 UPDATE 同时匹配设备 UUID、最新行版本、启用状态和验签所用凭证版本。在该语句内读取数据库当前 UTC Unix 毫秒 t，检查并移动三个时间字段，详见[数据库规范第 3.3 节](database.md)。不得使用 Worker 预读时间或在提交后补写计数。
2. 只有获准时才递增 revision 并写入本次标记。`ignored` 和 `interval` 同样占用一次配额。仅 `stored` 分支同时替换快照，并以 `INSERT … SELECT … WHERE` 核对本次标记和新版本后尝试写入历史。首条更新影响零行不会自动取消后续语句。
3. 首条更新未命中时，用同批状态检查区分原因。身份或版本不匹配时重读重判，凭证变化须重新认证。走 D1 裁决时，只有版本与身份匹配、时钟正常且配额已满才返回 `rate`。数据库时间早于上次获准时刻、超过冲突重试上限或提交结果未知时返回 503 或 WSS 1013 `busy`。
4. 不按收齐时间排序。即使 A 最先收齐，若 B、C、D 已在本窗口占满名额，最后裁决的 A 返回 `rate`。若仍有名额且 A 已过时，则计入一次并回 `ignored`。

### 保存区间计数

按[字段规则第 6.3 节](https://github.com/takuron/miyano/blob/main/protocol/spec/fields.md)对同一设备的六个区间计数分别去重。保存本份报告的原始区间值，同时将可确认的新增量交给本地统计逻辑。重复和迟到报告不重复计入。快照、去重进度、累计和入选的历史点在同一批次提交。

## 5. 定时 HTTP 请求

### 服务健康探测

HTTP 服务可用性检查已实现，外部指标拉取预留。按[定时巡查设计](inspection.md#http-排期与消费)，HTTP 模块自行排期并维护队列，全局调度器只按摘要和共享预算分配消费数量。Worker 无权声明自定义任务。管理员可按[出站策略](http-checks.md#4-出站请求与存储)添加公网 HTTPS 目标。空数组禁止出站。

### 独立 HTTP 数据源的候选业务表

以下仅保留外部观测与分析的候选数据结构。模块排期和队列进度存入 DO Storage，不在 D1 维护第二份到期队列。

```sql
CREATE TABLE http_points (
    source_key TEXT NOT NULL,
    slot_at INTEGER NOT NULL,
    observed_at INTEGER NOT NULL,
    values_json TEXT NOT NULL CHECK (json_valid(values_json)),
    PRIMARY KEY (source_key, slot_at)
) WITHOUT ROWID;
CREATE INDEX http_observed ON http_points(source_key, observed_at);

CREATE TABLE hourly_rollups (
    source_key TEXT NOT NULL,
    hour_start INTEGER NOT NULL,
    sample_count INTEGER NOT NULL,
    stats_json TEXT NOT NULL CHECK (json_valid(stats_json)),
    PRIMARY KEY (source_key, hour_start)
) WITHOUT ROWID;

CREATE TABLE dirty_hours (
    source_key TEXT NOT NULL,
    hour_start INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (source_key, hour_start)
) WITHOUT ROWID;
```

`source_key` 仅使用内部别名。凭证由业务模块从 Worker Secret 取用，不进入任务声明、观测表或日志。移除数据源时撤销对应排期及待办，并清理该来源的待分析记录与历史。

### 执行规则（服务健康探测已实现，外部指标拉取未实现）

1. **分派。** 服务检查由 [HTTP 模块](http-checks.md#3-调度接入)按轮号和可从 DO SQLite 恢复的相位错峰，每轮按获批数量执行一批；并发上限 3，按[全局阈值](settings.md#http-探测阈值)判定降级和超时，风格 0 只读响应头。外部指标拉取（未实现）在入队时推进下一期限。
2. **请求。** 只允许管理员预置的支持幂等读取的 HTTPS GET 地址。固定域名、端口和路径。服务检查只访问无凭证端点；外部指标拉取（未实现）所需凭证从 Worker Secret 按别名读取。禁用自动重定向，禁止从 Agent 指标拼接请求目标。每个来源定义响应类型、字节上限、字段映射、单位和值域。外部指标拉取首版只接受预先约定的数值型 JSON 数据，限制解码后字节数，不保存原始响应。没有配置时不发出任何请求。
3. **外部指标成功（未实现）。** 外部指标按计划槽位 `slot_at` 去重，实际收齐时间 `observed_at` 用于分析。业务模块在 D1 提交时再次校验目标版本，写入观测点与待分析小时，防止失效目标或旧结果覆盖新数据。DO 收到成功结果后按执行代次确认消费。D1 已提交而 DO 未确认时可重复请求，同一来源和槽位只留一个观测点。
4. **服务检查（已实现）。** 按[健康判定顺序](http-checks.md#2-判定顺序)记录 0 超时、4 降级或 8 健康。成功写入[探测日志](http-checks.md#d1-配置表与探测日志表)即可确认消费。
5. **外部指标拉取失败（未实现）。** 超时、429、5xx 按指数退避并尊重 Retry-After，认证或格式错误暂停该来源待修正。只记分类错误码和连续失败数，不写模拟零值，不刷新成功时间。错过多个槽位时只拉一次当前数据。单个失败来源不阻塞其他设备或 Agent ACK。

外部数据源没有设备 PSK 身份，不参与 Report 配额、设备状态、流量去重或 ACK。即使与某台设备关联，也不得覆盖 Agent 字段。

## 6. 数据分析与轮换

**设备流量。** Kagami 为上传和下载各维护一个累计字节数。按方向去重累计。按方案 A，每份历史快照只保存本次可统计方向的累计及连续段标记。未提供或无法确定增量时保留内部累计，省略该方向的快照与历史累计键，不事后补写。仅在两个端点都有值且连续段一致时相减，端点缺项则该方向不可用。原始区间值、累计值和速率分别处理。字段映射、去重示例和缺口判定见[数据库规范第 3.4、5.3 节](database.md)。

**其他设备指标。** 内存、磁盘和 Swap 按容量规则区分未提供、不可用和零值。历史按 UTC 分钟分段，保留当前及之前 43,199 段。设备自行决定起报时刻与周期，未上报的分钟可留空。[状态补点](inspection.md)只写状态，不填造资源指标。过期行随同槽新报告覆盖，当前没有每日清理。

**独立 HTTP 数据源（未实现）。** 仅针对外部数值指标，服务健康探测使用独立的[环形日志与统计](http-checks.md#30-天保留与容量)。如启用第 5 节的拉取方案，按 `observed_at` 标记待处理的 UTC 小时。领取任务后读取 `dirty_hours.revision` 和该小时的观测点，按来源及单位分别计算有效样本数、最小值、最大值和总和。用版本条件约束整小时覆盖及待处理记录删除。并发新增时保留待处理标记，重算不得重复累加。建议明细保留 7 天、小时汇总保留 90 天，按来源分批清理已完成的窗口。

**设备容量估算。** 每台设备每天最多保留 1,440 个分钟点，20 台设备最多占 864,000 个历史槽位。设备每分钟汇报一次时，20 台每天最多产生 28,800 次按周期触发的新快照更新和 28,800 次历史写入。按默认 300 秒周期，两者各为 5,760 次。另计重传、独立观测、索引和外部任务。对照 [D1 定价](https://developers.cloudflare.com/d1/platform/pricing/) 和[单库限制](https://developers.cloudflare.com/d1/platform/limits/)，实施时用实际写入行数和库体积复核。

## 7. 实施顺序与验收

| 阶段 | 交付及验收 |
|---|---|
| 1. 接收 | D1 迁移、设备测试凭证、POST 与 WSS 共用处理器。复算传输规范第 9 节的握手和 117/102/117/103 字节向量。覆盖签发窗口 −30/+5、重复成员、空数组清除旧值、59/60 秒边界、0/15/30/45/60 秒裁决配额、收齐与裁决顺序相反、同毫秒竞争、跨通道同包并发仅写一次、凭证变更和事务失败。 |
| 2. 定时巡查 | 按[巡查验收](inspection.md#6-预算测量与验收)验证动态 Alarm、保底 Cron、声明同步、健康度与补点。HTTP 模块与通知消费者已启用；用模拟来源验证同槽位重复触发、超时、重定向、超限、退避、旧任务迟到、无配置零请求。 |
| 3. 分析轮换 | 固定 UTC 时钟，验证分钟分段、槽位复用、方案 A 的端点缺项和实测零值、重叠流量区间、重复执行、计算中插入新点、崩溃恢复、过期清理与多来源公平性。测算实际读写行数。 |

实现时在 `kagami/` 同步绑定类型和配置，使用本地 D1 应用迁移。执行 `pnpm check`、`pnpm build`、`pnpm run deploy:check`，在 `pnpm preview` 验证收包与定时任务，再单独检出面板目录验证构建。现阶段通过 `pnpm test` 验证协议向量、HTTP 探测、通知、缓存和 D1 写入，通过 `pnpm debug:check` 验证本机 TLS 下的 WSS、POST、跨通道重传、并发去重和限流，在隔离的本地 Worker 中使用 `pnpm preview --test-scheduled` 测试 Cron。[HTTP 探测测试](../../tests/http-checks.test.mjs)使用模拟目标。
