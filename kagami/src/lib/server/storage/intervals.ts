import type { D1Database } from '@cloudflare/workers-types';

/** 查询 UTC 秒窗口，流量取窗口内两端，状态按半开区间计时。 */
export type Interval = { kind: 'stats' | 'traffic'; start: number; end: number };

// 仅在下一次预期汇报之前延续已观测状态，不能把未覆盖时间记作在线。
async function availability(db: D1Database, uuid: string, start: number, end: number, lower: number, period: number) {
	const rows = await db.prepare(`WITH spans AS (
		SELECT status, max(reported_at,?2) AS a,
			min(lead(reported_at,1,?3) OVER (ORDER BY reported_at),reported_at+?4,?3) AS b
		FROM probe_history WHERE device_uuid=?1 AND reported_at>=?5 AND reported_at<?3
	) SELECT status,sum(b-a) AS seconds FROM spans WHERE b>a GROUP BY status`)
		.bind(uuid, start, end, period, Math.max(lower, start - period)).all<{ status: number; seconds: number }>();
	const byStatus = new Map(rows.results.map(r => [r.status, r.seconds]));
	const normal = byStatus.get(8) ?? 0, degraded = byStatus.get(4) ?? 0, offline = byStatus.get(0) ?? 0;
	const covered = normal + degraded + offline;
	return { normal_seconds: normal, degraded_seconds: degraded, offline_seconds: offline,
		unknown_seconds: end - start - covered, coverage_ratio: covered / (end - start),
		availability_ratio: covered ? (normal + degraded) / covered : null,
		normal_ratio: covered ? normal / covered : null };
}

type Endpoint = { reported_at: number; total: string; segment: number };

// 各方向独立查找有效端点，不能从另一方向泄露隐藏样本的时间。
async function traffic(db: D1Database, uuid: string, key: 'u' | 'd', start: number, end: number) {
	const sql = `SELECT reported_at,json_extract(net,'$.${key}') AS total,json_extract(net,'$.${key}s') AS segment
		FROM probe_history WHERE device_uuid=? AND reported_at BETWEEN ? AND ?
		AND json_type(net,'$.${key}')='text' ORDER BY reported_at `;
	const [first, last] = await db.batch<Endpoint>(['ASC', 'DESC'].map(order =>
		db.prepare(sql + order + ' LIMIT 1').bind(uuid, start, end)));
	const a = first.results[0], b = last.results[0];
	const delta = a && b && a.reported_at < b.reported_at && a.segment != null && a.segment === b.segment
		? BigInt(b.total) - BigInt(a.total) : null;
	return { first_at: a?.reported_at ?? null, last_at: b?.reported_at ?? null,
		bytes: delta !== null && delta >= 0n ? delta.toString() : null };
}

/** 仅读取已授权的历史，lower 为仍保留的最早分钟起点。 */
export async function intervalData(db: D1Database, input: Interval & { uuid: string }, ids: string[], lower: number, period: number) {
	const { uuid, start, end } = input;
	if (input.kind === 'stats') return { start, end,
		stats: ids.length ? await availability(db, uuid, start, end, lower, period) : null };
	const directions = await Promise.all(ids.map(async id => {
		const tx = id === 'net.tx_total_bytes.trend';
		return [tx ? 'tx' : 'rx', await traffic(db, uuid, tx ? 'u' : 'd', Math.max(lower, start), end)];
	}));
	return { start, end, traffic: Object.fromEntries(directions) };
}
