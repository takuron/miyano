import { catalog, curves, type Groups } from '../ingest/catalog.ts';

/** 当前版本可查询的快照字段，按完整 ID 排序。 */
export const currentIds = Object.keys(catalog).sort();

/** 趋势权限映射到已有的历史列和短键，状态独立保存在整列。 */
export const historyFields = new Map<string, { category: keyof Groups; key: string | null }>();
for (const [id, key] of Object.entries({ ...curves, 'net.tx_total_bytes': 'u', 'net.rx_total_bytes': 'd' })) {
	historyFields.set(id + '.trend', { category: catalog[id][0], key });
}
historyFields.set('status.trend', { category: 'sys', key: null });

/** 支持读取的全部历史 ID，独立于实际留存选择。 */
export const historyIds = [...historyFields.keys()].sort();

const supported = new Set([...currentIds, ...historyIds]);
// 字段总表修订 10 中已支持的 L0 项。新增字段须明确确认风险后才能进入默认模板。
const lowRisk = [
	'response_ms', 'edge.rtt_ms', 'agent.heartbeat_rtt_ms', 'agent.healthy', 'os.family',
	'location.country', 'cpu.arch', 'cpu.used_pct', 'mem.used_pct', 'swap.used_pct', 'disk.used_pct', 'disk.inode_used_pct'
];

const sensitive = new Set(['network.ipv4', 'network.ipv6', 'network.private_ip', 'system.hostname']);

// 本地手工维护，调整时核对公共模板及字段分级。监控模板只显式开放已审查的趋势。
const minimal = ['agent.healthy', 'cpu.used_pct', 'mem.used_pct', 'swap.used_pct', 'disk.used_pct'];
const standard = [
	...lowRisk, 'uptime_s', 'cpu.cores', 'load.avg', 'mem.total_bytes', 'mem.used_bytes',
	'swap.total_bytes', 'swap.used_bytes', 'disk.total_bytes', 'disk.used_bytes',
	'net.rx_bytes_per_s', 'net.tx_bytes_per_s'
];
const monitoring = [
	...standard, 'cpu.user_pct', 'cpu.system_pct', 'cpu.iowait_pct', 'cpu.steal_pct',
	'disk.read_bytes_per_s', 'disk.write_bytes_per_s', 'disk.read_iops', 'disk.write_iops',
	'net.rx_total_bytes', 'net.tx_total_bytes', 'status.trend', 'cpu.used_pct.trend',
	'cpu.steal_pct.trend', 'load.avg.trend', 'mem.used_pct.trend', 'swap.used_pct.trend',
	'disk.used_pct.trend', 'disk.read_bytes_per_s.trend', 'disk.write_bytes_per_s.trend',
	'net.rx_bytes_per_s.trend', 'net.tx_bytes_per_s.trend', 'net.rx_total_bytes.trend',
	'net.tx_total_bytes.trend', 'response_ms.trend', 'edge.rtt_ms.trend', 'agent.heartbeat_rtt_ms.trend'
];

/** 展示字段的公开风险级别，当前趋势均为 L1。 */
export function displayLevel(id: string) {
	return sensitive.has(id) ? 2 : lowRisk.includes(id) ? 0 : 1;
}

/** 全局与单机共用的基础模板，编号 0 单独表示单机继承。 */
export const displayTemplates = [
	{ id: 1, name: 'none', fields: [] },
	{ id: 2, name: 'default', fields: lowRisk },
	{ id: 3, name: 'all', fields: [...supported] },
	{ id: 4, name: 'minimal', fields: minimal },
	{ id: 5, name: 'standard', fields: standard },
	{ id: 6, name: 'monitoring', fields: monitoring }
].map(({ id, name, fields }) => ({
	id, name, fields: [...fields].sort(),
	max_level: fields.length ? Math.max(...fields.map(displayLevel)) : null,
	includes_trends: fields.some(field => historyFields.has(field))
}));

const templates = new Map(displayTemplates.map(template => [template.id, template.fields]));

/** 可供权限编辑的字段目录，历史状态没有可编辑的当前值权限。 */
export const displayFields = [
	...currentIds.map(id => ({
		id, category: catalog[id][0], level: displayLevel(id), kind: 'current',
		trend_id: historyFields.has(id + '.trend') ? id + '.trend' : undefined
	})),
	...historyIds.map(id => ({
		id, category: historyFields.get(id)!.category, level: displayLevel(id), kind: 'trend',
		current_id: id === 'status.trend' ? undefined : id.slice(0, -6)
	}))
];

/** 公开策略，模板 0 仅供单机继承。 */
export type DisplayPolicy = {
	permissions: number;
	whitelist: string[];
	blacklist: string[];
};

/** 校验全局或单机展示配置的单项值，拒绝未知 ID 和重复项。 */
export function validateDisplay(key: string, value: unknown, device = false) {
	if (key === 'permissions') {
		if (typeof value === 'number' && ((device && value === 0) || templates.has(value))) return;
	} else if ((key === 'whitelist' || key === 'blacklist') && Array.isArray(value) &&
		value.every(id => supported.has(id)) && value.length === new Set(value).size) return;
	throw new TypeError('无效的展示策略');
}

function apply(policy: DisplayPolicy, inherited?: Set<string>) {
	const base = policy.permissions === 0 ? inherited : templates.get(policy.permissions);
	const allowed = new Set(base);
	for (const id of policy.whitelist) allowed.add(id);
	for (const id of policy.blacklist) allowed.delete(id);
	return allowed;
}

/** 计算全局策略的公开集合，预览和单机继承共用。 */
export function globalFields(policy: DisplayPolicy) {
	for (const key of ['permissions', 'whitelist', 'blacklist'] as const) validateDisplay(key, policy[key]);
	return apply(policy);
}

/** 计算单机最终公开集合，只有继承模板才使用全局策略，同层黑名单优先。 */
export function publicFields(device: DisplayPolicy, global: DisplayPolicy) {
	for (const key of ['permissions', 'whitelist', 'blacklist'] as const) validateDisplay(key, device[key], true);
	return apply(device, device.permissions === 0 ? globalFields(global) : undefined);
}
