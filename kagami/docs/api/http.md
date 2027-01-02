# MiyaNoKagami HTTP API v1

**实现状态：已实现。** 管理员登录、刷新、身份查询和注销接口已接入；登录页面尚未实现。现有 [Worker](../../src/worker.ts) 优先分派 [API](../../src/lib/server/api/router.ts)，再处理探针与 SvelteKit 请求。认证实现见[管理员认证](authentication.md)，存储见[分类配置](../backend/settings.md)。

认证、查询、设置、HTTP 探测和通知统一使用 `/api/v1/*`，不提供无版本别名。[数据查询 API](query.md)支持机器列表、详情、可查询字段、最近历史、趋势、状态点图、可用性及区间流量。八个 GET 接口均可选传管理员 Access JWT。缺省按公开权限查询，验证成功后按请求范围返回管理员数据，验证失败时返回错误。已有认证接口的凭证要求保持不变。

[面板设置 API v1](settings.md)支持按类别和单项读取、版本条件保存与重置、只读部署信息和权限预览。

[单机管理 API v1](device-admin.md)提供精简后台列表、接入诊断、带初始配置的设备登记、单机管理参数读取与修改、密钥轮换和删除操作。管理员查看私有机器的监控数据仍使用带 Access JWT 的查询 API。

[HTTP 探测 API](http-checks.md)提供独立的公开列表、详情、散点和比率统计。管理员可读取所有可见性级别的目标，管理配置并分页查看日志。

[通知管理 API](notifications.md)提供管理员渠道配置、事件订阅、测试发送及事件和投递记录查询。

[周期任务健康度 API](scheduler.md) 提供 `GET /api/v1/admin/scheduler/health` 和请求专属的 `schedulerHealth()`。仅管理员 Access JWT 可读，返回调度计划、积压、预算及近期内存统计。

## 1. 路由与权限

