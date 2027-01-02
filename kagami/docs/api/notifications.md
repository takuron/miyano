# 内部事件与通知 API v1

**后端已实现。** 路径前缀为 `/api/v1/admin/notifications`。所有操作均要求管理员 Access JWT，沿用[认证与来源校验](authentication.md)、[请求体、响应和 SSR 边界](http.md)。管理请求只接受 HTTPS。响应禁止缓存，POST 提交不超过 4096 字节的扁平 JSON 对象。管理页面尚未实现。

## 1. 接口

| 方法 | 相对路径 | 结果 |
|---|---|---|
| GET | `/channels`、`/bindings`、`/events`、`/deliveries` | 按 ID 降序返回 `data.items`，每页最多 100 项。传 `?before=<上页 data.next>` 读取下一页，末页 next 为 null |
| GET | `/channels/{id}`、`/bindings/{id}` | `data.item`，ID 为小写 UUID |
| POST | `/channels/create`、`/bindings/create` | 完整配置，不带 revision。返回 `data.item.id` 和 `revision` |
| POST | `/channels/{id}/update`、`/bindings/{id}/update` | 完整替换，附当前 revision。返回 ID 和新版本 |
| POST | `/channels/{id}/delete`、`/bindings/{id}/delete` | 仅传 revision，成功返回 `data.deleted=true`。删除渠道同时删除绑定和对应投递记录 |
| POST | `/channels/{id}/test` | 仅传 revision。立即发送固定测试文本，允许测试停用渠道，每渠道每分钟最多一次，无业务事件和自动重试 |

例如读取事件时间线。

```sh
curl -H "Authorization: Bearer ${ACCESS_TOKEN}" 'https://board.example/api/v1/admin/notifications/events'
```

渠道和绑定按随机 UUID 的字典序降序分页，新建项可能出现在任意一页。事件和投递按自增整数 ID 降序分页。

事件项含 `id,target_uuid,event_type,event_at,message`，仅 107 有正文。`event_at` 为 UTC Unix 秒。事件写满 [32,768 个槽位](../backend/notifications.md#容量与回绕)后，分页期间旧事件可能被新事件覆盖。

`GET /deliveries` 返回当前待办、失败及取消记录，含 `id,channel_id,binding_id,event_id,state,attempts,due_ms,last_error`。`state` 可为 pending、sending、retry、failed 或 cancelled。`due_ms` 为 Unix 毫秒，发送中表示租约期限，终态为空。渠道接受后立即删除该条投递，不再返回 `sent` 状态和 `sent_at` 字段。事件覆盖或删除时也会移除关联投递，因此列表中查不到记录不能证明送达。渠道测试接口仍会直接返回 `sent`。

## 2. 渠道

先设置独立的 [NOTIFICATION_MASTER_KEY_V1](../../README.md#事件通知)。以下是两种创建请求示意，账户、会话和令牌均需替换。令牌只写，更新时省略表示保留，类型不能修改。响应含非敏感配置、id、revision、credential_set、created_at 和 updated_at，写入时不要回传只读字段。

```json
{
  "name": "运维群",
  "type": "telegram",
  "enabled": true,
  "chat_id": "-1001234567890",
  "silent": false,
  "bot_token": "<替换为 Bot Token>"
}
```

Telegram 的 chat_id 为十进制字符串或 @用户名，可选正整数 message_thread_id 和布尔 silent，默认不静音。仅用纯文本并关闭链接预览。

```json
{
  "name": "值班邮箱",
  "type": "cloudflare_email",
  "enabled": true,
  "account_id": "00000000000000000000000000000000",
  "from": "monitor@example.com",
  "from_name": "MiyaNoKagami",
  "to": "admin@example.com",
  "api_token": "<替换为发送令牌>"
}
```

邮件使用 32 位小写十六进制账户 ID、一个发件地址和一个收件地址，可选 from_name。使用已开通发送的域名和具有 Email Sending 编辑权限的令牌，具体见 [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/)。

测试请求返回 `data.state`，可能为 sent、retry、failed，失败附脱敏 reason，限流可附 delay 毫秒。HTTP 200 只表示已执行测试。请在绑定真实设备前确认测试结果。

## 3. 绑定

```json
{
  "device_uuid": "00000000-0000-4000-8000-000000000001",
  "channel_id": "00000000-0000-4000-8000-000000000002",
  "enabled": true,
  "events": [102, 103, 105, 106]
}
```

device_uuid 与 http_check_uuid 二选一，HTTP 使用公开 UUID。每个目标与渠道只有一条绑定。events 为不重复的非空[事件编号数组](../backend/notifications.md#2-事件目录与记录)，机器 101～107，HTTP 201～206。上例只订阅进入和退出离线。**订阅 107 会把设备公告原文发送给该渠道**，不受公开页面可见性限制。新增或修改绑定、修改渠道后只匹配之后的事件，旧版本待发项取消。

格式或类别错误返回 400，未认证 401，跨源 403，找不到详情 404，修订冲突、目标缺失或重复绑定 409，测试限流 429，主密钥不可用于封装或存储异常 503。

## 4. SSR

管理页通过请求专属客户端调用 `notificationList(kind, before?)`、`notificationDetail(kind, id)`、`createNotification(kind)`、`updateNotification(kind, id)`、`deleteNotification(kind, id)` 和 `testNotification(id)`。kind 对应路径中的复数名。写操作只在显式管理提交时转交原始请求。公开页面不转交管理员凭证。

## 筛选和运行状态

以下筛选可与 before 组合，先过滤再按原游标分页。只支持一次传入每项，多个条件取交集。SSR 使用 `notificationList(kind, before, filters)`。非法或未知筛选返回 400。

| 列表 | 可选筛选 |
|---|---|
| events | target_uuid、target_type（device 或 http）、event_type（101～107、201～206） |
| bindings | device_uuid 或 http_check_uuid 二选一，可同时指定 channel_id |
| deliveries | channel_id、event_id、state（pending、sending、retry、failed、cancelled） |

例如 `GET /api/v1/admin/notifications/events?target_type=device&event_type=103`。渠道列表和详情额外提供 accepted_count、last_accepted_at、last_failure_at。编辑时不要回传。

`GET /api/v1/admin/notifications/health` 或 `notificationHealth()` 返回 key_status（ok、error、disabled）、dispatch_configured（密钥可载入）、enabled_channels、unmatched_events（当前仍在游标之后的事件数）、counts（实际各投递状态总量）、earliest_due_ms（最早到期或租约截止毫秒）、oldest_pending_event_at（未完成投递对应的最早事件秒），以及全局 accepted_count、last_accepted_at 和 last_failure_at。时间缺失为 null，未特别标注的时间均为 UTC 秒。

自动派发从本版本开始统计。每次有有效租约的渠道接受或失败尝试与出队或重试在同一批次写入摘要，测试发送不计入。无逐条成功历史，渠道接受不保证用户实际收到。手动清历史会清零，删除渠道仅移除该渠道摘要。
