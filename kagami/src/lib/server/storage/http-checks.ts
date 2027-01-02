import type { HttpCache } from './http-cache.ts';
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
	const reset = old.url !== config.url || old.style !== config.style;
	if (reset) {
		statements.push(db.prepare(`DELETE FROM http_check_logs WHERE check_id =
			(SELECT id FROM http_checks WHERE id=? AND revision=?)`).bind(old.id, old.revision));
	}
	statements.push(db.prepare(`UPDATE http_checks SET name=?,description=?,url=?,enabled=?,interval_s=?,
		style=?,visibility=?,sort_order=?,activated_ms=?,revision=revision+1
		${reset ? ',last_logged_at=NULL,last_logged_status=NULL' : ''} WHERE id=? AND revision=? RETURNING *`)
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
		.bind(old.id, old.revision).run()).meta.changes > 0;
}

/** 一批结果共用一次 D1 提交，每项仍独立校验目标版本和环形槽。返回实际写入数。 */
export async function recordChecks(db: D1Database, items: readonly { id: string; revision: number; result: Observation }[], onEvent?: () => void) {
	const now = Math.floor(Date.now() / 1000);
	const valid = items.map(({ id, revision, result }) => ({
		id, revision, result, time: Math.floor(result.started / 1000)
	})).filter(({ time }) => time > now - retention && time <= now);
	if (!valid.length) return 0;
	const writes = await db.batch(valid.map(({ id, revision, result, time }) =>
		db.prepare(`INSERT INTO http_check_logs(check_id,slot,observed_at,status,http_code)
			SELECT id,?,?,?,? FROM http_checks WHERE public_id=? AND revision=? AND enabled=1
			ON CONFLICT(check_id,slot) DO UPDATE SET observed_at=excluded.observed_at,
			status=excluded.status,http_code=excluded.http_code
			WHERE excluded.observed_at/60 > http_check_logs.observed_at/60`)
			.bind(slot(time), time, result.status, result.code, id, revision)));
	// 每项最多写一条日志和一次基线，触发器另写事件时才提醒。
	if (writes.some(w => w.meta.changes > 2)) onEvent?.();
	let written = 0;
	for (const [i, write] of writes.entries()) {
		if (write.meta.changes) {
			written++;
			continue;
		}
		const { id, revision, time } = valid[i];
		// 区分幂等重放与异常的同分钟二次发起。诊断中不包含目标身份或请求信息。
		const previous = await db.prepare(`SELECT l.observed_at FROM http_check_logs l JOIN http_checks c ON c.id=l.check_id
			WHERE c.public_id=? AND c.revision=? AND c.enabled=1 AND l.slot=?`)
			.bind(id, revision, slot(time)).first<number>('observed_at');
		if (previous !== null && previous !== time && Math.floor(previous / 60) === Math.floor(time / 60)) {
			console.warn('HTTP 探测同一分钟重复发起，保留首个结果');
		}
	}
	return written;
}