- 保留 `/api` 和 `/api/*`，禁止与探针父路径重叠。升级前检查现有 `PROBE_PATH`，发生冲突时先迁移该入口并同步 Agent。让 [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/binding/#run_worker_first) 对保留路径优先执行 Worker。
- Worker 独立处理 API 和既有探针入口，其余请求交给 SvelteKit。移除页面后 API 仍能工作。API 内部的 404、405、鉴权失败和异常一律返回 JSON，不重定向到页面。
- 权限只有 `public` 和 `admin`。新业务接口默认要求有效 Access JWT，公开数据显式放行并单独筛选展示字段。Refresh JWT 仅用于刷新或注销。探针仍按原有 PSK 协议验签。
- 页面访问任何后端数据都必须通过与 HTTP API 等价的内部函数调用。SSR 不能直接调用业务层或存储层。

### 1.1 SSR 访问边界

**SSR 只负责按请求读取已授权的数据并生成 HTML。** 浏览器访问管理页面时，Worker 为这次请求创建受限的 API 客户端。SvelteKit 通过客户端读取数据、决定页面跳转并渲染结果。每次调用都由 API 后端独立裁定权限。即使布局已通过 `me()` 确认身份，后续读取私有设备的请求仍须单独通过鉴权。管理页面只在请求到达时渲染，禁止在构建时预生成静态 HTML。

**凭证归属。** 浏览器通过 HttpOnly Cookie 保存 Access JWT，勾选免登录时还保存 Refresh JWT。Worker 处理本次请求时使用浏览器随请求发送的凭证，边缘节点不为 SSR 留存 JWT 或维护另一份登录状态。API 后端验签后按会话 ID 查询 D1，核对会话是否仍然有效。D1 保存会话状态，免登录时另存刷新令牌摘要，不保存 JWT 原文。详见[管理员认证](authentication.md)。

**读写分离。** 页面渲染、加载和预取只能调用读取接口。登录、刷新、注销、面板设置和设备变更由浏览器显式向同源 HTTP API 提交 JSON POST。浏览器直接处理认证响应中的 `Set-Cookie`，随后重新请求页面。内部客户端保留的 POST 方法仅供处理显式提交，渲染过程不得调用。

每个 SSR 数据操作必须有对应的 HTTP API。先定义公开的接口契约，再提供相同语义、参数和返回类型的内部调用。缺少接口时先补 API，禁止添加仅供页面使用的特权查询。

```text
外部请求 → Worker HTTP 入口 ──────────────┐
                                        ├→ 同一 API 分派函数 → 鉴权与校验 → 业务与存储 → API 响应
页面请求 → 请求专属的内部 API 客户端 ───────┘
```

1. **只暴露受限客户端。** Worker 在服务端为每个请求绑定调用者凭证和真实来源上下文，向 SvelteKit 提供按接口定义的函数，通过 `platform.env.api` 调用。内部调用无需公网回环。页面不能指定身份、伪造来源、覆盖认证头、传入管理员标志或选择任意内部目标。不得在模块全局复用带凭证的客户端。
2. **共用完整处理链。** 内外调用进入同一分派函数，执行同样的路由、方法、参数与大小限制、来源检查、JWT 与会话验证、权限、限流、字段过滤和错误映射。公开页面只调用可公开的数据接口，对支持可选认证的查询由 Worker 绑定不带凭证的客户端。内部调用不得跳过检查，也不能凭调用发生在 Worker 内就授予管理员身份。
3. **禁止直接访问后端。** 页面、布局、组件、load、表单 action、页面端点和 SSR Hook 均不得直接或经辅助模块读取或写入 D1、KV、其他缓存、Secrets、环境绑定、进程内业务状态或任何后端数据源。禁止直接调用认证、业务、探针和存储模块。仅 API 后端持有数据访问能力。接入适配器时检查实际传入的环境对象，禁止向渲染层透传完整 `env`。同一 Worker 内的模块约束不提供独立进程隔离。
4. **页面只处理展示。** Hook 可通过 me 处理导航，不能以布局检查代替每次 API 鉴权。[SvelteKit 的加载规则](https://svelte.dev/docs/kit/load#Implications-for-authentication)允许布局和页面并行，布局也可能不重新执行。API 的 401 保持 JSON，只有页面层决定跳转。GET 不得隐式刷新 JWT。
5. **保护渲染结果。** 只允许序列化 API 已授权的展示字段。HTML、页面加载数据和水合数据均不得包含令牌、原始请求、绑定、内部客户端或存储行。管理页面及其数据响应设置 `Cache-Control: private, no-store`，禁止公共缓存。公开页面即使收到管理员 Cookie 也不得混入私有字段。

**当前接入。** Worker 向适配器只传入 ASSETS 和请求专属的 `platform.env.api`。其 `me()`、`login()`、`refresh()` 和 `logout()` 直接复用原请求的方法、头和请求体，返回与 HTTP 相同的 Response。POST 仅能在原始 JSON 提交中调用一次，调用前不要消费请求体。页面查询串不作为认证或管理写接口的参数。例如在 `/admin?tab=1` 调用 `me()` 时只核验原请求身份，直接请求 `/api/v1/auth/me?tab=1` 仍返回 400。原生表单编码不符合 JSON 请求体要求。

设备查询使用同一客户端的 `devices(params)`、`device(uuid, params)`、`fields(uuid)`、`history(uuid, params)`、`trends(uuid, params)`、`statusDots(uuid, params)`、`deviceStats(uuid, params)` 和 `deviceTraffic(uuid, params)`。参数名与 HTTP 查询串一致。[单机管理客户端](device-admin.md#请求边界)提供独立的配置读取和写操作。查询客户端仅在 `/admin` 和 `/admin/` 下的页面保留原请求凭证，其他页面的查询去除 Cookie 和 Authorization。路径不能代替鉴权。Vite 页面开发模式不提供此客户端。首页已移除绑定自检，后端由[隔离测试](../../tests/auth.test.mjs)验证。

**验收。** 对同一接口分别通过 HTTP 和内部函数提交匿名、有效、过期、已撤销、跨源及非法参数请求，对照相同缓存状态下的结果、错误码、可见字段与副作用。覆盖直接访问子页面、并行加载、预加载及不同请求间身份隔离。检查依赖边界和适配器传参，构造无后端绑定的页面环境验证渲染。移除 SSR 后 HTTP API 测试仍须独立通过。

## 2. 请求与响应

只使用 HTTPS。路径精确匹配，不接受尾斜杠别名或 URL 中的凭证。POST 使用 UTF-8 的 `application/json` 对象，最多 4096 字节，拒绝未知字段、重复成员和类型错误。无参数的 POST 发送 `{}`。GET 不带请求体。时间均为 UTC Unix 整数秒，截止时间为第一个无效秒。认证响应统一使用 `Cache-Control: no-store`，成功状态为 200。

| 方法与路径 | 所需凭证 | 成功结果 |
|---|---|---|
| `POST /api/v1/auth/login` | 用户名和密码 | 创建独立会话并签发 JWT |
| `POST /api/v1/auth/refresh` | 当前 Refresh JWT | 原子轮换两枚 JWT，保留原截止时间 |
| `GET /api/v1/auth/me` | Access JWT | 当前管理员与会话信息 |
| `POST /api/v1/auth/logout` | 当前会话的 Access JWT 或 Refresh JWT | 删除当前会话、清除 Cookie |

### 2.1 登录

```json
{
  "username": "admin",
  "password": "<password>",
  "remember": true,
  "mode": "cookie"
}
```

`username`、`password` 必填，按 UTF-8 分别为 1～128、1～1024 字节，精确比较，保留空白。可选 `remember` 默认为 `false`，对应面板的“七天内不需要再次登录”。可选 `mode` 默认为 `cookie`，可选值为 `cookie`、`bearer`。

下例在 1798128000 登录并勾选免登录。Cookie 模式通过 Set-Cookie 下发凭证，响应体中不包含 JWT。

```json
{
  "ok": true,
  "data": {
    "username": "admin",
    "remember": true,
    "access_expires_at": 1798131600,
    "session_expires_at": 1798732800
  }
}
```

普通登录只签发 Access JWT，两项截止时间相同。普通登录成功时清除浏览器可能残留的 Refresh Cookie。每次登录产生独立会话，同一管理员可以使用多台设备。

### 2.2 传递凭证

| 模式 | 登录和刷新成功时 | 业务请求与 me | 刷新请求 |
|---|---|---|---|
| `cookie` | 设置 HttpOnly Cookie | 自动携带 Access Cookie | 发送 `{}`，携带 Refresh Cookie |
| `bearer` | 在 data 增加 `access_token`，免登录时另有 `refresh_token` | Authorization 使用 Bearer 方案传 Access JWT | JSON 体只传 `refresh_token` |

浏览器同源使用 Cookie。命令行等独立客户端显式使用 Bearer 模式，响应不设置 Cookie。模式绑定会话，拒绝混用，登录时忽略同模式的旧凭证。下例为独立客户端普通登录成功响应。

```json
{
  "ok": true,
  "data": {
    "username": "admin",
    "remember": false,
    "access_expires_at": 1798131600,
    "session_expires_at": 1798131600,
    "access_token": "<access-jwt>"
  }
}
```

### 2.3 刷新

Access JWT 过期不妨碍使用有效的 Refresh JWT。成功结果沿用同模式下勾选免登录时的响应结构，客户端同时替换两枚 JWT。例如登录后 3300 秒刷新的 Cookie 响应如下。

```json
{
  "ok": true,
  "data": {
    "username": "admin",
    "remember": true,
    "access_expires_at": 1798134900,
    "session_expires_at": 1798732800
  }
}
```

普通登录无法刷新。活跃时在剩余 5 分钟内按需刷新，若 Access 已覆盖会话余期则停止刷新。休眠期间不轮询。恢复后可调用 me，遇到 `ACCESS_EXPIRED` 或 Access Cookie 已消失时尝试一次刷新。普通登录已知无刷新凭证时直接返回登录页。

同一客户端合并并发刷新，浏览器跨标签页协调。遇到 409 先等待成功的一方更新凭证，再查询 me，禁止循环重试旧令牌。遇到 503 保留凭证并退避。仅在鉴权层明确拒绝、业务尚未执行时自动重试原请求一次。网络超时不能作为重复提交写操作的依据。

### 2.4 当前身份与注销

me 返回与登录相同的四个非敏感字段，任何模式都不回传令牌、不触发刷新。

注销时 Cookie 客户端发送 `{}`，Bearer 客户端使用 Access JWT 加 `{}` 或只在 JSON 体提交 `refresh_token`。有效 Access 优先，过期时可用当前 Refresh。两枚有效凭证指向不同会话时拒绝。注销只影响当前会话，重复注销已删除的会话返回相同结果。没有可用凭证时清除本地 Cookie，不能据此删除任意服务端会话。D1 删除失败返回 503。

```json
{"ok":true,"data":{"logged_out":true}}
```

成功后客户端丢弃本地凭证。D1 删除提交后，后续会话查询拒绝旧 Access JWT，紧急撤销见[认证运维](authentication.md#5-注销与紧急撤销)。

## 3. 错误契约

```json
{"ok":false,"error":{"code":"INVALID_CREDENTIALS","message":"Invalid username or password."}}
```

客户端按 HTTP 状态及 code 处理，message 只提供简短说明。错误不得回显凭证、密钥配置、SQL 或内部堆栈。

| HTTP | code | 条件 |
|---|---|---|
| 400 | `INVALID_JSON`、`INVALID_REQUEST` | JSON 无效、参数不合法或混用模式 |
| 401 | `INVALID_CREDENTIALS` | 用户名或密码错误，响应保持一致 |
| 401 | `AUTH_REQUIRED`、`INVALID_TOKEN` | 缺少凭证、签名或用途错误 |
| 401 | `ACCESS_EXPIRED` | 已验签的 Access JWT 到期 |
| 401 | `SESSION_EXPIRED`、`SESSION_REVOKED` | 会话到期、无对应会话或刷新凭证已失效 |
| 403 | `ORIGIN_FORBIDDEN` | 来源校验失败 |
| 404 / 405 | `NOT_FOUND`、`METHOD_NOT_ALLOWED` | 路径未知或方法错误，405 附 Allow |
| 409 | `REFRESH_CONFLICT` | 已验证的刷新操作在条件更新时发生冲突 |
| 413 / 415 | `PAYLOAD_TOO_LARGE`、`UNSUPPORTED_MEDIA_TYPE` | 超限或媒体类型错误 |
| 429 | `RATE_LIMITED` | 登录受限，附 Retry-After 秒数 |
| 500 | `INTERNAL_ERROR` | 未预期错误 |
| 503 | `AUTH_NOT_CONFIGURED`、`SERVICE_UNAVAILABLE` | 认证配置不完整或必要依赖暂时不可用 |
