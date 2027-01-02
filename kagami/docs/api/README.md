# MiyaNoKagami API 文档

本目录集中维护 MiyaNoKagami 对外 HTTP API 与其请求专属 SSR 客户端的契约。后端接收、存储、调度和展示规则见[后端文档](../README.md#4-后端实现backend)。

| 文档 | 接口范围 | 状态 |
|---|---|---|
| [HTTP API v1](http.md) | `/api/v1/auth/*`、请求响应约定、错误契约和 SSR 访问边界 | 已实现 |
| [系统运行与维护](operations.md) | 管理员健康检查与两步数据库清理 | 已实现 |
| [管理员认证](authentication.md) | 管理员密码记录、JWT 派生、刷新和会话验证 | 已实现 |
| [面板设置 API v1](settings.md) | `/api/v1/admin/settings` 及其子路径 | 已实现 |
| [单机管理 API v1](device-admin.md) | `/api/v1/admin/devices/*` | 已实现 |
| [数据查询 API v1](query.md) | `/api/v1/devices*` 的八类 GET 查询 | 已实现 |
| [HTTP 探测 API v1](http-checks.md) | 公开列表、按区间和点数查询状态散点、管理员读写、日志与统计 | 已实现 |
| [通知管理 API v1](notifications.md) | `/api/v1/admin/notifications/*` | 已实现 |
| [周期任务健康度 API v1](scheduler.md) | `GET /api/v1/admin/scheduler/health` | 已实现 |

共同约定：

- 所有接口统一使用 `/api/v1/*`，不接受无版本别名。探针继续使用独立父路径和 v1 PSK 签名协议。
- 浏览器使用 Cookie 模式，独立客户端使用 Bearer 模式；刷新令牌、会话截止和来源校验以[认证文档](authentication.md)为准。
- 成功与错误均返回 JSON 封装，错误消息不回显凭证、内部配置或堆栈。查询和管理响应对私有数据设置 `Cache-Control: private, no-store`。
- 页面、布局、组件、load、action 和 SSR Hook 只能经请求专属的 API 客户端访问后端，且与外部请求共用分派、鉴权、限流和字段过滤，见[SSR 访问边界](http.md#11-ssr-访问边界)。
- 管理页面尚未实现。需要操作面板时，可直接调用本文档中的 HTTP 接口；管理接口需要有效的管理员 Access JWT。
