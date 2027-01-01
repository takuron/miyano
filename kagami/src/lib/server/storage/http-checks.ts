import type { D1Database } from '@cloudflare/workers-types';
import type { Observation } from '../inspection/http-probe.ts';

/** 管理端可编辑的字段。周期为期望秒数，开关与可见性独立。 */
export type CheckConfig = {
	name: string; description: string | null; url: string; enabled: boolean;
	interval_s: number; style: number; visibility: number; sort_order: number;
};

/** D1 内部配置行。整数键、激活时间不能出现在 API 中。 */
export type CheckRow = Omit<CheckConfig, 'enabled'> & {
	enabled: number; id: number; public_id: string; revision: number; activated_ms: number;
};

/** 30 天窗口，以请求当前秒为右端点。 */
export const retention = 2592000;
const slots = 43201;
const slot = (second: number) => Math.floor(second / 60) % slots;
type Log = { observed_at: number; status: number; http_code: number };

/** 创建或按版本替换目标。口径改变时清理日志与版本更新在同一事务内生效。 */
export async function saveCheck(db: D1Database, config: CheckConfig, old?: CheckRow) {
	const values = [config.name, config.description, config.url, Number(config.enabled), config.interval_s,
		config.style, config.visibility, config.sort_order];
	if (!old) return db.prepare(`INSERT INTO http_checks
		(name,description,url,enabled,interval_s,style,visibility,sort_order,public_id,activated_ms)
		VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *`).bind(...values, crypto.randomUUID(), Date.now()).first<CheckRow>();
	const statements = [];
	if (old.url !== config.url || old.style !== config.style) {
		statements.push(db.prepare(`DELETE FROM http_check_logs WHERE check_id =
			(SELECT id FROM http_checks WHERE id=? AND revision=?)`).bind(old.id, old.revision));
	}
	statements.push(db.prepare(`UPDATE http_checks SET name=?,description=?,url=?,enabled=?,interval_s=?,
		style=?,visibility=?,sort_order=?,activated_ms=?,revision=revision+1 WHERE id=? AND revision=? RETURNING *`)
		.bind(...values, config.enabled && !old.enabled ? Date.now() : old.activated_ms, old.id, old.revision));
	const batch = await db.batch<CheckRow>(statements);
	return batch[batch.length - 1].results[0];
}

/** 按 UUID 定位配置。访客直达仅能读取两种公开级别。 */
export function readCheck(db: D1Database, id: string, admin: boolean) {
	return db.prepare('SELECT * FROM http_checks WHERE public_id=? AND visibility>=?')
		.bind(id, admin ? 0 : 1).first<CheckRow>();
}

/** 按配置版本删除，外键同步清除所有槽。 */
export async function deleteCheck(db: D1Database, old: CheckRow) {
	return (await db.prepare('DELETE FROM http_checks WHERE id=? AND revision=?')
		.bind(old.id, old.revision).run()).meta.changes === 1;
}

/** 提交前原子复核配置。相同分钟仅保留首点，迟到写入不得覆盖新圈。 */
export async function recordCheck(db: D1Database, id: string, revision: number, result: Observation) {
	const time = Math.floor(result.started / 1000);
	const now = Math.floor(Date.now() / 1000);
	if (time <= now - retention || time > now) return false;
	const write = await db.prepare(`INSERT INTO http_check_logs(check_id,slot,observed_at,status,http_code)
		SELECT id,?,?,?,? FROM http_checks WHERE public_id=? AND revision=? AND enabled=1
		ON CONFLICT(check_id,slot) DO UPDATE SET observed_at=excluded.observed_at,
		status=excluded.status,http_code=excluded.http_code
		WHERE excluded.observed_at/60 > http_check_logs.observed_at/60`)
		.bind(slot(time), time, result.status, result.code, id, revision).run();
	if (write.meta.changes) return true;
	// 区分幂等重放与异常的同分钟二次发起。诊断中不包含目标身份或请求信息。
	const previous = await db.prepare(`SELECT l.observed_at FROM http_check_logs l JOIN http_checks c ON c.id=l.check_id
		WHERE c.public_id=? AND c.revision=? AND c.enabled=1 AND l.slot=?`)
		.bind(id, revision, slot(time)).first<number>('observed_at');
	if (previous !== null && previous !== time && Math.floor(previous / 60) === Math.floor(time / 60)) {
		console.warn('HTTP 探测同一分钟重复发起，保留首个结果');
	}
	return false;
}

// 时间窗口为左开右闭。回绕时优先查新圈，主键范围外的槽不会参与排序或统计。
function segments(id: number, start: number, end: number) {
	const lo = slot(start + 1), hi = slot(end);
	return (lo <= hi ? [[lo, hi]] : [[0, hi], [lo, slots - 1]]).map(([a, b]) => ({
		where: 'FROM http_check_logs WHERE check_id=? AND slot BETWEEN ? AND ? AND observed_at>? AND observed_at<=?',
		args: [id, a, b, start, end]
	}));
}

