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

/** 公开策略，模板 0 仅供单机继承。 */
export type DisplayPolicy = {
	permissions: number;
	whitelist: string[];
	blacklist: string[];
};

/** 校验全局或单机展示配置的单项值，拒绝未知 ID 和重复项。 */
export function validateDisplay(key: string, value: unknown, device = false) {
	if (key === 'permissions') {
		if (typeof value === 'number' && Number.isInteger(value) && value >= (device ? 0 : 1) && value <= 3) return;
	} else if ((key === 'whitelist' || key === 'blacklist') && Array.isArray(value) &&
		value.every(id => supported.has(id)) && value.length === new Set(value).size) return;
	throw new TypeError('无效的展示策略');
}

function apply(policy: DisplayPolicy, inherited?: Set<string>) {
	const base = policy.permissions === 0 ? inherited :
		policy.permissions === 3 ? supported : policy.permissions === 2 ? lowRisk : [];
	const allowed = new Set(base);
	for (const id of policy.whitelist) allowed.add(id);
	for (const id of policy.blacklist) allowed.delete(id);
	return allowed;
}

/** 计算单机最终公开集合，只有继承模板才使用全局策略，同层黑名单优先。 */
export function publicFields(device: DisplayPolicy, global: DisplayPolicy) {
	for (const key of ['permissions', 'whitelist', 'blacklist'] as const) validateDisplay(key, device[key], true);
	return apply(device, device.permissions === 0 ? apply(global) : undefined);
}
