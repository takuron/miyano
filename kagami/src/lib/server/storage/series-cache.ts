import type { alignedGrid } from './trends.ts';

/** 请求专属的后台任务提交函数，未提供时同步等待缓存回填。 */
export type Defer = (task: Promise<void>) => void;

type Grid = ReturnType<typeof alignedGrid>;
type Column = (number | string | null)[];
type Series = Record<string, Column>;

function validColumn(id: string, values: unknown, points: number): values is Column {
	if (!Array.isArray(values) || values.length !== points) return false;
	if (id === 'status.trend') return values.every(v => v === null || v === 0 || v === 4 || v === 8);
	if (id.endsWith('_total_bytes.trend')) {
		return values.every(v => v === null || (typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v)));
	}
	return values.every(v => v === null || Number.isFinite(v));
}

/**
 * 缓存对齐后的一组已授权曲线。只在后端使用独立 Cache API 命名空间，不能缓存最终响应。
 * @param from 请求与历史留存窗口相交后的起始 Unix 秒
 * @param generation 凭证代次与设备历史修订号，登记、轮换或巡查推进补点后失效
 * @param latest 最新已保存汇报的 Unix 秒，用于识别窗口内新增的报告
 * @param load 在指定结束秒之前读取历史，按本次字段顺序写入各列
 */
export async function cachedSeries(grid: Grid & { defer?: Defer; origin: string; kind: 'trends' | 'status-dots' },
	ids: string[], from: number, generation: string | null, latest: number | null,
	load: (to: number, columns: Column[]) => Promise<void>): Promise<Series> {
	const { origin, uuid, kind, start, end, points, boundary, indexAt } = grid;
	const duration = end - start;
	const ttl = duration === 86400 ? 300 : (duration === 604800 || kind === 'status-dots' ? 1800 : 3600);
	const key = `${origin}/__kagami/${kind}/${uuid}/${duration}/${points}/${end}/${[...ids].sort().join(',')}`;
	// 迟到的报告不会覆盖历史。最新报告越过窗口后，后续汇报无需使这个窗口失效。
	const through = Math.min(latest ?? 0, end);
	let cache: Cache | undefined;
	let entry: { generation: string; through: number; from: number; series: Series } | undefined;
	if (generation && typeof caches !== 'undefined') {
		try {
			cache = await caches.open('kagami-series-v1');
			const hit = await cache.match(key);
			if (hit?.ok) entry = await hit.json();
		} catch {
			// 缓存不可用、被淘汰或格式损坏时走正常历史查询。
		}
	}
	if (entry && entry.generation === generation && entry.through === through &&
		Number.isSafeInteger(entry.from) && entry.from >= start && entry.from <= from &&
		ids.every(id => validColumn(id, entry.series?.[id], points))) {
		// 只投影本次授权列。30 天窗口左侧会逐分钟过期，截断的那一格单独重算。
		const series = Object.fromEntries(ids.map(id => [id, entry.series[id]]));
		if (entry.from < from) {
			const i = indexAt(from);
			const partial = boundary(i) < from;
			const columns = ids.map(id => series[id]);
			for (const column of columns) column.fill(null, 0, partial ? i + 1 : i);
			if (partial) await load(boundary(i + 1), columns);
		}
		return series;
	}
	const columns = ids.map(() => Array<Column[number]>(points).fill(null));
	await load(end, columns);
	const series = Object.fromEntries(ids.map((id, j) => [id, columns[j]]));
	if (cache) {
		try {
			const writing = cache.put(key, Response.json({ generation, through, from, series }, {
				headers: { 'Cache-Control': `max-age=${ttl}` }
			})).catch(() => {});
			if (grid.defer) grid.defer(writing);
			else await writing;
		} catch {
			// 回填失败不影响本次查询。
		}
	}
	return series;
}
