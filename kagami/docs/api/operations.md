# 系统运行与维护 API v1

根路径为 `/api/v1/admin/system`。所有请求要求有效的管理员 Access 和[同源校验](http.md)，禁止查询参数，返回 `private, no-store`。与其他接口共用 HTTP 和请求专属 SSR 分派。下面示例省略认证和外层响应封装。

## 运行检查

`GET /health` 或 `systemHealth()`。返回 `observed_at`（UTC 秒）、软件包 `version`、`api_version`、`protocol_version`、`components`、`warnings` 和综合 `status`。

| 组件 | 判定范围 |
|---|---|
| database、schema | 可读取表目录，且十一张业务表存在。不校验每列及每个触发器 |
| probe_ingestion | 入口与主密钥格式，两项均省略为 disabled。不能证明已有凭证可解密 |
| notification | 可否载入独立通知密钥，未配置为 disabled。投递另查[通知健康度](notifications.md#筛选和运行状态) |
| http_checks | 出站策略是否开启，不请求目标网站 |
| scheduler | 复用[健康快照](scheduler.md)，保留 idle、ok、unknown、degraded、stalled，不可访问为 error |

除 ok、idle、disabled 外的组件名进入 warnings。列表非空时整体为 degraded，否则为 ok。能完成检查时返回 200。鉴权依赖 D1 和管理员配置，鉴权先失败时仍为 401 或 503。首次部署若尚未建表，请先按[面板说明](../../README.md)执行迁移。检查不包含任何凭证、内部 URL 或原始故障文本。

## 手动清理

**不可撤销。** 先备份，暂停上报和管理写入，并等待在途投递结束。禁止在 GET、预取、定时调用和自动重试中触发。两次均为显式 JSON POST。

| scope | confirm | 同一 D1 批次的效果 |
|---|---|---|
| history | CLEAR HISTORY | 清空设备分钟历史、HTTP 日志、事件、待发及失败记录、通知游标与接受摘要。保留设备、当前快照及其公告、累计流量进度、密钥、设置、渠道、绑定和会话 |
| all | CLEAR ALL | 清空全部业务表数据，含上述记录、设备和凭证、快照、探测配置、通知配置、面板设置、认证会话和限流状态。需要重新登录、登记和配置 |

1. `POST /clear/prepare`（`prepareClear()`）提交 `{"scope":"history"}`。返回 scope、一次性 token 和 UTC 秒 expires_at。有效期 60 秒，同一面板的新申请替换旧申请。不要记录确认码。
2. 展示对应清理范围，用户确认后才向 `POST /clear`（`clearDatabase()`）提交 `{"scope":"history","token":"<本次返回值>","confirm":"CLEAR HISTORY"}`。没有默认范围。成功返回 `{"scope":"history","cleared":true}`。
3. 400 表示参数或确认文字不符。过期、范围与申请不符、重复提交返回 409 CLEAR_CONFLICT。503 或响应丢失先核实当前数据，避免再次清除新增记录。

历史清理更新设备历史版本、巡查起点、HTTP 配置版本及激活时间，清除状态事件基线。重新读取 HTTP 配置再编辑。首个新状态只建立基线。已发出的通知无法撤回。清理后新请求仍可写入。保留表、迁移记录、自增序列、部署绑定和 Secrets。调度器收到复核提醒，其他实例缓存和调度持久状态不承诺同步物理擦除。

普通删除设备或 HTTP 目标继续使用原有级联删除和事件触发器。不会重排其他目标的槽位、重置全局自增序列或执行全库清理。空位以后按原有循环规则使用。
