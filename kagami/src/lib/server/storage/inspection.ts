import type { D1Database } from '@cloudflare/workers-types';

const limit = 30;
const slots = 43200;
const clock = "CAST(round(unixepoch('subsec') * 1000) AS INTEGER)";

/**
 * 在 stored 的同一批次冻结上一段缺报。即使首次巡查尚未运行，也可从旧接收时间重建已确认的区间。
 * @param receivedMs 上一份已保存报告的接收毫秒，仅在版本与写令牌校验通过时使用
 */
export function closeInspection(db: D1Database, uuid: string, token: string, revision: number, receivedMs: number) {
	return db.prepare(`WITH saved AS (
			SELECT d.device_uuid,CAST(?1 AS INTEGER) AS base,l.received_ms AS cutoff,d.inspection_from_ms AS start,
				d.expected_report_interval_s*1000 AS p,d.offline_after_periods AS x
			FROM probe_devices d JOIN probe_latest l USING(device_uuid)
			WHERE d.device_uuid=?2 AND l.write_token=?3 AND l.revision=?4
		)
		INSERT INTO probe_inspections(device_uuid,received_ms,from_ms,period_ms,offline_after,status,next_k,closed_ms)
		SELECT device_uuid,base,start,p,x,CASE WHEN cutoff-base>=p*x THEN 0 ELSE 4 END,
			max(1,(start-base+p-1)/p),cutoff
		FROM saved WHERE cutoff-base>=2*p AND cutoff>=start
		ON CONFLICT(device_uuid,received_ms) DO UPDATE SET closed_ms=excluded.closed_ms,
			from_ms=excluded.from_ms,period_ms=excluded.period_ms,offline_after=excluded.offline_after,
			status=excluded.status,next_k=CASE WHEN probe_inspections.from_ms=excluded.from_ms
				THEN probe_inspections.next_k ELSE excluded.next_k END
		WHERE probe_inspections.closed_ms IS NULL`).bind(receivedMs, uuid, token, revision);
}

// 先排除旧规则、已停收和完成的区间。每轮清理也有上限。
const obsolete = `
	SELECT i.device_uuid,i.received_ms FROM probe_inspections i JOIN probe_devices d USING(device_uuid)
	WHERE d.enabled=0 OR i.from_ms<>d.inspection_from_ms
		OR i.period_ms<>d.expected_report_interval_s*1000 OR i.offline_after<>d.offline_after_periods
		OR (closed_ms IS NOT NULL AND (i.next_k >= (closed_ms-i.received_ms)/period_ms
			OR closed_ms < ?1-2592000000))
	LIMIT ${limit}`;
const clean = `DELETE FROM probe_inspections WHERE (device_uuid,received_ms) IN (${obsolete})`;

// 仅在进入降级、离线时更新。避免从上一个规则生效前或保留窗口外开始逐点追赶。
const transitions = `WITH candidates AS (
	SELECT d.device_uuid,l.received_ms,d.inspection_from_ms AS start,
		d.expected_report_interval_s*1000 AS p,d.offline_after_periods AS x
	FROM probe_devices d JOIN probe_latest l USING(device_uuid)
	WHERE d.enabled=1 AND l.received_ms IS NOT NULL
		AND ?1-l.received_ms>=d.expected_report_interval_s*2000
), changes_due AS (
	SELECT c.*, CASE WHEN ?1-c.received_ms>=p*x THEN 0 ELSE 4 END AS observed
	FROM candidates c LEFT JOIN probe_inspections i USING(device_uuid,received_ms)
	WHERE i.status IS NULL OR (i.from_ms=c.start AND i.period_ms=c.p AND i.offline_after=c.x
		AND i.status=4 AND ?1-c.received_ms>=p*x)
	ORDER BY c.received_ms + p * CASE WHEN i.status IS NULL THEN 2 ELSE x END,c.device_uuid
	LIMIT ${limit}
)`;
const discover = `${transitions}
INSERT INTO probe_inspections(device_uuid,received_ms,from_ms,period_ms,offline_after,status,next_k)
SELECT device_uuid,received_ms,start,p,x,observed,max(1,(start-received_ms+p-1)/p)
FROM changes_due WHERE true
ON CONFLICT(device_uuid,received_ms) DO UPDATE SET status=excluded.status`;

