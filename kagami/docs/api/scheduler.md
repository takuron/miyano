# MiyaNoKagami 周期任务健康度 API v1

**实现状态：已实现。** 接口用于判断调度器能否按期唤醒、是否积压以及近期预算是否紧张，不代表被监控设备的在线率或通知送达率。[定时巡查](../backend/inspection.md)将固定巡查和浮动消费分开执行，v1 新增队列汇总和消费计数。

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
    "queues": { "pending": 0, "ready": 0, "retrying": 0, "oldest_wait_s": 0 },
    "budget": { "credits_per_tick": 100, "mean_planned": null, "peak_planned": null },
    "recent": {
      "since": 1798127880,
      "rounds": 2,
      "completed": 3,
      "failed": 0,
      "deferred": 1,
      "lease_deferred": 0,
      "max_start_delay_ms": 420,
      "max_credits_used": 14,
      "processed": 31,
      "written": 30,
      "expired": 0,
      "overflow": 0
    }
  }
}
```

| 字段 | 口径 |
|---|---|
| `alarm_at`、`expected_wake_at` | 实际 Alarm 与根据当前计划、退避和本轮余额推导的下一唤醒时间。各自不存在时为 null。执行中要结合 `running` 判断 |
| `running`、`reconciling` | 当前是否有有效执行批次、是否有尚未完成的声明校验。首次初始化持有有效租约时，状态仍为 `unknown`，`running` 为 true |
| `tasks` | 固定任务总数、到期可运行数、其中已等满一个 T 的数量、退避中数量。最长等待从最早就绪项的原始期限计算，无就绪项时为 0 |
| `queues` | 消费队列汇总。pending 为未确认的待办数（通知只计到期索引前 3 项，含未来项，全部记录见[投递日志](notifications.md)），ready 为排除退避后下一批可领取数，retrying 为退避中的队列数，oldest_wait_s 为最久就绪等待秒数。无就绪项时为 0，未初始化时整个对象为 null |
| `budget` | 每轮共享 100 点。取消全局预测后保留 mean_planned、peak_planned，均为 null。资源点不表示 CPU 时间 |
| `recent` | 最早样本时间、执行轮数、完成及失败的执行单元数、因预算、上限或执行时间不足顺延的单元次数、固定巡查最大开始迟延和单轮最大消耗点数。固定任务与消费批次各算一个执行单元。lease_deferred 为因剩余租约不足而暂缓的 HTTP 请求数，整批暂缓不计入 completed。processed 为实际处理的候选项数，HTTP 只计算已处理的新结果与重放结果，written 为实际写入点数，expired 为模块剔除的过窗数，overflow 为本轮因容量不足暂缓入队的候选数。同一点跨轮受阻可重复计数，过窗前仍可重试 |

**只在 DO 实例内存中保留最近一小时内最多 60 个执行轮次的聚合样本。** 同一轮合并统计，重复顺延可跨轮计次。无有效样本时整个 `recent` 返回 null。休眠、回收或重新部署后样本可全部消失，默认 60 秒的空闲间隔下很可能经常看到 null。不得保活实例、伪造零失败或承诺完整小时覆盖。当前快照从已有调度状态读取，不向 D1、DO Storage、Cache API 或 Queues 写健康记录。Cron 也不保存检测历史，仅在确需修复或校验时更新调度进度。

按下列次序取首个匹配的 `status`，`reasons` 返回该级命中的固定原因码。阈值为初始设计值。

1. `unknown`：尚未初始化（`NOT_INITIALIZED`），此时依赖计划的字段可为 null。
2. `stalled`：无有效执行批次且有应唤醒工作，但 Alarm 缺失（`ALARM_MISSING`）、比预期晚至少 T（`ALARM_LATE`）或应唤醒时间已过去至少 T 仍未处理（`WAKE_OVERDUE`）。
3. `degraded`：固定任务或消费队列就绪等待满一个 T（`BACKLOG`）、最近分配预算不足或发生队列溢出（`OVER_CAPACITY`）、固定任务或消费者失败待重试（`TASK_RETRY`）或校验失败正在退避（`RECONCILE_RETRY`）。
4. `idle`：已初始化且没有待执行或未来工作。`ok`：其余计划正常。两者的原因数组均为空。近期样本缺失单独以 null 表示，不改变当前计划的判定。
