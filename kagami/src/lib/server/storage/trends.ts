import { categories } from '../ingest/catalog.ts';
import type { D1Database } from '@cloudflare/workers-types';

type Value = number | string | null;
type Grid = ReturnType<typeof alignedGrid>;

/**
 * 将请求右端点向下对齐到 UTC 时间网格，粗粒度查询的对齐步长不超过两小时。
 * @param end 请求的右端 Unix 秒，不含该秒
 * @param duration 完整窗口秒数
 * @param points 调用方已校验的点数，每点至少覆盖一分钟
 */
export function alignedGrid(uuid: string, end: number, duration: number, points: number) {
	// 从纪元直接算边界，避免非整除网格滚动时反复取整使同一区间漂移。
	const stride = Math.ceil(duration / (points * 7200));
	const ticks = points * stride;
	const tickAt = (time: number) => Math.floor(((time + 1) * ticks - 1) / duration);
	const first = tickAt(end) - ticks;
	const boundary = (i: number) => Math.floor((first + i * stride) * duration / ticks);
	const indexAt = (time: number) => Math.floor((tickAt(time) - first) / stride);
	return { uuid, start: boundary(0), end: boundary(points), points, boundary, indexAt };
}

const slots = 43200;
const minute = (time: number) => Math.floor(time / 60);

// 每个完整区间独立播种，滚动窗口或只重算被留存边界截断的区间时无需重放随机序列。
function targets({ uuid, boundary, indexAt }: Grid, from: number, to: number) {
	const device = parseInt(uuid.slice(-8), 16);
	const ranges = [];
	for (let i = indexAt(from); i <= indexAt(to - 1); i++) {
		const begin = boundary(i);
		const finish = boundary(i + 1);
		const left = Math.max(from, begin);
		const right = Math.min(to, finish);
		let seed = device ^ Math.imul(begin, 0x9e3779b1) ^ (finish - begin);
		const random = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed / 0x100000000;
		};
		const first = minute(left);
		const count = minute(right - 1) - first + 1;
		const pick = () => first + Math.floor(random() * count);
		ranges.push([left, right, pick(), pick(), pick()]);
	}
	return JSON.stringify(ranges);
}

// 从随机起点按主键顺序取一条，走到区间末尾后回到开头。只在同一区间排除已选槽位。
function pickSlot(pivot: string, exclude: string) {
	// 环形表在槽位 0 处断开。每个连续范围都用主键定位，秒级边界同时排除过期槽位。
	const seek = (lo: string, hi: string) => `(SELECT slot FROM probe_history
		WHERE device_uuid=?1 AND slot BETWEEN ${lo} AND ${hi} ${exclude}
			AND reported_at>=lo AND reported_at<hi
			AND (${categories.map(key => key + ' IS NOT NULL').join(' OR ')}) ORDER BY slot LIMIT 1)`;
	const range = (first: string, last: string) => {
		const wrap = `${first}/${slots} < ${last}/${slots}`;
		const end = `CASE WHEN ${wrap} THEN ${slots - 1} ELSE ${last}%${slots} END`;
		return `${seek(`${first}%${slots}`, end)},
			CASE WHEN ${wrap} THEN ${seek('0', `${last}%${slots}`)} END`;
	};
	return `coalesce(${range(pivot, 'last_min')},
		CASE WHEN first_min < ${pivot} THEN coalesce(${range('first_min', `(${pivot}-1)`)}) END)`;
}

// 三次选择共用一条语句。显式保存每次选择，避免后续引用时重复执行子查询。
const sampled = `WITH bounds AS (
		SELECT json_extract(value,'$[0]') AS lo, json_extract(value,'$[1]') AS hi,
			json_extract(value,'$[2]') AS p, json_extract(value,'$[3]') AS q, json_extract(value,'$[4]') AS r
		FROM json_each(?2)
	), ranges AS (
		SELECT *,lo/60 AS first_min,(hi-1)/60 AS last_min FROM bounds
	), one AS MATERIALIZED (
		SELECT *,${pickSlot('p', '')} AS a FROM ranges
	), two AS MATERIALIZED (
		SELECT *,${pickSlot('q', 'AND slot<>a')} AS b FROM one WHERE a IS NOT NULL
	), three AS MATERIALIZED (
		SELECT a,b,CASE WHEN b IS NOT NULL THEN ${pickSlot('r', 'AND slot NOT IN (a,b)')} END AS c FROM two
	)`;

async function readRows(db: D1Database, grid: Grid, from: number, to: number, values: string[]) {
	const { uuid, start, end, points } = grid;
	const select = `SELECT reported_at,${values.join(',')}`;
	// 状态取全区间最严重状态。数值区间不超过三分钟时最多三份报告，也可直接按槽位读取。
	if (values[0] === 'status' || end - start <= 180 * points) {
		const first = minute(from) % slots;
		const last = minute(to - 1) % slots;
		const scan = `${select} FROM probe_history WHERE device_uuid=?1 AND reported_at>=?2 AND reported_at<?3 AND slot BETWEEN `;
		const sql = first <= last ? scan + '?4 AND ?5' :
			scan + `?4 AND ${slots - 1} UNION ALL ` + scan + '0 AND ?5';
		return db.prepare(sql).bind(uuid, from, to, first, last).raw<Value[]>();
	}
	// 固定小表在外层，避免优化器对每条历史记录遍历所有区间。
	return db.prepare(`${sampled} ${select} FROM three CROSS JOIN probe_history WHERE device_uuid=?1 AND slot IN (a,b,c)`)
		.bind(uuid, targets(grid, from, to)).raw<Value[]>();
}

function median(values: (number | string)[]): Value {
	if (!values.length) return null;
	if (values.length === 1) return values[0];
	// 累计字节是十进制整数字符串，按数值排序，偶数个取上中位数，避免精度损失或虚构半字节。
	if (typeof values[0] === 'string') {
		values.sort((a, b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
		return values[1];
	}
	const numbers = values as number[];
	if (numbers.length === 2) return (numbers[0] + numbers[1]) / 2;
	return numbers.sort((a, b) => a - b)[1];
}

/**
 * 数值曲线共用每个区间随机选出的至多三份报告，状态点图保留最严重的历史状态。
 * @param from 留存窗口内的起始 Unix 秒，含该秒
 * @param to 留存窗口内的结束 Unix 秒，不含该秒
 * @param values 只允许由历史字段目录生成的已授权 SQL 表达式
 * @param columns 按 values 顺序排列、预填 null 的结果列
 */
export async function sampleWindow(db: D1Database, grid: Grid, from: number, to: number,
	values: string[], columns: Value[][]) {
	const rows = await readRows(db, grid, from, to, values);
	if (values[0] === 'status') {
		const states = columns[0];
		for (const [time, state] of rows) {
			const i = grid.indexAt(Number(time));
			states[i] = Math.min(Number(states[i] ?? 8), Number(state));
		}
		return;
	}
	const groups: Value[][][] = [];
	for (const row of rows) {
		const index = grid.indexAt(Number(row[0]));
		(groups[index] ??= []).push(row);
	}
	groups.forEach((group, index) => {
		for (let j = 0; j < columns.length; j++) {
			columns[j][index] = median(group.map(row => row[j + 1]).filter(v => v !== null));
		}
	});
}
