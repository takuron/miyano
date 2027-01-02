# 可选字段权限模板

[参考 JSON](permission-templates.json) 修订 1，字段分级见[字段总表](field-registry.md)。模板用于本地选择可选字段，不进入 v1 报文。两端可以独立选择模板。Board 授权访客查看某个指标，不能让 Agent 发送它。

| 编号 | 名称 | 初始范围 |
|---|---|---|
| 1 | `none` | 空集，保留协议必需信息或可见设备的基本资料和状态 |
| 2 | `default` | 已支持的 L0 字段，Board 全局缺省值 |
| 3 | `all` | 本端支持的全部可选字段，包括 L2 和未来新增字段 |
| 4 | `minimal` | 探针健康状态及 CPU、内存、Swap、磁盘使用率 |
| 5 | `standard` | 默认范围加运行时间、核心数、负载、资源容量和实时网速 |
| 6 | `monitoring` | 标准范围加 CPU 分项、磁盘 IO、累计流量和明确列出的历史权限 |

[Kagami 的展示策略](../../kagami/docs/backend/display.md)已支持六种模板。编号 0 仅用于单机继承全局结果。[Suzu 配置](../../suzu/docs/guide/config.md)目前只接受 `none`、`default`、`all` 三个名称。不要将新增名称或数字填入 Suzu 配置。

## 选择规则

1. 每个模板有唯一名称和正整数 `id`。指定 `base`（`empty`、`L0`、`all`）或用 `extends` 引用另一模板，二选一，不允许循环。
2. 合并可选的 `include`，再移除 `exclude`。列表只写已登记的完整 ID，省略视为空数组。取结果与本端支持的字段集合的交集。Agent 只考虑可发送字段，Board 另有接入观测、累计量和趋势。当前值与趋势独立授权。
3. 使用时加入用户白名单，再移除黑名单。Board 先算全局结果，再按设备是否继承选择基础集合，最后应用单机名单。单机白名单可覆盖全局黑名单。
4. 只有 `all` 默认包括主机名和 IP 地址等 L2 字段。白名单仍可显式开放 L2。历史曲线可能暴露最新值，开放前应复核已有记录。

## 手工维护

JSON 仅供实现参考。构建、测试和运行均不依赖跨目录读取，也没有模板生成步骤。调整模板时修改参考 JSON、递增修订号，手工同步[展示实现](../../kagami/src/lib/server/storage/display.ts)、[只读版本](../../kagami/src/lib/server/api/settings.ts)和[管理接口测试](../../kagami/tests/device-admin.test.mjs)。例如调整 `standard` 也会影响继承它的 `monitoring`，只希望影响后者时在后者单独增减。新增指标时核对风险等级、字段来源和各模板实际公开范围。新增编号还要更新设备表约束。Suzu 将来采用更多模板时单独维护[发送策略](../../suzu/src/report/policy.rs)。
