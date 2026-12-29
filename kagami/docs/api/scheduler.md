# MiyaNoKagami 周期任务健康度 API v1

**实现状态：已实现。** 接口用于判断调度器能否按期唤醒、是否积压以及近期预算是否紧张，不代表被监控设备的在线率或通知送达率。[定时巡查](../backend/inspection.md)另列下一版固定巡查与浮动消费设计。本文描述当前合并执行的调度器。

提供 `GET /api/v1/admin/scheduler/health` 和请求专属的 `schedulerHealth()`。

- 沿用[管理员请求边界](device-admin.md#请求边界)。仅 HTTPS，精确路径，无查询串和请求体。先验证管理员 Access JWT 与当前会话，再向同一调度 DO 发起只读查询。Cookie 和 Bearer 按现有模式二选一，拒绝仅有 Refresh JWT、设备 PSK 或匿名访问。存在 Origin 时须同源。成功和错误均为 JSON，设置 `Cache-Control: private, no-store`。
- 请求专属客户端提供 `schedulerHealth()`，仅管理页面保留凭证，遵守[共用分派与 SSR 边界](http.md#11-ssr-访问边界)。不返回任务参数、目标地址、设备标识、凭证或原始错误。GET 可以唤醒休眠对象，但不能初始化计划、执行任务、调整 Alarm 或触发完整校验。
- 沿用[API 错误契约](http.md#3-错误契约)。非法请求 400，鉴权失败 401，来源拒绝 403，方法错误 405。认证配置缺失返回 503 `AUTH_NOT_CONFIGURED`。DO 不可达、超时或无法读取必要状态返回 503 `SERVICE_UNAVAILABLE`。只要能读取快照，健康度异常也返回 200，避免将故障与接口不可用混淆。

以下为设备巡查正常运行的示例。时间戳均为 UTC Unix 整数秒，预计资源消耗以点为单位。

```json
{
  "ok": true,
  "data": {
    "observed_at": 1798128000,
    "status": "ok",
    "reasons": [],
    "tick_s": 60,
    "alarm_at": 1798128060,
    "expected_wake_at": 1798128060,
    "running": false,
    "reconciling": false,
    "tasks": { "declared": 1, "ready": 0, "carried": 0, "retrying": 0, "oldest_wait_s": 0 },
    "budget": { "credits_per_tick": 100, "mean_planned": 40, "peak_planned": 40 },
    "recent": {
      "since": 1798127880,
      "rounds": 3,
      "completed": 3,
      "failed": 0,
      "deferred": 0,
      "max_start_delay_ms": 420,
      "max_credits_used": 50
    }
  }
}
```

| 字段 | 口径 |
|---|---|
| `alarm_at`、`expected_wake_at` | 实际 Alarm 与根据当前计划、退避和本轮余额推导的下一唤醒时间。各自不存在时为 null。执行中要结合 `running` 判断 |
| `running`、`reconciling` | 当前是否有有效执行批次、是否有尚未完成的声明校验。首次初始化持有有效租约时，状态仍为 `unknown`，`running` 为 true |
| `tasks` | 已声明任务总数、到期可运行数、其中已等满一个 T 的数量、退避中数量。最长等待从最早就绪项的原始期限计算，无就绪项时为 0 |
| `budget` | 每轮总点数、计划的平均及窗口峰值成本。使用已有规划结果，无法估算时对应值为 null。不是实测 CPU，查询不触发重排 |
| `recent` | 最早样本时间、执行轮数、完成及失败的执行单元数、因预算或上限顺延的单元次数、最大唤醒迟延（实际开始减计划唤醒，负值取零）和单轮最大消耗点数。HTTP 目标返回故障但成功记录观测时计作检查完成 |

**只在 DO 实例内存中保留最近一小时内最多 60 个执行轮次的聚合样本。** 同一轮合并统计，重复顺延可跨轮计次。无有效样本时整个 `recent` 返回 null。休眠、回收或重新部署后样本可全部消失，默认 60 秒的空闲间隔下很可能经常看到 null。不得保活实例、伪造零失败或承诺完整小时覆盖。当前快照从已有调度状态读取，不向 D1、DO Storage、Cache API 或 Queues 写健康记录。Cron 也不保存检测历史，仅在确需修复或校验时更新调度进度。

按下列次序取首个匹配的 `status`，`reasons` 返回该级命中的固定原因码。阈值为初始设计值。

1. `unknown`：尚未初始化（`NOT_INITIALIZED`），此时依赖计划的字段可为 null。
2. `stalled`：无有效执行批次且有应唤醒工作，但 Alarm 缺失（`ALARM_MISSING`）、比预期晚至少 T（`ALARM_LATE`）或应唤醒时间已过去至少 T 仍未处理（`WAKE_OVERDUE`）。
3. `degraded`：存在跨轮就绪任务（`BACKLOG`，包括尚未清空而持续到期的补点任务）、预计峰值超过可执行预算（`OVER_CAPACITY`）、任务失败待重试（`TASK_RETRY`）或校验失败正在退避（`RECONCILE_RETRY`）。
4. `idle`：已初始化且没有待执行或未来工作。`ok`：其余计划正常。两者的原因数组均为空。近期样本缺失单独以 null 表示，不改变当前计划的判定。
