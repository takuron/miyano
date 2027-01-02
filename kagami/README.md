# MiyaNoKagami

MiyaNoKagami 是 [miyano](https://github.com/takuron/miyano) 的监控面板。SvelteKit 在 Cloudflare Workers 上处理服务端渲染和动态请求，Workers Static Assets 提供静态文件。当前后端支持 WSS 和 HTTPS POST 上报，两种通道共用逐包验签、限流、D1 写入和签名 ACK。已实现[机器公开权限](docs/backend/display.md)和[数据查询 API](docs/api/query.md)，支持可选管理员 JWT 的全量和分页列表、详情、字段权限、最近历史、趋势与状态点图查询。登录、管理和展示页面尚未实现。完整文档分类与状态见[文档入口](docs/README.md)。

[后端实现与设计](docs/backend/ingestion.md)说明周期上报接收、缓存、流量累计、定时 HTTP 请求和数据分析轮换，以及验收计划。设备快照、历史流量差分、加密凭证和全局配置的字段与建表 SQL 见 [D1 数据库字段规范](docs/backend/database.md)。

## 后台运行与维护

管理员用 `GET /api/v1/admin/devices?style=0` 查看精简列表，再查[接入诊断](docs/api/device-admin.md#接入诊断)。[区间查询](docs/api/query.md#区间统计与流量)支持统计和流量，见[展示契约](docs/guide/presentation.md)。`GET /api/v1/admin/system/health` 查看部署状态，`GET /api/v1/admin/notifications/health` 查看通知积压。

[手动清理](docs/api/operations.md#手动清理)要求管理员二次确认，支持只清历史和全部重置。全库重置会删除凭证和配置并使会话失效。操作前请备份，另见[稳定版升级方案](docs/guide/upgrades.md)。本轮接口无需新增数据库迁移。

## 事件通知

[通知管理 API](docs/api/notifications.md)支持 Cloudflare 邮件和 Telegram Bot，无需单独创建 Queue。登录后访问 `GET /api/v1/admin/notifications/events` 查看机器、HTTP 状态变化和新公告。**开发库需先备份并重建**，通知表、基线和触发器直接合入[初始建表](migrations/0001_board.sql)，已执行旧版 0001 的库不会自动更新。见[重建说明](docs/backend/database.md#82-分类配置与本地重建)。

1. 只记录事件无需通知密钥。发送时用 `openssl rand -base64 32` 生成独立主密钥，作为 Worker Secret `NOTIFICATION_MASTER_KEY_V1` 注入，单独备份。不得复用 PSK 主密钥或 JWT 密钥。丢失后需要重填渠道凭证。
2. 通过管理员 API 建立渠道并执行测试，再为目标 UUID 订阅[事件编号](docs/backend/notifications.md#2-事件目录与记录)。每个渠道独立提交 Token，D1 加密保存。订阅 107 会向该渠道发送原始公告。
3. 内部事件共用 32,768 个槽位，写满后只在新事件写入时覆盖旧事件。渠道接受后立即删除对应待发记录，保留事件。事件被覆盖时，其尚未完成的投递也会丢弃。故障只按日志变化通知，短期缺报可能不产生事件，无持续提醒。

## 查询设备

认证和查询只使用 HTTPS 下的 `/api/v1/*` 路径。没有管理员凭证时可读取允许公开的内容。传入有效管理员 Access Cookie 或 Bearer 后按请求字段返回完整结果，无效凭证返回错误。私有及非列表公开设备不会出现在访客列表中。管理员可通过[单机管理 API](docs/api/device-admin.md)设置公开范围。

```sh
curl 'https://board.example/api/v1/devices?page=1&page_size=20&style=0'
curl 'https://board.example/api/v1/devices/00000000-0000-4000-8000-000000000001/fields'
curl 'https://board.example/api/v1/devices/00000000-0000-4000-8000-000000000001/trends?range=24h&points=288&fields=cpu.used_pct.trend'
```

[数值趋势](docs/api/query.md#71-参考时间与取样)改为从每个完整区间随机选取最多三份不同报告，按字段取中位数。查询参数和响应结构不变，曲线数值可能与之前靠近中点的观测不同。最近历史允许命中仅含状态的巡查补点，状态点图保留区间内最严重的历史状态。

趋势和状态点图在服务端把显式或默认的 `end` 向下对齐到 UTC 网格，返回对齐后的起止时间及各区间中点。例如请求 24 小时 288 点时，12:04:59 和 12:00:01 的截止时间都会对齐到 12:00:00。前端按返回的时间轴绘制即可。两种查询通过 [Workers Cache API](docs/api/query.md#72-区间缓存) 在同一数据中心复用曲线，每次请求仍实时鉴权。补点后按设备历史修订号更新缓存。

可用 [本地 HTTPS Worker](#本地上报调试) 替换示例主机，以 `pnpm test` 验证临时 D1 上的权限与采样行为。管理页面尚未实现。

## HTTP 健康探测

[探测 API](docs/api/http-checks.md)独立于设备上报。目标默认为私有，访客只能列出列表公开的服务。管理员可查看所有目标和原始日志。每条记录保存真实发起秒。每个目标固定 43,201 个分钟槽，按需占用，循环覆盖。只查询最近 30 天，不定时清理。界面尚未实现。

1. 使用包含 `http_checks` 和 `http_check_logs` 的[初始迁移](migrations/0001_board.sql)。已有旧版开发库需先[备份并重建](docs/backend/database.md#82-分类配置与本地重建)。
2. 新部署模板已将 Worker 变量 `HTTP_CHECK_ALLOWED_URLS` 设为 `public`，管理员可以直接添加公网 HTTPS 目标，无需逐一配置许可。只登记自己信任、无凭证、允许重复 GET 的固定健康检查地址。不要向公开模板提交实际地址。地址比对不固定 DNS 解析结果，无法隔离内网的环境请保持空数组。
3. 使用管理员身份向 `POST /api/v1/admin/http-checks` 提交[示例配置](docs/api/http-checks.md#3-管理接口)。周期最少 60 秒，按全局调度周期就近舍入到整轮，半轮向上。例如默认 60 秒一轮时，90 秒按 2 轮调度。实际发起受预算与主机冷却约束。目标站可按固定标识 `MiyaNoKagami-HTTP-Probe/1.0` 拒绝请求。详见[调度与存储](docs/backend/http-checks.md)。

HTTP 排期和设备巡查在实例内存中复用时钟，重启后从调度 DO 自带的 SQLite 分页恢复。缓存失效或四小时复核时从 D1 重建。HTTP 重排只检查最近两个调度周期的执行记录。已有 HTTP 探测表无需迁移。公开页面和管理员使用相同的[展示缓存](docs/backend/http-checks.md#展示缓存)，新探测结果可能延迟显示。最近点最多缓存 60 秒，统计最多 300 秒，散点按跨度最多 60、300 或 1800 秒。权限、管理配置和原始日志实时读取。

[全局阈值](docs/backend/settings.md#http-探测阈值)使用 `board_settings` 的 `http_check` 分类。默认达到 500 ms 降级，达到 5,000 ms 超时。两项均按毫秒设置，下一批生效。

**升级前核对出站权限。** 旧模板默认 `[]`，使用新模板部署会切换到 `public`，此前因名单限制而未执行的启用目标可能恢复探测。需要继续禁止出站或保留限制时，请在部署配置中保留 `[]` 或原有 JSON 数组。变量缺失或无效时关闭出站。通过 `GET /api/v1/admin/settings/readonly/http_check_url_policy` 可查看实际模式。普通探针上报不依赖此变量。

如需限制为指定完整 URL，本地 `.dev.vars` 的许可配置示例如下。请用自己控制的公网只读地址替换占位值，重启本地 Worker 后生效。

```dotenv
HTTP_CHECK_ALLOWED_URLS='["https://search.example.com/health"]'
```

访客请求示例，使用列表返回的 UUID 替换示例值。

```http
GET /api/v1/http-checks?page=1
GET /api/v1/http-checks/00000000-0000-4000-8000-000000000001/status-dots?range=24h&points=96
GET /api/v1/http-checks/00000000-0000-4000-8000-000000000001/stats?range=7d
```

## 管理员认证 API

[HTTP API v1](docs/api/http.md) 定义独立于 SSR 的登录、刷新、当前身份与注销接口。[管理员认证](docs/api/authentication.md) 说明一小时登录、固定七天免登录、JWT 派生与紧急撤销。支持 Cookie 和 Bearer 两种模式，登录页面尚未实现。缺少管理员配置时认证返回 503，探针独立工作。[分类配置](docs/backend/settings.md)已启用，早于分类配置结构的本地开发库需按[重建说明](docs/backend/database.md#82-分类配置与本地重建)重新建库。

管理员自设密码，按 PHC 记录中的参数验证 PBKDF2-HMAC-SHA256。默认生成 10,000 次迭代以兼顾免费套餐 CPU 预算。**强烈建议付费用户或未来 Workers 配额提高后的部署者提高迭代次数**，详见[迭代次数与升级](docs/api/authentication.md#迭代次数与升级)。

**升级前检查 `PROBE_PATH`。** Worker 保留 `/api` 及其子路径。若旧探针入口占用该路径，先迁移入口并同步 Agent。认证本身复用分类版 `board_settings`。旧开发库的设备表变更见下文。

在本机安全终端执行下列命令，密码由工具交互读取且不回显。将输出分别保存为完整的 `ADMIN_PASSWORD_PHC` 和独立的 `ADMIN_JWT_SECRET`。不要把输出写入构建日志或提交到仓库。

```sh
pnpm admin:password
openssl rand -base64 32
```

在 Workers Secrets 中同时设置这两项和 `ADMIN_USERNAME`（1～128 个 UTF-8 字节），应用已有 D1 迁移。可用 `pnpm admin:password 50000` 指定更高的迭代次数，先验证目标运行时的支持和 CPU 预算。替换任意一项后须重新登录。

本地只用测试凭证，写入被忽略的 `.dev.vars`，PHC 用单引号包裹以保留美元符号。执行 `pnpm db:migrate` 和 `pnpm preview --local-protocol https`，或使用下方隔离的 TLS 调试环境。按[请求示例](docs/api/http.md#21-登录)向 `POST /api/v1/auth/login` 提交 JSON。同源浏览器使用默认 Cookie 模式，独立客户端可指定 `"mode":"bearer"`。调用 `GET /api/v1/auth/me` 验证身份。仅勾选免登录时可用 `POST /api/v1/auth/refresh` 轮换凭证，退出时调用 `POST /api/v1/auth/logout`。Cookie 模式的两个 POST 都发送 `{}` 和同源 Origin。

## 单机管理 API

先按上节登录，所有[单机管理请求](docs/api/device-admin.md)均须有效的管理员 Access JWT。登记和轮换还需配置 `PSK_MASTER_KEY_V1`。巡查只影响面板的历史状态点，探针协议不变。

1. 向 `POST /api/v1/admin/devices` 提交[初始配置](docs/api/device-admin.md#21-登记机器)。必填 UUID、PSK、名称、是否接收和可见性。各 Board 使用相同设备 UUID 和独立 PSK。凭证只写不读。
2. 用 `GET /api/v1/admin/devices/{uuid}` 读取配置。查看私有机器的监控数据时，用相同凭证请求 `GET /api/v1/devices/{uuid}`。
3. 向该管理路径下的 `/update`、`/rotate-psk` 或 `/delete` 发送 POST，携带最新的 `revision` 和 `credential_tag`。遇到版本冲突先重读，避免覆盖另一客户端的修改。

停收保留现有数据及公开范围。需要同时隐藏时提交 `enabled=false` 和 `visibility=0`。删除需额外确认 UUID，会永久清除凭证、快照和历史。管理页面尚未实现。

## 本地开发

以下命令在 `package.json` 所在目录运行。使用 Node.js 24 或 26 和 pnpm 12，首次安装执行 `pnpm install --frozen-lockfile`。

| 命令 | 用途 |
|---|---|
| `pnpm db:migrate` | 向本地 DB 应用待执行的 [D1 迁移](migrations)，新建开发库时先运行一次 |
| `pnpm test` | 复算[协议向量](tests/protocol.test.mjs)，使用 Wrangler 的临时 D1 运行认证、查询、单机管理、存储、分类配置、调度、巡查、HTTP 探测、通知与跨通道等[隔离测试](tests)，不读取开发库或远程绑定 |
| `pnpm dev` | Vite 热更新，默认地址为 http://localhost:5173 。仅提供页面预览 |
| `pnpm check` | 检查 TypeScript 和 Svelte 组件 |
| `pnpm build` | 通过 Cloudflare 适配器生成 Worker 入口和静态文件 |
| `pnpm preview` | 执行 `wrangler dev --local`，自动构建并在本地 Workers 运行时预览，默认地址为 http://localhost:8787 |
| `pnpm run deploy:check` | 构建并用 Wrangler 预演打包，检查资源和绑定，不上传 |
| `pnpm run deploy` | 将 Worker 和静态文件发布至当前登录的 Cloudflare 账户 |

[wrangler.jsonc](wrangler.jsonc) 的 `build.command` 负责调用 `pnpm run build`。预览和部署都可以从干净的检出目录开始，无需提交 `.svelte-kit/`。主入口为 [src/worker.ts](src/worker.ts)。[适配器专用配置](wrangler.adapter.jsonc) 将 SvelteKit 生成文件写入 `.svelte-kit/cloudflare/_worker.js`，主配置用别名 `kagami-adapter` 引入它。两份配置必须分开，避免适配器覆盖手写入口。

## 本地上报调试

使用 Node.js 24 或 26、pnpm 12 和支持 `-addext` 的 OpenSSL。在 `kagami/` 运行以下命令。此流程只绑定本机回环地址，使用 `.local-debug/state/` 的 D1。它与普通 `pnpm dev`、`pnpm preview` 的数据库相互隔离。

```sh
pnpm debug:init
pnpm debug:seed
pnpm debug:serve
```

另开终端，在同一目录执行 `pnpm debug:send`（WSS）或 `pnpm debug:post`（HTTPS POST）。两者使用同一设备，各生成一份包含 CPU、健康状态及双向流量的模拟报告，验证证书、ACK 签名、UUID 和汇报时间。连续两份新报告应至少相隔 60 秒。

执行 `pnpm debug:check` 可用独立的临时设备检查拒绝路径、原生 Ping/Pong、POST 首报、双向重传、并发去重和跨通道限流，结束后自动注销这些设备。

| 文件或命令 | 用途 |
|---|---|
| `.dev.vars` | 本机 Worker 使用的入口父路径及 PSK 加密主密钥。初始化只补缺失项 |
| `.local-debug/agent.json` | 调试客户端的 HTTPS 父链接、UUID 和设备 PSK。WSS 使用相同父路径，协议改为 wss 并追加 `ws`。POST 保持 HTTPS 并追加 `report` |
| `.local-debug/cert.pem`、`key.pem` | 90 天本机自签证书与私钥。调试客户端只在该连接信任此证书。到期后移走这两个文件再初始化 |
| `pnpm debug:seed` | 迁移隔离库并登记设备，重复运行会核对凭证，保留已有数据 |
| `pnpm debug:clear` | 停服后核对本机测试凭证并注销调试设备，级联清除快照和历史，保留本地参数与证书 |

调试文件已被 Git 忽略。禁止复制到静态目录、提交仓库、贴入日志或用于线上部署。若主动轮换本机路径，需同步调试客户端的父链接。服务端主密钥不能发送给 Agent。普通 HTTP 预览和 Vite 开发服务器不用于探针联调。

## 设备主表与巡查周期

`probe_devices` 保存设备登记信息、是否接收上报、展示资料、权限和巡查设置。登记时同步创建空快照和凭证。内部登记工具默认启用接收、私有展示、继承全局策略，管理 API 在登记时显式指定接收和可见性。公开前须设置展示名称。禁用保留数据，注销主行会级联清除快照、历史和凭证。公开过滤已启用，管理界面尚未实现。

**初始化**

1. [初始建表](migrations/0001_board.sql)直接创建十一张业务表并包含巡查字段。普通本地库执行 `pnpm db:migrate`，隔离调试库执行 `pnpm debug:seed`。旧开发库若缺少通知表、日志基线或事件触发器，见[本地重建说明](docs/backend/database.md#82-分类配置与本地重建)。
2. 先迁移目标 D1，再切换 Worker。自定义部署配置同步[模板](wrangler.jsonc)中的 `SCHEDULER` 绑定、SQLite 类迁移和 `0 */4 * * *` Cron。无需新增密钥或修改 Suzu。测试与离线脚本使用[独立 D1 配置](wrangler.storage.jsonc)。
3. 管理 API 登记、删除、切换启停或修改巡查规则时按设备提醒调度器，后端保存调度配置也会通知。已有设备的部署也可等待下一次 UTC 四小时整点检查自动启动。用管理员 Access JWT 调用[调度健康度接口](docs/api/scheduler.md)，首次初始化前返回 `unknown`。读取接口不会启动任务。

```sh
curl -H "Authorization: Bearer ${ACCESS_TOKEN}" 'https://board.example/api/v1/admin/scheduler/health'
```

[调度 DO](docs/backend/inspection.md)按最近期限设置 Alarm。基础时间格 `scheduler.tick_s` 默认 60 秒。平时只复查到期或配置有变化的设备，没有到期工作时跳过空轮。DO 先保存巡查进度和先入先出的补点队列，再按预算消费。队列最多容纳 542 项，每格最多处理 30 项，写入失败独立重试。队列满时轮换设备顺序，未入队的点在下一格复查。时钟或队列丢失时，从 D1 最新收报和每台设备至多两个候选历史槽恢复。旧时钟页首次使用时自动重建，无需新增绑定或迁移。

每格的 100 点由所有任务共享。固定巡查每次 5 点，补点启动 3 点，每开始 10 项再加 2 点，空队列不扣费。[管理员健康度](docs/api/scheduler.md)分开显示固定任务和队列积压，新增 `recent.lease_deferred` 记录剩余租约不足而暂缓的 HTTP 请求数，原有预算预测字段返回 null。HTTP 排期每次 3 点，探测每项 8 点。通知匹配每批 3 点，发送每项 8 点，每轮最多 3 项，与 HTTP 探测合计最多 4 项。

设备期望汇报周期 P 默认 300 秒，离线周期数 X 默认 3。[实时状态](docs/api/query.md#展示状态与巡查)满 2P 降级、满 XP 离线。[历史补点](docs/backend/inspection.md#补点规则方案-a)以最后收到的有效报告为基准，保留最近一期给真实报告，只尝试为此前两个周期补写降级或离线状态。恢复后放弃旧缺口。漏跑、队列过载或设备恢复都可能留下空格。补点不改变最后汇报时间，历史点不再保证对应一份报告。

## 分钟历史

每台设备按 UTC 分钟循环使用 43,200 个槽位（0～43,199），历史窗口包含当前分钟及之前 43,199 分钟。Agent 可从任意秒开始，按任意至少 60 秒的周期上报。通过认证、校验和配额检查后，Board 按 `reported_at` 的实际秒差裁决，窗口内每份 `stored` 报告均保留一个历史点。默认 300 秒的周期无需调整。当前不定时清理，过期行在同槽覆盖或设备注销时移除。

分钟历史与设备主表共用初始 SQL，无需再执行单独的历史升级脚本。v1 协议与 Agent 配置保持不变。

## 存储与绑定

**从 KV 版本升级。** 保留现有 D1 绑定和 Secrets，从自有 Wrangler 配置移除 `CACHE` 对应的 `kv_namespaces` 项。无需搬运缓存、重建数据库、重新登录或修改 Agent。确认旧版本不再接收请求并且无需回滚后，再考虑清理旧命名空间。移除绑定不会删除其中的数据。

[后端缓存](src/lib/server/storage/edge-cache.ts)使用 Workers Cache API，按请求来源和数据中心隔离，无需资源绑定。设备凭证只缓存密文封装，探针配置和满额提示可丢弃。缓存不可用时回源 D1。管理员会话每次验签后都查 D1，注销后后续鉴权不再依赖旧缓存。曲线使用单独的命名缓存。详见[接收成本与一致性](docs/backend/ingestion.md)。

Vite 开发页面不注入后端绑定。Wrangler 预览直接运行 Worker，使用 `.wrangler/state/` 下的本地 D1，重启后数据保留。线上数据与本地数据独立。旧版 Pages 配置曾使用占位 ID，切换后 Wrangler 可能为本地绑定使用新的存储空间。

| 绑定 | 用途 |
|---|---|
| `DB` | D1，保存最新快照、历史点、加密凭证、配置、管理员会话、限流和 HTTP 探测日志 |
| `HTTP_CHECK_ALLOWED_URLS` | 后端变量，模板默认 `public`，可设完整 HTTPS 地址 JSON 数组字符串限制目标，`[]` 禁用 |
| `PROBE_PATH` | Worker Secret，带前导斜杠的随机父路径。每段仅用英文字母、数字、下划线或短横线。初始化使用 24 个随机字节的无填充 Base64URL |
| `NOTIFICATION_MASTER_KEY_V1` | 可选独立通知主密钥，用于封装 D1 中的渠道凭证，见[事件通知](#事件通知) |
| `PSK_MASTER_KEY_V1` | Worker Secret，版本 1 的 AES-256-GCM 主密钥，32 个随机字节的规范 Base64，包含末尾 `=` 且填充位为零。本地调试脚本使用相同校验 |
| `ADMIN_USERNAME` | 管理员用户名 |
| `ADMIN_PASSWORD_PHC` | 管理员 PBKDF2-HMAC-SHA256 密码记录 |
| `ADMIN_JWT_SECRET` | 独立随机的 32 字节 JWT 根密钥，标准 Base64 |
| `SCHEDULER` | SQLite Durable Object，保存声明、调度进度与下一次 Alarm |
| `ASSETS` | Workers 静态资源绑定，由适配器处理 |

[平台绑定](src/app.d.ts)由 Worker 后端使用。遵守 [SSR 访问边界](docs/api/http.md#11-ssr-访问边界)，页面只能通过与 HTTP API 等价的内部函数获取数据，禁止直接访问任何后端数据源。浏览器用 HttpOnly Cookie 保存 JWT。SSR 只在请求到达时读取已授权的数据并生成 HTML，每次读取都由 API 独立鉴权。登录、刷新、注销和设备写操作由浏览器显式提交同源 JSON POST。

开发密钥可放在 Git 忽略的 `.dev.vars` 中。

### 后端收集与存储

仅在后端业务模块使用 [storage](src/lib/server/storage/index.ts)。调用方传入 D1 绑定。登记设备时调用 `registerDevice(db, uuid, psk, master)`，其中 UUID 为规范小写文本，PSK 和主密钥均已解码为 32 字节，`master` 包含 `version` 和 `bytes`。目前只加载版本 1 的主密钥。测试每次生成独立的临时密钥。

[共用接收层](src/lib/server/protocol/report.ts)通过 [authenticate](src/lib/server/protocol/auth.ts) 获取不可导出的 HMAC 密钥和凭证版本，完成原始包验签、严格 JSON 解析、封装与时间窗检查。下面展示这些步骤完成后 WSS 的内部调用。收齐时间由 Board 记录，`data` 保留原始字符串键值。

```ts
import { commitReport, type ReportSession } from '$lib/server/storage';

// 每条 WSS 连接创建一次，不跨连接共享。
const session: ReportSession = {};

const decision = await commitReport(db, uuid, credential.revision, {
    reported_at: report.reported_at,
    received_ms: receivedMs,
    status: report.status,
    data: report.data
}, credential, session);
```

`commitReport` 先校验业务值，再按设备裁决。只有 `stored` 和 `ignored` 可以签发成功 ACK。`interval` 和 `rate` 表示最小间隔和滚动配额限制，`unauthorized` 要求重新检查身份，`busy` 表示暂时无法裁决。无效业务值抛出 `InvalidReport`，数据库异常或提交结果不明时按 `busy` 处理。

WSS 握手不再单独写入 D1。原先调用 `recordEdge` 的服务端代码请改用 [握手处理器](src/lib/server/protocol/socket.ts) 的 `session.pending`，保留原始握手时间、RTT 和凭证标识。连接首次 `stored` 时合并较新的观测。只建连或仅重传旧报告后断开不会刷新 RTT。握手观测合并本身无需迁移。

POST 通过第五个参数的 `observe` 按采集配置提取请求属性，省略连接会话，只在 `stored` 时随快照提交。WSS 通过 `session.peer` 复用握手取得的对端属性。

[接收缓存](docs/backend/ingestion.md)在完成验签和业务校验后生效。满额缓存的剩余时间超过 1 秒且不超过 60 秒时直接拒绝。时钟偏差或人为重置配额时仍有误拒可能。凭证和配置命中且无冲突时，POST 正常存储需一次 D1 状态读取和一次批量提交。WSS 还可复用连接内状态，省去状态读取。所有获准提交仍由 D1 原子检查。接收缓存本身无需迁移。

设备维护使用 `rotateCredential`、`setDeviceEnabled`、`deleteDevice`，注销会级联删除凭证与历史。

### 接入观测与采集黑名单

Board 默认不补齐任何大类，仅独立观测 `edge.rtt_ms`。Agent 上报的 `agent.heartbeat_rtt_ms` 和 `response_ms` 默认保留。三项延迟只能通过字段黑名单逐项禁用。无需迁移 D1 或修改 Agent。

在 `board_settings` 的 `probe` 类别下配置两个 JSON 数组，均默认为 `[]`。仅设置黑名单不会开启任何采集大类。

| 键 | 可选内容 |
|---|---|
| `collection_categories` | `platform` 开启国家、地区、城市、ASN、自治系统名称，`net` 开启公网 IPv4 和 IPv6 |
| `collection_blacklist` | [字段完整 ID](docs/backend/settings.md#接入观测黑名单)，优先于已开启的大类和默认延迟 |

启用 `platform` 后默认展示模板可公开国家代码，全部模板会公开所有已采集的新字段。启用前请检查[公开策略](docs/backend/display.md)。

**WSS 握手复用本地采集配置缓存，TTL 为 3600 秒。** 收紧策略后，命中旧配置的新连接仍可能提取 IP 等对端属性，暂存至连接关闭。每份报告入库前按 D1 当前策略重新过滤，已禁采的字段不会写入新快照或历史。开启新属性后，需要在配置刷新后重连才能取得握手时未采集的属性。

以下后端示例先屏蔽城市和接入延迟，再开启 `platform`，保留其余配置。新设置从下一次成功存储生效。

```ts
import { readSettingFresh, saveSetting } from '$lib/server/storage';

const blocked = await readSettingFresh(env.DB, 'probe', 'collection_blacklist');
const ids = [...new Set([...blocked.value, 'location.city', 'edge.rtt_ms'])];
if (await saveSetting(env, 'probe', 'collection_blacklist', ids, blocked.revision)) {
    const groups = await readSettingFresh(env.DB, 'probe', 'collection_categories');
    const enabled = [...new Set([...groups.value, 'platform'])];
    const saved = await saveSetting(env, 'probe', 'collection_categories', enabled, groups.revision);
}
```

旧版 Board 会拒绝未知的 probe 配置键。请先升级所有收包实例，再写入新键。回滚旧版前需移除旧版不支持的配置行并等待旧缓存过期或清除缓存。

### 面板设置 API

[全局配置表](docs/guide/config.md)列出每项设置的默认值、作用、约束、生效时间和修改方法。

使用管理员 Access JWT 访问[面板设置 API](docs/api/settings.md)。例如读取 `GET /api/v1/admin/settings?include_readonly=true` 查看四类配置和只读信息，或用 `GET /api/v1/admin/settings/readonly/admin_username` 单独读取管理员用户名。管理员在探针可访问的域名下单独请求 `GET /api/v1/admin/settings/readonly/probe_base_url`，将 `data.value` 填入 Suzu 的 `base_url`。返回 null 时先配置有效的 `PROBE_PATH`。汇报地址不会随整组配置返回，请勿分享含路径的截图或日志。查看 `GET /api/v1/admin/settings/display/templates` 获取六种模板。全局默认仍为 2，单机默认 0 继承全局。保存前可用 `POST /api/v1/admin/settings/display/preview` 核对可见字段。

**开发库变更。** 设备权限约束从 0～3 扩展至 0～6，移除未生效的全局离线超时。请[备份并重建旧开发库](docs/backend/database.md#82-分类配置与本地重建)。离线规则只在单机管理中配置。

### 分类配置读写

仅在后端调用。任意类别可整类或按键读取，默认按[类别策略](docs/backend/settings.md)使用 Cache API，省略缓存或未登记类别时直读 D1。强制读取只传 D1 绑定。认证状态仅缓存满额解禁时间，完整行和限流计数始终直接查 D1。固定配置支持 `probe`、`display`、`scheduler` 和 `http_check`，后三者直读 D1。调整基础时间格时向 `saveSetting(env, 'scheduler', 'tick_s', 60, revision)` 传入含 `SCHEDULER` 的后端环境。写入时同时限定类别、键和版本，首次插入传版本 0。保存成功后尝试删除本地缓存，返回 false 时需重新读取版本。恢复缺省值使用 `resetSetting(env, category, key, revision)`。

```ts
import { readCategory, readSetting, readCategoryFresh, readSettingFresh, saveSetting } from '$lib/server/storage';
import { edgeCache } from '$lib/server/storage/edge-cache';

const context = { DB: env.DB, cache: edgeCache(new URL(request.url).origin) };
const probe = await readCategory(context, 'probe');
const summary = await readSetting(context, 'probe', 'summary_fields');
const latest = await readCategoryFresh(env.DB, 'probe');
const current = await readSettingFresh(env.DB, 'probe', 'summary_fields');
const saved = await saveSetting(context, 'probe', 'summary_fields', ['cpu.used_pct'], current.revision);
```

见[分类配置测试](tests/settings.test.mjs)和[上报存储测试](tests/storage.test.mjs)。

## 部署到 Cloudflare Workers

### 启用 WSS 和 HTTPS POST 接收

相对于同一 HTTPS 父目录，`ws` 只接收 WSS 升级，`report` 只接收 HTTPS POST。子路径精确匹配，无查询参数或末尾斜杠。POST 可直接首报，发送一个未压缩的 `application/octet-stream` 二进制 Report（60～65,536 字节），身份和签名均取自包内。成功时返回 HTTP 200、同类型的二进制 ACK 和 `Cache-Control: no-store`。跨通道重试保留原始 JSON 和汇报时间，逐次重新签发，已提交的报告在配额允许时返回 `ignored`。

错误响应不带 ACK。HTTP 429 带 `Retry-After: 60`，`X-Probe-Error` 分别用 `interval` 和 `rate` 表示过密与超额。两种通道按 UUID 共用滚动 60 秒内的三个名额。详细处理见[接收顺序](docs/backend/ingestion.md#2-接收顺序)。

在自己的部署环境通过 [Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) 独立配置 `PROBE_PATH` 和 `PSK_MASTER_KEY_V1`，应用业务迁移并登记设备。未配置路径时不开放接收入口。路径格式非法时同样关闭入口，每个 Worker 实例首次发现时发出不含路径的告警。主密钥缺失或解密失败时拒绝请求。部署和构建不会加载调试脚本或预置测试设备。代理和访问日志应排除探针路径及认证头。

Kagami 只接受与配置精确匹配的路径，按 Worker 收到的 URL 核对原文，不解码百分号转义。若上游已将点段（含编码点段）或反斜杠规范化，Worker 无法恢复原始请求行。需要按原始字节拒绝这些别名时，请在能读取原始请求目标的入口层、规范化之前拦截。

### 复制面板到自己的账户

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/takuron/miyano/tree/main/kagami)

[官方部署按钮](https://developers.cloudflare.com/workers/platform/deploy-buttons/)要求源仓库公开，并将 `main` 分支的 `kagami/` 作为新仓库根目录。确认 Worker 名称和存储资源后部署。新仓库只包含面板，后续更新需自行同步上游变更。

### 直接关联整个 miyano 仓库

在 Workers Builds 连接 GitHub 仓库，根目录设为 `kagami`，生产分支设为 `main`。若使用按钮生成的独立仓库，根目录保持仓库根。Worker 名称应与配置文件中的 `name` 一致。部署命令使用 `pnpm exec wrangler deploy`，单独的构建命令留空，避免重复构建。

### 从本机发布

首次运行 `pnpm exec wrangler login`，确认目标账户后执行 `pnpm run deploy`。只检查构建时使用 `pnpm run deploy:check`。

### 首次部署的存储资源

创建绑定与建表分开执行。构建、预览和 `pnpm db:migrate` 均不会迁移远程库。上线写入前需另行确认目标库并应用[全部业务迁移](migrations)。

配置保留 `DB` 绑定名，省略资源 ID，使用 [Wrangler 自动创建资源](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning)。通过命令行部署时 Wrangler 可将资源 ID 写回配置文件。通过 Git 部署后应在控制台核对绑定。不要将个人账户的资源 ID 合入公共模板。

已有资源可在自己的部署副本中指定 `d1_databases[0].database_name` 和 `d1_databases[0].database_id`。绑定名保持不变，服务端无需修改。若要隔离线上测试和生产数据，给测试环境单独配置资源。

框架与构建环境参考 [Cloudflare SvelteKit 指南](https://developers.cloudflare.com/workers/framework-guides/web-apps/sveltekit/)和 [Workers Builds 版本配置](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/)。
