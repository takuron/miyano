import { allocatePhases, dueRound, httpPeriod } from '../../src/lib/server/inspection/http-phases.ts';

const slots = 43201;
const tick = 60000;
// 将当前分钟固定在槽 7，让多数小时目标的最后记录落在回绕前。
const minute = 700 * slots + 7;
const now = minute * 60 + 40;
export const page = 256;
export const targets = (n = 1000) => `WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM ids WHERE id<${n})
	INSERT OR IGNORE INTO http_checks(id,public_id,name,url,enabled,activated_ms,interval_s,style)
	SELECT id,printf('00000000-0000-4000-8000-%012d',id),'test-'||id,
		'https://h'||id||'.example.test/health',1,${(now - 90 * 86400) * 1000},3600,0 FROM ids`;

// 小时目标按分钟错峰，密集组在最近 30 天的记录外多保留边界旧槽。
export function populate(dense, first, last) {
	const step = dense ? 1 : 60;
	const end = dense ? slots : 720;
	const m = `(${minute} - ${dense ? '0' : '(id%60)'} - n*${step})`;
	return `WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n+1<${end})
		INSERT OR REPLACE INTO http_check_logs(check_id,slot,observed_at,status,http_code)
		SELECT id,${m}%${slots},${m}*60+3,(id%3)*4,200 FROM http_checks CROSS JOIN seq
		WHERE id BETWEEN ${first} AND ${last}`;
}

// 混合样本每组 30 个目标，按 30、60、120、1440 分钟间隔填充最近 30 天。
const mixedPeriod = '(CASE id%4 WHEN 0 THEN 30 WHEN 1 THEN 60 WHEN 2 THEN 120 ELSE 1440 END)';
export const setMix = `UPDATE http_checks SET interval_s=60*${mixedPeriod} WHERE id<=120`;
export function mixed(first, last) {
	const m = `(${minute} - (id*17)%(interval_s/60) - n*(interval_s/60))`;
	return `WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n+1<1440)
		INSERT INTO http_check_logs(check_id,slot,observed_at,status,http_code)
		SELECT id,${m}%${slots},${m}*60+3,(id%3)*4,200 FROM http_checks CROSS JOIN seq
		WHERE id BETWEEN ${first} AND ${last} AND n*interval_s<2592000`;
}

export const cases = [
	{ name: 'empty', n: 1000, seconds: now },
	...[10, 100, 500, 1000].map(n => ({ name: 'hourly', n, seconds: now })),
	{ name: 'mixed', n: 120, seconds: now },
	{ name: 'dense', n: 100, seconds: now },
	{ name: 'gap', n: 100, seconds: now + 360 * 60 },
	{ name: 'expired', n: 100, seconds: now + slots * 60 }
];

export function expected(c, id, mode = 'ring') {
	if (mode === 'window' && c.name === 'gap') return null;
	if (c.name === 'mixed') return (minute - (id * 17) % [30, 60, 120, 1440][id % 4]) * 60 + 3;
	if (c.name === 'empty' || c.name === 'expired') return null;
	return (minute - (c.name === 'hourly' ? id % 60 : 0)) * 60 + 3;
}

export function slowCase(c, mode) {
	return (mode === 'ring' && c.name === 'expired') ||
		(mode === 'max' && (c.n >= 500 || ['dense', 'gap', 'expired'].includes(c.name)));
}

// 对照查询只用于基准。按 (check_id,slot) 先查本圈，再查前圈，时间过滤必须在 LIMIT 之前。
export function query(c, mode) {
	const high = Math.floor(c.seconds / 60) % slots;
	const valid = `check_id=h.id AND observed_at>${c.seconds - 2592000} AND observed_at<=${c.seconds}
		AND observed_at>=CAST(h.activated_ms/1000 AS INTEGER)`;
	function find(bounds) {
		return `(SELECT observed_at FROM http_check_logs WHERE ${valid} AND ${bounds}
			ORDER BY slot DESC LIMIT 1)`;
	}
	let last = 'NULL';
	if (mode === 'max') last = `(SELECT MAX(observed_at) FROM http_check_logs WHERE ${valid})`;
	if (mode === 'ring' || mode === 'window') {
		// T 固定为 60 秒。对每个目标独立换算，保留边界分钟以免漏掉最短间隔保护。
		const span = 'min(43200,max(1,CAST((h.interval_s+30)/60 AS INTEGER)))';
		const low = mode === 'ring' ? 0 : `max(0, ${high}-${span})`;
		const wrap = mode === 'ring' ? high + 1 : `${slots + high}-${span}`;
		last = `coalesce(${find(`slot BETWEEN ${low} AND ${high}`)},${find(`slot BETWEEN ${wrap} AND ${slots - 1}`)})`;
	}
	return `SELECT h.*,${last} AS last_s FROM http_checks h WHERE enabled=1
		AND h.id>? AND h.id<=${c.n} ORDER BY h.id LIMIT ${page}`;
}

// recent 与正式排期使用相同算法。旧查询仅用于对照读取成本，按历史记录加周期模拟旧到期判断。
export function rebuild(rows, seconds, last) {
	const legacy = rows[0]?.recent === undefined;
	const clocks = new Map(), pending = new Map(), recent = new Set(), added = [];
	const round = Math.floor(seconds * 1000 / tick);
	let next = Infinity;
	for (const row of rows) {
		const id = row.public_id, host = new URL(row.url).hostname;
		const period = httpPeriod(row.interval_s, tick);
		const clock = { id, host, period, activated: row.activated_ms, revision: row.revision, phase: 0 };
		if (row.recent !== undefined) {
			if (row.recent) recent.add(id);
			added.push(clock);
		} else {
			const started = last ? last.get(id) : row.last_s === null ? undefined : row.last_s * 1000;
			if (started === undefined) added.push(clock);
			else {
				clock.phase = Math.floor(started / tick) % period;
				clocks.set(id, clock);
			}
			if (started === undefined || Math.floor(started / tick) + period <= round) pending.set(id, host);
		}
	}
	allocatePhases(clocks, added, recent, round, tick);
	for (const clock of clocks.values()) {
		const result = dueRound(clock, round, tick);
		if (!legacy && result.due) pending.set(clock.id, clock.host);
		next = Math.min(next, result.next);
	}
	return [clocks.size, pending.size, next];
}