function recent(db: D1Database, id: number, start: number, end: number, limit: number) {
	const parts = segments(id, start, end);
	const sql = parts.map(p => `SELECT * FROM (SELECT observed_at,status,http_code ${p.where}
		ORDER BY slot DESC LIMIT ${limit})`).join(' UNION ALL ');
	return db.prepare(`SELECT * FROM (${sql}) ORDER BY observed_at DESC LIMIT ${limit}`)
		.bind(...parts.flatMap(p => p.args));
}

/** 分页前先过滤可见性。列表与单项共用最近 30 点的批量读取。 */
export async function checkList(db: D1Database, admin: boolean, page: number, now: number, item?: CheckRow) {
	let rows: CheckRow[], total: number;
	if (item) {
		rows = [item];
		total = 1;
	} else {
		const where = admin ? '' : ' WHERE visibility=2';
		const [count, list] = await db.batch<CheckRow | { total: number }>([
			db.prepare('SELECT count(*) AS total FROM http_checks' + where),
			db.prepare('SELECT * FROM http_checks' + where + ' ORDER BY sort_order,public_id LIMIT 20 OFFSET ?')
				.bind((page - 1) * 20)
		]);
		total = (count.results[0] as { total: number }).total;
		rows = list.results as CheckRow[];
	}
	const logs = rows.length ? await db.batch<Log>(rows.map(row => recent(db, row.id, now - retention, now, 30))) : [];
	const items = rows.map((row, i) => {
		const { public_id: id, name, description, enabled, interval_s, style, visibility, sort_order, revision } = row;
		const points = logs[i].results.reverse().map(({ observed_at, status }) => ({ observed_at, status }));
		return { id, name, description, points,
			...(admin ? { enabled: !!enabled, interval_s, style, visibility, sort_order, revision } : {}) };
	});
	return { page, page_size: 20, total, items };
}

/** 读取至多 101 点，多出的一条仅用于判断是否还有下一页。 */
export async function checkLogs(db: D1Database, id: number, now: number, end: number) {
	return end <= now - retention ? [] : (await recent(db, id, now - retention, end, 101).all<Log>()).results;
}

/** 以原始秒边界分格。每格取最严重状态，平局时取最近的实际发起秒。 */
export async function checkDots(db: D1Database, id: number, now: number, start: number, end: number, points: number) {
	const width = end - start;
	const boundary = (i: number) => Math.floor(i * width / points);
	const times = Array.from({ length: points }, (_, i) => start + Math.floor((boundary(i) + boundary(i + 1)) / 2));
	const status = Array<number | null>(points).fill(null);
	const observed_at = Array<number | null>(points).fill(null);
	const from = Math.max(start, now - retention);
	if (from < end) {
		const parts = segments(id, from, end);
		const sql = parts.map(p => 'SELECT status,observed_at ' + p.where).join(' UNION ALL ');
		const rows = await db.prepare(`WITH logs AS (${sql})
			SELECT CAST(((observed_at-?)*?-1)/? AS INTEGER) AS i, status, MAX(observed_at) AS t
			FROM logs GROUP BY i,status`).bind(...parts.flatMap(p => p.args), start, points, width)
			.all<{ i: number; status: number; t: number }>();
		for (const row of rows.results) {
			if (row.status < (status[row.i] ?? Infinity)) {
				status[row.i] = row.status;
				observed_at[row.i] = row.t;
			}
		}
	}
	return { start, end, points, times, series: { 'status.trend': status }, observed_at };
}

/** 按全部实际样本统计，已收头的正文超时也计入 HTTP 可达。 */
export async function checkStats(db: D1Database, id: number, start: number, end: number) {
	const parts = segments(id, start, end);
	const sql = parts.map(p => 'SELECT status,http_code ' + p.where).join(' UNION ALL ');
	const row = await db.prepare(`SELECT COUNT(*) samples,COUNT(http_code) reachable,
		COUNT(CASE WHEN status=8 THEN 1 END) healthy,COUNT(CASE WHEN status=4 THEN 1 END) degraded,
		COUNT(CASE WHEN status=0 THEN 1 END) timeout FROM (${sql})`)
		.bind(...parts.flatMap(p => p.args)).first<Record<string, number>>();
	if (!row) throw new Error('HTTP 统计失败');
	return { start, end, ...row, health_ratio: row.samples ? row.healthy / row.samples : null,
		http_reachability_ratio: row.samples ? row.reachable / row.samples : null };
}

/** 冷启动按主键分页完整读取，增量提醒和发起前复核仅查指定 UUID。 */
export async function checkTargets(db: D1Database, ids?: string[]) {
	if (ids) {
		if (!ids.length) return [];
		return (await db.prepare(`SELECT * FROM http_checks WHERE enabled=1
			AND public_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all<CheckRow>()).results;
	}
	const rows: CheckRow[] = [];
	let after = 0;
	for (;;) {
		const page = await db.prepare('SELECT * FROM http_checks WHERE enabled=1 AND id>? ORDER BY id LIMIT 256')
			.bind(after).all<CheckRow>();
		rows.push(...page.results);
		if (page.results.length < 256) return rows;
		after = rows[rows.length - 1].id;
	}
}
