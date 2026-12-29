import { curves, catalog, allowsPeerField, type Fields, type Peer, type Groups } from './catalog.ts';
import { InvalidReport, parseFields } from './fields.ts';
import { accumulateTraffic, type TrafficRow } from './traffic.ts';
import type { Settings } from '../storage/settings.ts';

/** 已验签且通过封装检查的报告与 Board 收齐时间，两个时刻分别为 Unix 秒和毫秒。 */
export interface Snapshot {
	reported_at: number;
	received_ms: number;
	status: 0 | 4 | 8;
	data: readonly { k: string; v: string }[];
}

/** Board 从握手或 POST 请求取得的独立接入延迟，时间和延迟均为毫秒。 */
export interface EdgeObservation {
	at: number;
	source: 'post' | 'upgrade';
	rtt: number;
}

/** 检查独立接入观测，真实零值有效。 */
export function validateEdge(edge: EdgeObservation) {
	if (!Number.isSafeInteger(edge.at) || edge.at < 0 || !Number.isFinite(edge.rtt) || edge.rtt < 0
		|| !['post', 'upgrade'].includes(edge.source)) throw new RangeError('无效的接入观测');
}

/** 根据快照容量求百分比，明确零容量时不回退到原始百分比。 */
export function capacity(fields: Fields, prefix: string) {
	const bytes = (part: string) => {
		const n = fields[`${prefix}.${part}_bytes`];
		if (n === undefined) return undefined;
		if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new InvalidReport('容量无效');
		return BigInt(n);
	};
	const used = bytes('used');
	const available = bytes('available');
	const total = bytes('total') ?? (used !== undefined && available !== undefined ? used + available : undefined);
	if (total === 0n) return undefined;
	if (total !== undefined) {
		if ((used ?? 0n) > total || (available ?? 0n) > total ||
			(used !== undefined && available !== undefined && used + available !== total)) {
			throw new InvalidReport('容量字段不一致');
		}
		const actual = used ?? (available !== undefined ? total - available : undefined);
		if (actual !== undefined) return Number(actual * 100n) / Number(total);
	}
	return fields[prefix + '.used_pct'];
}

/**
 * 在去重和配额判定前校验全部业务字段。返回值可跨并发重试复用。
 * @throws InvalidReport 汇报时间、状态或业务值无效
 */
export function prepareSnapshot(report: Snapshot) {
	if (!Number.isSafeInteger(report.reported_at) || report.reported_at <= 0 ||
		!Number.isSafeInteger(report.received_ms) || report.received_ms < 0 ||
		![0, 4, 8].includes(report.status)) throw new InvalidReport('无效的快照时间或状态');

	const fields = parseFields(report.data);
	const sampled = fields['agent.sampled_at'];
	const start = fields['net.window_start'];
	if (sampled !== undefined && (sampled === 0 || Number(sampled) > report.reported_at)) {
		throw new InvalidReport('无效的采样时间');
	}
	if (start !== undefined && (start === 0 || Number(start) >= report.reported_at)) {
		throw new InvalidReport('无效的网络区间起点');
	}
	const percentages = ['mem', 'swap', 'disk'].map((prefix) => ({
		key: prefix + '.used_pct', value: capacity(fields, prefix)
	}));
	return {
		reported_at: report.reported_at,
		received_ms: report.received_ms,
		status: report.status,
		fields,
		percentages
	};
}

/** 使用本次候选快照和最新的去重进度构造分类、摘要和历史点。 */
export function buildSnapshot(
	report: ReturnType<typeof prepareSnapshot>, previous: TrafficRow, settings: Settings, edge: EdgeObservation | null, peer?: Peer
) {
	const latest: Groups = {};
	// Agent 提供的延迟仍先完成业务校验，禁用时从本次快照、摘要和曲线一起省略。
	for (const [key, value] of Object.entries(report.fields)) {
		if (settings.collection_blacklist.includes(key)) continue;
		(latest[catalog[key][0]] ??= {})[key] = value;
	}
	// 仅补入当前连接允许的属性，先过滤再生成摘要。
	for (const [key, value] of Object.entries(peer ?? {})) {
		if (allowsPeerField(key, settings)) {
			(latest[catalog[key][0]] ??= {})[key] = value;
		}
	}
	if (edge) (latest.latency ??= {})['edge.rtt_ms'] = edge.rtt;
	const traffic = accumulateTraffic(previous, latest.net ?? {}, report.reported_at);
	const history: Groups = { net: traffic.history };
	const summary: Fields = {};
	const values = Object.assign({}, ...Object.values(latest)) as Fields;

	// 只将推导使用率写入摘要和曲线，不伪造或改写原始容量。
	for (const { key, value } of report.percentages) {
		if (value === undefined) delete values[key];
		else values[key] = value;
	}
	for (const key of settings.summary_fields) {
		if (values[key] !== undefined) summary[key] = values[key];
	}
	for (const key of settings.history_fields) {
		const value = values[key];
		if (value === undefined) continue;
		if (key === 'edge.rtt_ms' && (!edge || edge.at > report.received_ms ||
			Math.floor(edge.at / 60000) !== Math.floor(report.reported_at / 60))) continue;
		(history[catalog[key][0]] ??= {})[curves[key]] = Array.isArray(value) ? value[0] : value;
	}
	return { latest, history, summary, traffic };
}