/** 单条提交沿用批量写入的版本与分钟槽校验。 */
export async function recordCheck(db: D1Database, id: string, revision: number, result: Observation) {
	return await recordChecks(db, [{ id, revision, result }]) > 0;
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

type Point = Pick<Log, 'observed_at' | 'status'>;
const validStatus = (s: number) => s === 0 || s === 4 || s === 8;

// 每个目标单独缓存最近点。先完成 D1 权限过滤，再批量回源未命中的目标。
async function listPoints(db: D1Database, rows: CheckRow[], now: number, cache: HttpCache) {
	const entries = rows.map(row => cache(row, 'recent', 60));
	const points = await Promise.all(entries.map(async entry => {
		const data = await entry.get<Point[]>();
		if (!Array.isArray(data) || data.length > 30 ||
			!data.every(p => p && validStatus(p.status) && Number.isSafeInteger(p.observed_at) && p.observed_at <= now)) return null;
		return data.filter(p => p.observed_at > now - retention).map(({ observed_at, status }) => ({ observed_at, status }));
	}));
	const missing = rows.flatMap((_, i) => points[i] ? [] : [i]);
	if (missing.length) {
		const logs = await db.batch<Log>(missing.map(i => recent(db, rows[i].id, now - retention, now, 30)));
		await Promise.all(missing.map((index, i) => {
			points[index] = logs[i].results.reverse().map(({ observed_at, status }) => ({ observed_at, status }));
			return entries[index].put(points[index]);
		}));
	}
	return points;
}

/** 分页前先过滤可见性。列表与单项共用最近 30 点的批量读取。 */
export async function checkList(db: D1Database, admin: boolean, page: number, now: number, cache: HttpCache, item?: CheckRow) {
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
	const history = await listPoints(db, rows, now, cache);
	const items = rows.map((row, i) => {
		const { public_id: id, name, description, enabled, interval_s, style, visibility, sort_order, revision } = row;
		const points = history[i]!;
		return { id, name, description, points,
			...(admin ? { enabled: !!enabled, interval_s, style, visibility, sort_order, revision } : {}) };
	});
	return { page, page_size: 20, total, items };
}

/** 读取至多 101 点，多出的一条仅用于判断是否还有下一页。 */
export async function checkLogs(db: D1Database, id: number, now: number, end: number) {
	return end <= now - retention ? [] : (await recent(db, id, now - retention, end, 101).all<Log>()).results;
}

/** 精确按秒分格。滚动窗口仅在没有样本跨格或过期时复用已聚合的历史。 */
export async function checkDots(db: D1Database, row: CheckRow, now: number, start: number, end: number,
	points: number, cache: HttpCache, rolling: boolean) {
	const width = end - start;
	const boundary = (i: number) => start + Math.floor(i * width / points);
	const times = Array.from({ length: points }, (_, i) => Math.floor((boundary(i) + boundary(i + 1)) / 2));
	const from = Math.max(start, now - retention);
	const ttl = width <= 86400 ? 60 : width <= 604800 ? 300 : 1800;
	const entry = cache(row, `dots:${rolling ? 'live' : end}:${width}:${points}`, ttl);
	type Columns = { status: (number | null)[]; observed_at: (number | null)[] };
	const hit = await entry.get<Columns>();
	if (hit && Array.isArray(hit.status) && hit.status.length === points &&
		Array.isArray(hit.observed_at) && hit.observed_at.length === points && hit.status.every((s, i) => {
			const t = hit.observed_at[i];
			return s === null ? t === null : validStatus(s) && t !== null && Number.isSafeInteger(t) &&
				t > Math.max(from, boundary(i)) && t <= boundary(i + 1);
		})) {
		return { start, end, points, times, series: { 'status.trend': hit.status }, observed_at: hit.observed_at };
	}
	const status = Array<number | null>(points).fill(null);
	const observed_at = Array<number | null>(points).fill(null);
	if (from < end) {
		const parts = segments(row.id, from, end);
		const sql = parts.map(p => 'SELECT status,observed_at ' + p.where).join(' UNION ALL ');
		const rows = await db.prepare(`WITH logs AS (${sql})
			SELECT CAST(((observed_at-?)*?-1)/? AS INTEGER) AS i, status, MAX(observed_at) AS t,
			MIN(observed_at) AS first FROM logs GROUP BY i,status`).bind(...parts.flatMap(p => p.args), start, points, width)
			.all<{ i: number; status: number; t: number; first: number }>();
		let until = now + ttl;
		for (const sample of rows.results) {
			// 每一格任意状态的首个样本越过左边界时，原来的最严重值就可能改变。
			const { i, first } = sample;
			until = Math.min(until, first + retention);
			if (rolling) until = Math.min(until, now + first - boundary(i));
			if (sample.status < (status[i] ?? Infinity)) {
				status[i] = sample.status;
				observed_at[i] = sample.t;
			}
		}
		await entry.put({ status, observed_at }, until);
	}
	return { start, end, points, times, series: { 'status.trend': status }, observed_at };
}

type Counts = { samples: number; reachable: number; healthy: number; degraded: number; timeout: number };

/** 统计窗口按当前秒滚动，首个样本移出窗口时提前失效。只缓存计数。 */
export async function checkStats(db: D1Database, row: CheckRow, start: number, end: number, cache: HttpCache) {
	const entry = cache(row, 'stats:' + (end - start), 300);
	let counts = await entry.get<Counts>();
	if (!counts || ![counts.samples, counts.reachable, counts.healthy, counts.degraded, counts.timeout]
		.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 43201) || counts.reachable > counts.samples ||
		counts.healthy + counts.degraded + counts.timeout !== counts.samples) {
		const parts = segments(row.id, start, end);
		const sql = parts.map(p => 'SELECT observed_at,status,http_code ' + p.where).join(' UNION ALL ');
		const result = await db.prepare(`SELECT COUNT(*) samples,COUNT(http_code) reachable,MIN(observed_at) oldest,
			COUNT(CASE WHEN status=8 THEN 1 END) healthy,COUNT(CASE WHEN status=4 THEN 1 END) degraded,
			COUNT(CASE WHEN status=0 THEN 1 END) timeout FROM (${sql})`)
			.bind(...parts.flatMap(p => p.args)).first<Counts & { oldest: number | null }>();
		if (!result) throw new Error('HTTP 统计失败');
		const { oldest, ...data } = result;
		counts = data;
		await entry.put(counts, oldest === null ? undefined : end + oldest - start);
	}
	const { samples, reachable, healthy, degraded, timeout } = counts;
	return { start, end, samples, reachable, healthy, degraded, timeout,
		health_ratio: samples ? healthy / samples : null, http_reachability_ratio: samples ? reachable / samples : null };
}

