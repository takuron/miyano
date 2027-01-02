# MiyaNoKagami 项目结构

[文档索引](../README.md) · [API 文档](../api/README.md) · [后端文档](../backend/README.md)

本文说明 `kagami/` 的目录、模块职责和代码入口。接口契约与后端实现分别从 [API 文档](../api/README.md) 和[后端文档](../backend/README.md) 进入，开发、构建和部署命令见[面板 README](../../README.md)。

## 1. 顶层目录

```text
kagami/
├── package.json               pnpm 脚本和依赖
├── pnpm-lock.yaml
├── svelte.config.js           SvelteKit 与 Cloudflare 适配器配置
├── vite.config.ts
├── tsconfig.json
├── wrangler.jsonc             主 Worker、D1、DO、Cron 和静态资源绑定
├── wrangler.adapter.jsonc     SvelteKit 适配器输出配置
├── wrangler.storage.jsonc     测试与离线脚本的独立 D1 配置
├── README.md                  本地开发、部署和调试说明
├── migrations/
│   └── 0001_board.sql         十一张业务表，含巡查起点、历史修订号和分钟历史
├── src/
│   ├── worker.ts              入口：API、探针上报、Cron、DO 和 SvelteKit 分派
│   ├── app.html
│   ├── app.d.ts               平台绑定与页面类型
│   ├── adapter.d.ts           适配器入口类型
│   ├── routes/
│   │   ├── +layout.svelte
│   │   └── +page.svelte       当前只提供占位首页
│   └── lib/
│       ├── index.ts
│       ├── assets/favicon.svg
│       └── server/
│           ├── api/           HTTP 与 SSR 共用认证、设置、设备、查询、HTTP 探测和通知
│           ├── ingest/        已验签报告的业务字段校验与快照构造
│           ├── inspection/    DO 调度、任务声明和只读健康度
│           ├── notification/  事件匹配、待发投递和渠道发送
│           ├── protocol/      WSS 与 HTTPS POST 接收、验签和 ACK
│           └── storage/       D1 读写、缓存、趋势、HTTP 探测日志和巡查补点
├── tests/                     隔离测试与测试工具
├── scripts/                   密码生成、本地隔离调试、HTTP 排期和通知发送基准
├── static/robots.txt
└── docs/
    ├── README.md              文档入口与实现状态
    ├── overview/
    │   └── structure.md       项目结构
    ├── guide/
    │   ├── presentation.md   展示契约
    │   ├── upgrades.md       升级方案
    │   └── config.md           全局配置表、只读信息和修改方法
    ├── api/                   HTTP 与 SSR 接口契约
    └── backend/               接收、存储、巡查、配置和展示规范
```

`node_modules/`、`.svelte-kit/`、`.wrangler/` 和 `.local-debug/` 是依赖或本地运行产物，不手工修改。`kagami/` 需保持独立安装、构建和部署，构建与运行不能读取 `../protocol/`、`../suzu/` 或仓库根目录下的文件。

## 2. 源码模块职责

