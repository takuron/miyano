import type { Fields } from './catalog.ts';

interface Progress {
	start?: number;
	end?: number;
	value?: number;
	segment?: number;
	resume_at?: number;
	total?: string;
}

const counters = ['tx_bytes', 'rx_bytes', 'tx_errors', 'rx_errors', 'tx_dropped', 'rx_dropped'];

/** 最新表中用于计算下一份区间增量的内部列。 */
export interface TrafficRow {
	traffic_state: string;
	tx_total_bytes: string;
	rx_total_bytes: string;
}

/** 将持久化的规范十进制字节数转换为精确整数。 */
function byteCount(value: string) {
	if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) {
		throw new TypeError('累计值不是非负十进制整数');
	}
	return BigInt(value);
}

function count(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 按完整计数键去重。仅对可信增量追加累计字段，原始区间不做改写。
 * @param net 本次新建的网络分类对象，函数就地补充累计值并删除孤立区间键
 * @param end 本次汇报的 UTC Unix 秒
 */
export function accumulateTraffic(previous: TrafficRow, net: Fields, end: number) {
	const state: Record<string, Progress> = JSON.parse(previous.traffic_state);
	const totals = {
		tx: byteCount(previous.tx_total_bytes),
		rx: byteCount(previous.rx_total_bytes)
	};
	const history: Fields = {};
	const start = net['net.window_start'];
	if (start !== undefined && (!count(start) || start === 0 || start >= end)) {
		throw new RangeError('无效的网络区间起点');
	}
	let hasCounter = false;
	for (const name of counters) {
		const key = 'net.' + name;
		const value = net[key];
		if (value === undefined) continue;
		if (!count(value)) throw new RangeError('无效的网络计数');
		if (start === undefined) {
			delete net[key];
			continue;
		}
		hasCounter = true;
		const direction = name === 'tx_bytes' ? 'tx' : name === 'rx_bytes' ? 'rx' : null;
		const old = state[key];
		const total = direction ? totals[direction] : byteCount(old?.total ?? '0');
		let delta = value;
		let segment = end;
		if (old?.resume_at !== undefined) {
			if (start < old.resume_at) continue;
		} else if (old && count(old.start) && count(old.end) && count(old.value)
			&& old.start > 0 && old.start < old.end && old.end < end) {
			// 相同起点只计延伸部分，其他重叠保留原进度并中断可差分区间。
			if (start === old.start && value >= old.value) {
				delta -= old.value;
				segment = old.segment ?? end;
			} else if (start === old.end) {
				segment = old.segment ?? end;
			} else if (start < old.end) {
				delete old.segment;
				continue;
			}
		} else if (old || total > 0n) {
			// 有累计但进度已丢失，记住本次终点，不能把旧区间再次计入。
			state[key] = { resume_at: end, total: old?.total };
			continue;
		}

		const next = total + BigInt(delta);
		state[key] = { start, end, value };
		if (direction) {
			totals[direction] = next;
			state[key].segment = segment;
			const short = direction === 'tx' ? 'u' : 'd';
			net[`net.${direction}_total_bytes`] = next.toString();
			history[short] = next.toString();
			history[short + 's'] = segment;
		} else {
			state[key].total = next.toString();
		}
	}
	if (!hasCounter) delete net['net.window_start'];
	return {
		history, traffic_state: JSON.stringify(state),
		tx_total_bytes: totals.tx.toString(), rx_total_bytes: totals.rx.toString()
	};
}
