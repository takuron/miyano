# MiyaNoKagami 机器展示与公开权限

**实现状态：公开策略和读取过滤已实现，管理界面尚未实现。** 设备主表与[接收和存储](database.md)已接入。[读取 API](../api/query.md) 已按此策略执行过滤。公开权限只限制公开读取，不改变 Agent 的发送授权、Board 的接收、历史写入或 ACK。

## 1. 设备主表 `probe_devices`

每台已登记机器一行。数据库默认私有且启用接收。[单机管理 API](../api/device-admin.md) 登记时要求明确提交名称、接收开关和可见性，不自动使用主机名。隐藏设备不修改 `enabled`。上报和重传均不改写主表。

| 列 | D1 类型与默认值 | 含义 |
|---|---|---|
| `device_uuid` | TEXT 主键，必填 | 登记时确定的规范小写 UUID，快照、历史和凭证均以它为外键，删除时级联 |
| `enabled` | INTEGER，默认 1 | 1 接收上报，0 停止接收，独立于可见性 |
| `expected_report_interval_s` | INTEGER，默认 300 | 期望汇报周期，单位秒，至少 60 |
| `offline_after_periods` | INTEGER，默认 3 | 离线周期数，至少 3，见[巡查规则](../api/query.md#展示状态与巡查) |
| `inspection_from_ms` | INTEGER，默认 0 | 内部补点起点，UTC 毫秒，不进入管理表单 |
| `history_revision` | INTEGER，默认 0 | 内部历史缓存修订号，独立于配置版本 |
| `name` | TEXT，可空 | 私有时可暂不命名，公开和非列表公开均要求非空名称 |
| `description`、`group_name` | 各为 TEXT，可空 | 简介、分组 |
| `region`、`location`、`provider` | 各为 TEXT，可空 | 地区代码、位置、服务商 |
| `tags` | TEXT，默认 `[]` | JSON 字符串数组 |
| `sort_order` | INTEGER，默认 0 | 升序，值相同按 UUID 排序 |
| `visibility` | INTEGER，默认 0 | 0 私有、1 非列表公开、2 公开 |
| `permissions` | INTEGER，默认 0 | 0 继承、1 不选任何可选字段、2 默认、3 全部、4 精简、5 标准、6 综合监控 |
| `whitelist`、`blacklist` | 各为 TEXT，默认 `[]` | 允许或禁止公开的完整字段 ID 数组 |
| `asset_metadata` | TEXT，可空 | 预留 JSON 对象，不实现资产管理，不进入公开响应 |
| `revision` | INTEGER，默认 1 | 修改时核对旧版本并递增 |
| `updated_at` | INTEGER，默认 `unixepoch()` | 最近修改的 UTC Unix 秒 |

数据库约束枚举范围和 JSON 容器类型。服务端写入方法校验权限数组、字段 ID 和去除空白后的名称。私有设备不进入公开查询。非列表公开设备不进入公开列表、搜索或汇总，知道 UUID 即可访问其公开详情与授权曲线。公开设备同时允许列表和详情访问。可见设备的展示资料和当前状态属于基本信息，名单只控制可选数据。未上报与声明离线分开表示。

## 2. 全局默认值和单机覆盖

复用 [board_settings](settings.md)，使用 `display` 类别。三项配置按 JSON 值存储，不向设备复制。首次启用无需给已有设备批量写入配置。

| key | 缺省值 | 规则 |
|---|---|---|
| `permissions` | `2` | 允许 1～6，全局不能再继承 |
| `whitelist` | `[]` | 全局额外允许的字段 ID |
| `blacklist` | `[]` | 全局排除的字段 ID |

按同一份 D1 配置判定，组合修改应原子提交。缺少配置项使用缺省值。配置损坏或读取失败时不放行私有数据。固定设置支持按版本保存和重置 `display` 的单项。权限读取直查 D1，收紧策略后不得复用旧公开响应。

| 编号 | 模板 | 可选字段范围 |
|---|---|---|
| 1 | none | 空集 |
| 2 | default | 当前支持的 L0 字段 |
| 3 | all | 全部支持字段，含 L2 和趋势 |
| 4 | minimal | 探针健康状态和 CPU、内存、Swap、磁盘使用率 |
| 5 | standard | 默认加运行时间、核心数、负载、容量和实时网速 |
| 6 | monitoring | 标准加 CPU 分项、磁盘 IO、累计流量和 16 项历史权限 |

字段清单由[本地展示模块](../../src/lib/server/storage/display.ts)手工维护，可用[模板与字段接口](../api/settings.md#2-展示编辑)读取完整 ID。调整字段分级或模板时同步修订只读版本。单独构建面板无需协议目录。

1. 选择基础模板，未知及未实现的字段不开放。名单只匹配完整 ID。
2. 全局结果为（全局模板 ∪ 全局白名单）− 全局黑名单。
3. 机器选择 0 时，以全局结果为基础。选择 1～6 时直接以所选模板为基础，不继承全局名单。
4. 机器结果为（基础集合 ∪ 机器白名单）− 机器黑名单。同层黑名单优先，单机白名单可覆盖全局黑名单。

例如全局选 2，允许 `cpu.used_pct.trend`，禁止 `cpu.arch`。机器 A 继承并禁止 `cpu.used_pct.trend`，访客能看到 CPU 使用率当前值，看不到它的历史曲线或 CPU 架构。机器 B 继承并允许 `cpu.arch`，访客还可以看到架构和使用率曲线。机器 C 选 1 并只允许 `mem.used_pct`，访客仅能看到基本信息和内存使用率。

后续管理界面计划提供继承、允许、禁止三态，选择继承时从两份单机名单移除。保存全局或单机设置前，若会公开 L2 数据，列出受影响的字段和设备并警告。切换可见性、启用全部模板、移除黑名单等路径也需要提示。L2 允许公开。选择全部后，后续版本新增的展示字段也可能自动公开。

## 3. 当前值与历史共用一套规则

首页、详情、字段权限、最近历史、趋势和状态点图共用[数据查询 API](../api/query.md)。不传 Access JWT 时按公开策略过滤。携带有效管理员 Access JWT 且会话通过验证时，按所请求的字段和范围读取任意机器，跳过可见性、模板和名单。无效凭证返回错误。单机字段权限接口只返回可查询的当前和历史 ID，不读取指标、摘要或历史来判断有无数据。取数接口的 `field_status` 数组只列被拒绝的字段 ID，缺值直接返回 null。全量机器列表固定为风格 0，分页列表默认使用风格 0，每行仅含 UUID、名称、简介和展示状态。内部摘要不能整行直接返回。遵守 [SSR 访问边界](../api/http.md#11-ssr-访问边界)，公开页面调用查询接口时不转发管理员凭证。

[字段总表](https://github.com/takuron/miyano/blob/main/protocol/reference/field-registry.md)在原组内为有历史的变量登记同名 `.trend` 权限。当前值和曲线互不授权。趋势为 L1，默认隐藏。授权趋势可能通过最新历史点暴露当前读数，管理界面应提示这一点。

| 当前值 | 历史权限 | 历史来源 |
|---|---|---|
| `cpu.used_pct` | `cpu.used_pct.trend` | `cpu` 中的 `c` |
| `load.avg` | `load.avg.trend` | `cpu` 中的 `l`，仅 1 分钟分量 |
| `net.rx_total_bytes` | `net.rx_total_bytes.trend` | `net` 中的 `d`，区间差分也检查该权限 |
| `status` | `status.trend` | Board 认定的历史状态，包含[缺报补点](inspection.md)。没有记录时留空 |

按[历史表映射](database.md#52-默认历史指标)读取 13 条可选曲线、2 条累计流量及单独保存的历史状态。三种延迟仍从 `latency` 读取。趋势 ID 不写入快照、历史 JSON 或 `probe.history_fields`。后者继续使用原始 ID 控制留存。权限变更适用于已有记录，未留存的点保持缺失。按字段过滤后再计算可公开的曲线和统计，不返回未授权序列的时间点、内部连续段标记或原始历史行。

## 配置示例

仅在受信任的后端代码中调用[存储方法](../../src/lib/server/storage/index.ts)。页面仍须经请求专属 API 客户端，单机配置可通过[管理接口](../api/device-admin.md)写入，全局配置可通过[设置接口](../api/settings.md)整组写入。以下示例中的 `uuid` 和 `revision` 分别取自已登记设备的 UUID 和主表版本。

```ts
import { readCategoryFresh, saveDisplayPolicy, saveDeviceDisplay } from './src/lib/server/storage/index.ts';

const global = await readCategoryFresh(db, 'display');
global.values.permissions = 2;
global.values.whitelist = ['cpu.used_pct.trend'];
if (!await saveDisplayPolicy(db, global)) throw new Error('全局策略已变化，请重读');

const saved = await saveDeviceDisplay(db, uuid, revision, {
    name: '东京一号',
    visibility: 2,
    permissions: 0,
    whitelist: ['mem.used_pct.trend'],
    blacklist: ['cpu.arch']
});
if (!saved) throw new Error('设备不存在或配置已变化，请重读');
```

两次调用分别原子提交。全局方法同时替换三项，单机方法同时替换名称、可见性、模板和两个名单，保留其他设备资料。模板 3 可公开主机名、私网地址等 L2 数据，后端调用前应核对授权范围。