| 模块 | 入口 | 职责 |
|---|---|---|
| Worker 入口 | [src/worker.ts](../../src/worker.ts) | 优先分派 API 与探针上报，处理 `0 */4 * * *` Cron，导出调度 DO，其余请求交给 SvelteKit 适配器 |
| HTTP 与 SSR API | [src/lib/server/api/](../../src/lib/server/api) | [router.ts](../../src/lib/server/api/router.ts) 分派请求并提供请求专属客户端；[auth.ts](../../src/lib/server/api/auth.ts) 和 [credentials.ts](../../src/lib/server/api/credentials.ts) 处理登录、JWT 与密码；[settings.ts](../../src/lib/server/api/settings.ts) 限定设置读写与只读信息、提供模板目录和预览；[device-admin.ts](../../src/lib/server/api/device-admin.ts) 管理设备；[query.ts](../../src/lib/server/api/query.ts) 处理查询参数和权限；[errors.ts](../../src/lib/server/api/errors.ts) 定义错误响应 |
| 运维与区间查询 | [operations.ts](../../src/lib/server/api/operations.ts) | 面板和通知健康检查，[maintenance.ts](../../src/lib/server/storage/maintenance.ts) 执行单次确认的清理，[intervals.ts](../../src/lib/server/storage/intervals.ts) 计算时间覆盖和流量端点差值 |
| 上报协议 | [src/lib/server/protocol/](../../src/lib/server/protocol) | [router.ts](../../src/lib/server/protocol/router.ts) 匹配入口，[socket.ts](../../src/lib/server/protocol/socket.ts) 处理 WSS 与握手观测，[http.ts](../../src/lib/server/protocol/http.ts) 处理 POST，[report.ts](../../src/lib/server/protocol/report.ts) 负责逐包验签、解析、提交与 ACK，[packet.ts](../../src/lib/server/protocol/packet.ts) 和 [auth.ts](../../src/lib/server/protocol/auth.ts) 处理包头与凭证 |
| 入库转换 | [src/lib/server/ingest/](../../src/lib/server/ingest) | [catalog.ts](../../src/lib/server/ingest/catalog.ts) 维护字段目录，[fields.ts](../../src/lib/server/ingest/fields.ts) 校验和转换值，[observations.ts](../../src/lib/server/ingest/observations.ts) 提取接入观测，[snapshot.ts](../../src/lib/server/ingest/snapshot.ts) 构造快照与历史点，[traffic.ts](../../src/lib/server/ingest/traffic.ts) 计算累计流量 |
| 存储与查询 | [src/lib/server/storage/](../../src/lib/server/storage) | [devices.ts](../../src/lib/server/storage/devices.ts) 管理登记、启停和凭证；[display.ts](../../src/lib/server/storage/display.ts) 维护六种展示模板并计算公开字段；[queries.ts](../../src/lib/server/storage/queries.ts) 和 [trends.ts](../../src/lib/server/storage/trends.ts) 读取设备、历史与趋势；[reports.ts](../../src/lib/server/storage/reports.ts) 裁决并提交报告；[settings.ts](../../src/lib/server/storage/settings.ts) 管理分类配置；[auth-state.ts](../../src/lib/server/storage/auth-state.ts) 维护会话与限流；[edge-cache.ts](../../src/lib/server/storage/edge-cache.ts) 和 [series-cache.ts](../../src/lib/server/storage/series-cache.ts) 提供后端缓存；[inspection.ts](../../src/lib/server/storage/inspection.ts) 批量读取设备时钟、查询候选分钟槽并原子复核、写入历史状态 |
| HTTP 健康探测 | [接口](../../src/lib/server/api/http-checks.ts)与[存储](../../src/lib/server/storage/http-checks.ts) | [展示缓存](../../src/lib/server/storage/http-cache.ts)仅在权限核验后复用近期点、散点和统计。[队列](../../src/lib/server/inspection/http-checks.ts)与管理接口共用[出站地址策略](../../src/lib/server/inspection/http-probe.ts)，按[轮号和相位](../../src/lib/server/inspection/http-phases.ts)错峰，调用[出站判定](../../src/lib/server/inspection/http-probe.ts)，按全局阈值判定并循环覆盖固定分钟槽。见[集成测试](../../tests/http-checks.test.mjs)和[判定测试](../../tests/http-probe.test.mjs) |
| 定时巡查 | [src/lib/server/inspection/](../../src/lib/server/inspection) | [scheduler.ts](../../src/lib/server/inspection/scheduler.ts) 管理 DO、Alarm、预算、租约校验和事务提交后的缓存更新，[plan.ts](../../src/lib/server/inspection/plan.ts) 按[共享预算](../backend/inspection.md#3-每轮分配与唤醒)选取固定任务并分配消费数量，[modules.ts](../../src/lib/server/inspection/modules.ts) 按 DO 实例注册设备巡查、HTTP 排期与各自的消费者，[clock-pages.ts](../../src/lib/server/inspection/clock-pages.ts) 复用实例内存和 DO SQLite 时钟页，[rolling.ts](../../src/lib/server/inspection/rolling.ts) 从收报时间和历史槽恢复设备时钟、轮换入队并维护 FIFO 队列，[client.ts](../../src/lib/server/inspection/client.ts) 提供后端提醒入口 |
| 页面与组件 | [src/routes/](../../src/routes)、[src/lib/](../../src/lib) | 页面、布局和可复用组件。页面只能通过请求专属的 API 客户端读取后端数据；登录、管理和展示页面尚未实现 |
| 数据库迁移 | [migrations/](../../migrations) | [0001_board.sql](../../migrations/0001_board.sql) 定义十一张表、约束、索引、事件写入视图与触发器和历史修订号 |
| 离线脚本 | [scripts/](../../scripts) | [admin-password.mjs](../../scripts/admin-password.mjs) 生成 PHC 密码；[debug.mjs](../../scripts/debug.mjs) 初始化和登记调试设备；[client.mjs](../../scripts/client.mjs) 提供调试客户端；[send.mjs](../../scripts/send.mjs) 发送样例；[check-transport.mjs](../../scripts/check-transport.mjs) 检查 WSS、POST 和重传 |
| HTTP 排期基准 | [scripts/http-rebuild/](../../scripts/http-rebuild) | [cases.mjs](../../scripts/http-rebuild/cases.mjs) 定义样本、查询和相位重建。[workerd.mjs](../../scripts/http-rebuild/workerd.mjs) 驱动 [worker.mjs](../../scripts/http-rebuild/worker.mjs) 在临时 D1 和 DO 上测 CPU。[sqlite.mjs](../../scripts/http-rebuild/sqlite.mjs) 在内存 SQLite 上单独测量查询和计算。 |
| 内部事件与通知 | [notification/](../../src/lib/server/notification) | [管理接口](../../src/lib/server/api/notifications.ts)校验订阅和渠道，[queue.ts](../../src/lib/server/notification/queue.ts)推进游标、领取待办并在渠道接受后出队，[provider.ts](../../src/lib/server/notification/provider.ts)封装凭证并投递。事件触发器在初始建表中，见[隔离测试](../../tests/notifications.test.mjs) |
| 通知发送基准 | [scripts/notification-budget/](../../scripts/notification-budget) | [workerd.mjs](../../scripts/notification-budget/workerd.mjs) 在临时 DO 与 D1 对比 HTTP 消费者和[发送原型](../../scripts/notification-budget/worker.mjs)，拦截全部出站请求。仅作预算实验 |
| 隔离测试 | [tests/](../../tests) | 协议向量、认证、查询、设备管理、存储、缓存、分类配置、跨通道、调度与补点、HTTP 探测和通知测试，均使用临时 D1 或本地模拟 |
| 文档 | [docs/](../README.md) | 接口契约、后端规范与实现状态；从文档索引进入 |

## 3. 运行边界与维护约定

- **分派顺序。** Worker 先处理 `/api` 和探针入口，再把其余请求交给 SvelteKit。API 的未知路由、鉴权和异常保持 JSON 响应。
- **SSR 边界。** 页面、布局、组件、load、action、页面端点和 SSR Hook 不得直接访问 D1、Cache API、Secrets 或后端绑定，只能调用请求专属的 API 客户端。规则见 [API 文档](../api/README.md) 中的 SSR 访问边界。
- **后端边界。** D1、Cache API、调度 DO 和 Worker Secret 只在服务端模块与 Worker 入口使用；页面只接收 API 已授权的展示字段。绑定变化时同步 [app.d.ts](../../src/app.d.ts) 和 [wrangler.jsonc](../../wrangler.jsonc)。
- **验证。** 面板代码使用 `pnpm check` 和 `pnpm build`；数据收集与存储使用 `pnpm test`；部署与绑定变更使用 `pnpm run deploy:check` 并在 `pnpm preview` 验证本地运行时。命令和调试流程见[面板 README](../../README.md)。
- **维护。** 新增、重命名或移动模块，调整目录或改变模块职责时，同步更新本文、[文档索引](../README.md)和各文档的分类与状态表。
