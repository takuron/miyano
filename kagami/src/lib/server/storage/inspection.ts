import type { D1Database } from '@cloudflare/workers-types';

/** 当前启用设备的巡查依据。时间和周期使用毫秒，未收到报告时 r 为空。 */
export type InspectionTarget = { uuid: string; r: number | null; start: number; p: number; x: number };

/** 待补点绑定发现时的设备、收报时间、规则和缺报期号，不带任何指标。 */
export type PendingPoint = [uuid: string, r: number, start: number, p: number, x: number, k: number];

const columns = `SELECT d.device_uuid AS uuid,l.received_ms AS r,d.inspection_from_ms AS start,
	d.expected_report_interval_s*1000 AS p,d.offline_after_periods AS x`;

/** 首次和保底校验按主键分页加载，平时仅按到期或变更的 UUID 批量查找。 */
export async function readTargets(db: D1Database, ids?: string[]) {
	const rows: InspectionTarget[] = [];
	const size = 512;
	if (ids) {
		// 单条语句最多绑定 100 项，直接按主键查找以避免额外遍历 JSON 虚表。
		const chunk = 100;
		for (let i = 0; i < ids.length; i += chunk) {
			const part = ids.slice(i, i + chunk);
			const result = await db.prepare(columns + `
				FROM (VALUES ${part.map(() => '(?)').join(',')}) ids CROSS JOIN probe_devices d CROSS JOIN probe_latest l
				WHERE d.device_uuid=ids.column1 AND l.device_uuid=d.device_uuid AND d.enabled=1`)
				.bind(...part).all<InspectionTarget>();
			rows.push(...result.results);
		}
	} else {
		let after = '';
		for (;;) {
			const result = await db.prepare(columns + `
				FROM probe_devices d JOIN probe_latest l USING(device_uuid)
				WHERE d.enabled=1 AND d.device_uuid>? ORDER BY d.device_uuid LIMIT ?`)
				.bind(after, size).all<InspectionTarget>();
			rows.push(...result.results);
			if (result.results.length < size) break;
			after = rows[rows.length - 1].uuid;
		}
	}
	return rows;
}

// 同一批次先标记有空槽的设备，再填历史。两条语句共用条件，失败时一起回滚。
// 以小批候选驱动主键查找，恢复、改规则、停收和已写入的分钟都直接跳过。
const eligible = `WITH candidates AS (
	SELECT value->>0 AS uuid,value->>1 AS r,value->>2 AS start,value->>3 AS p,
		value->>4 AS x,value->>5 AS k FROM json_each(?1)
), points AS (
	SELECT uuid,(r+k*p+999)/1000 AS at_s,CASE WHEN k>=x THEN 0 ELSE 4 END AS status
	FROM candidates c CROSS JOIN probe_devices d CROSS JOIN probe_latest l
	WHERE d.device_uuid=c.uuid AND l.device_uuid=c.uuid AND d.enabled=1 AND l.received_ms=c.r
		AND d.inspection_from_ms=c.start AND d.expected_report_interval_s*1000=c.p
		AND d.offline_after_periods=c.x AND k>=1 AND r+k*p>=start
		AND r+(k+1)*p<=?2 AND r+(k+3)*p>?2
), missing AS (
	SELECT uuid,at_s,(at_s/60)%43200 AS slot,status FROM points s
	WHERE at_s/60>CAST(?2 AS INTEGER)/60000-43200 AND NOT EXISTS (
		SELECT 1 FROM probe_history h WHERE h.device_uuid=s.uuid AND h.slot=(s.at_s/60)%43200
			AND h.reported_at/60>=s.at_s/60)
)`;

/** 按本轮 UTC 毫秒截止时间原子复核补点，返回实际写入的历史点数与事件提醒。 */
export async function writePoints(db: D1Database, points: PendingPoint[], now: number) {
	if (!points.length) return { written: 0, events: false };
	const input = JSON.stringify(points);
	const [, result] = await db.batch([
		db.prepare(eligible + ` UPDATE probe_devices SET history_revision=history_revision+1
			WHERE device_uuid IN (SELECT uuid FROM missing)`).bind(input, now),
		db.prepare(eligible + ` INSERT OR REPLACE INTO probe_history(device_uuid,slot,reported_at,status)
			SELECT uuid,slot,at_s,status FROM missing ORDER BY uuid,at_s RETURNING slot`).bind(input, now)
	]);
	// D1 的 changes 包含触发器更新，只统计真正写入的历史点。
	const written = result.results.length;
	// 每点至多一次基线更新，超出部分表示有事件。提醒仅作加速，丢失时按游标恢复。
	return { written, events: result.meta.changes > 2 * written };
}

/** 计划点先向上取整到秒，再取 UTC 分钟，与写入 SQL 的 reported_at 一致。 */
export function pointMinute(atMs: number) {
	return Math.floor(Math.ceil(atMs / 1000) / 60);
}

/** 按候选点的 UTC 分钟生成队列与恢复查询共同使用的去重键。 */
export function pointKey([uuid, r, , p, , k]: PendingPoint) {
	return uuid + '/' + pointMinute(r + k * p);
}

/**
 * 重建时批量检查候选分钟槽。已有同分钟记录或更新一圈的记录都不可覆盖。
 * 正常设备没有候选，不发起历史查询。提交时仍须执行 writePoints 的原子校验。
 */
export async function occupiedPoints(db: D1Database, candidates: PendingPoint[]) {
	const occupied = new Set<string>();
	for (let i = 0; i < candidates.length; i += 512) {
		const batch = candidates.slice(i, i + 512);
		const keys = batch.map(([uuid, r, , p, , k]) => [uuid, pointMinute(r + k * p)]);
		const result = await db.prepare(`WITH candidates AS (
			SELECT value->>0 AS uuid, value->>1 AS minute FROM json_each(?)
		) SELECT c.uuid,c.minute FROM candidates c CROSS JOIN probe_history h
			WHERE h.device_uuid=c.uuid AND h.slot=c.minute%43200 AND h.reported_at/60>=c.minute`)
			.bind(JSON.stringify(keys)).all<{ uuid: string; minute: number }>();
		for (const row of result.results) occupied.add(row.uuid + '/' + row.minute);
	}
	return occupied;
}