/** 出站前按指定 UUID 直读当前配置，不查询日志或展示缓存。 */
export async function checkTargets(db: D1Database, ids: string[]) {
	if (!ids.length) return [];
	return (await db.prepare(`SELECT * FROM http_checks WHERE enabled=1
		AND public_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all<CheckRow>()).results;
}

/** 仅在排期时读取最近两轮是否执行过，0、4、8 均算已执行。 */
export type ScheduleTarget = CheckRow & { recent: number };

/** 初始化按主键分页，增量只查指定 UUID。now 和 tick 为毫秒，窗口包含两端的整秒。 */
export async function scheduleTargets(db: D1Database, now: number, tick: number, ids?: string[]) {
	if (ids?.length === 0) return [];
	const end = Math.floor(now / 1000);
	const start = Math.max(0, end - 2 * (tick / 1000), end - retention + 1);
	const lo = slot(start), hi = slot(end);
	const bounds = lo <= hi ? [[lo, hi]] : [[0, hi], [lo, slots - 1]];
	const exists = bounds.map(() => `EXISTS(SELECT 1 FROM http_check_logs WHERE check_id=h.id
		AND slot BETWEEN ? AND ? AND observed_at BETWEEN ? AND ?)`).join(' OR ');
	const args = bounds.flatMap(([a, b]) => [a, b, start, end]);
	const sql = `SELECT h.*,(${exists}) AS recent FROM http_checks h WHERE enabled=1 AND ` +
		(ids ? 'public_id IN (SELECT value FROM json_each(?)) ORDER BY id' : 'id>? ORDER BY id LIMIT 256');
	const rows: ScheduleTarget[] = [];
	let after = 0;
	for (;;) {
		const page = await db.prepare(sql).bind(...args, ids ? JSON.stringify(ids) : after).all<ScheduleTarget>();
		rows.push(...page.results);
		if (ids || page.results.length < 256) return rows;
		after = rows[rows.length - 1].id;
	}
}