// 绑定数值可能是 REAL，先转整数再整除。每个设备先取最早的欠项，再轮转。第 k 期必须等到第 k+1 期，恢复后截止时间不再推进。
const pending = `WITH RECURSIVE due AS (
	SELECT i.device_uuid,i.received_ms,period_ms,
		max(next_k, (CAST(?2 AS INTEGER)-i.received_ms+period_ms-1)/period_ms) AS first_k,
		(CAST(min(?1,coalesce(closed_ms,?1)) AS INTEGER)-i.received_ms)/period_ms AS stop_k
	FROM probe_inspections i JOIN probe_devices d USING(device_uuid) JOIN probe_latest l USING(device_uuid)
	WHERE d.enabled=1 AND i.from_ms=d.inspection_from_ms
		AND period_ms=d.expected_report_interval_s*1000 AND offline_after=d.offline_after_periods
		AND (i.closed_ms IS NOT NULL OR l.received_ms=i.received_ms)
)`;
const advance = `${pending}, earliest AS MATERIALIZED (
	SELECT * FROM due WHERE first_k<stop_k ORDER BY received_ms+first_k*period_ms,device_uuid LIMIT ${limit}
), points(uuid,base,k,last,p,round) AS (
	SELECT device_uuid,received_ms,first_k,stop_k,period_ms,0 FROM earliest
	UNION ALL SELECT uuid,base,k+1,last,p,round+1 FROM points WHERE k+1<last AND round+1<${limit}
), selected AS MATERIALIZED (
	SELECT * FROM points ORDER BY round,base+k*p,uuid LIMIT ${limit}
), spans AS MATERIALIZED (
	SELECT uuid,base,min(k) AS lo,max(k)+1 AS hi FROM selected GROUP BY uuid,base
)
UPDATE probe_inspections SET batch_id=?3,batch_start=lo,next_k=hi
FROM spans WHERE device_uuid=uuid AND received_ms=base
RETURNING next_k-batch_start AS count`;

// 仅复用较早周期的槽，整行替换会清空旧指标。同分钟真实报告无论先后都优先。
const fill = `WITH RECURSIVE points(device_uuid,base,p,x,k,stop) AS (
	SELECT device_uuid,received_ms,period_ms,offline_after,batch_start,next_k
	FROM probe_inspections WHERE batch_id=?1
	UNION ALL SELECT device_uuid,base,p,x,k+1,stop FROM points WHERE k+1<stop
), samples AS (
	SELECT device_uuid,(base+k*p+999)/1000 AS at_s,CASE WHEN k>=x THEN 0 ELSE 4 END AS status FROM points
)
INSERT OR REPLACE INTO probe_history(device_uuid,slot,reported_at,status)
SELECT s.device_uuid,(s.at_s/60)%${slots},s.at_s,s.status FROM samples s
WHERE NOT EXISTS (SELECT 1 FROM probe_history h WHERE h.device_uuid=s.device_uuid
	AND h.slot=(s.at_s/60)%${slots} AND h.reported_at/60>=s.at_s/60)`;

/**
 * 用一次 D1 原子批次更新超时区间、补写已过宽限期的状态并使序列缓存失效。
 * @param nowMs 巡查截止时间（UTC 毫秒），默认取 D1 时钟
 * @returns 状态变化、实际写入点数和是否需要下一轮继续检查
 */
export async function inspectDevices(db: D1Database, nowMs?: number) {
	const now = nowMs ?? await db.prepare(`SELECT ${clock} AS ms`).first<number>('ms');
	if (now === null || !Number.isSafeInteger(now) || now < 0) throw new RangeError('无效的巡查时间');
	const token = crypto.randomUUID();
	const lower = (Math.floor(now / 60000) - slots + 1) * 60000;
	const [cleaned, changed, progress, history] = await db.batch([
		db.prepare(clean).bind(now),
		db.prepare(discover).bind(now),
		db.prepare(advance).bind(now, lower, token),
		db.prepare(fill).bind(token),
		db.prepare(`UPDATE probe_devices SET history_revision=history_revision+1
			WHERE device_uuid IN (SELECT device_uuid FROM probe_inspections WHERE batch_id=?)`).bind(token)
	]);
	const processed = (progress.results as { count: number }[]).reduce((n, row) => n + row.count, 0);
	// 恰好用完整批时才核对剩余工作，不把没有积压的正常满批误报成降级。
	const full = cleaned.meta.changes === limit || processed === limit || changed.meta.changes === limit;
	const more = full && Boolean(await db.prepare(
		`SELECT EXISTS(${obsolete}) OR EXISTS(${transitions} SELECT 1 FROM changes_due)
			OR EXISTS(${pending} SELECT 1 FROM due WHERE first_k<stop_k) AS pending`
	).bind(now, lower).first('pending'));
	return { changed: changed.meta.changes, written: history.meta.changes, more };
}
