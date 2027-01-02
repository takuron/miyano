import { intervalData, type Interval } from './intervals.ts';
import type { D1Database } from '@cloudflare/workers-types';
import { catalog, type Fields, type Groups } from '../ingest/catalog.ts';
import { capacity } from '../ingest/snapshot.ts';
import { currentIds, historyFields, historyIds, publicFields } from './display.ts';
import { decodeDisplay } from './settings.ts';
import { type alignedGrid, sampleWindow } from './trends.ts';
import { cachedSeries, type Defer } from './series-cache.ts';

type Base = { admin: boolean; now: number };
type Window = ReturnType<typeof alignedGrid> & { kind: 'trends' | 'status-dots'; origin: string; defer?: Defer };
type HistoryRequest = Interval | { kind: 'history'; at: number } | Window;
type QueryBase = Base & { uuid: string; ids: string[]; explicit: boolean };
type DeviceQuery = QueryBase & ({ kind: 'detail' } | { kind: 'fields' } | HistoryRequest);

type Summary = {
	device_uuid: string; name: string | null; description: string | null;
	expected_report_interval_s: number; offline_after_periods: number;
	status: number | null; received_ms: number | null;
};
type Device = Summary & {
	permissions: number; whitelist: string; blacklist: string;
	location: string | null; region: string | null; provider: string | null; group_name: string | null;
	tags: string; generation: string | null; reported_at: number | null; edge_at_ms: number | null; edge_source: string | null;
} & Partial<Record<keyof Groups, string | null>>;

const summary = `d.device_uuid,d.name,d.description,d.expected_report_interval_s,d.offline_after_periods,
	l.status,l.received_ms`;

function inspection(row: Summary, now: number) {
	if (row.received_ms === null) return null;
	const elapsed = now - row.received_ms;
	const period = row.expected_report_interval_s * 1000;
	return elapsed >= period * row.offline_after_periods ? 0 : elapsed >= period * 2 ? 4 : 8;
}

function basic(row: Summary, observed: number | null) {
	const { device_uuid, name, description } = row;
	const status = row.status === null || observed === null ? null : Math.min(row.status, observed);
	return { device_uuid, name, description, status };
}

/** 风格 0 只读取基本资料及状态来源，按同一可见范围先计数再分页。 */
export async function listDevices(db: D1Database, input: Base & { all: boolean; page: number; size: number }) {
	const { admin, now, all, page, size } = input;
	const offset = (page - 1) * size;
	const where = admin ? '' : 'WHERE d.visibility=2';
	const select = `SELECT ${summary} FROM probe_devices d LEFT JOIN probe_latest l USING(device_uuid)
		${where} ORDER BY d.sort_order,d.device_uuid`;
	let rows: Summary[];
	let total: number;
	if (all) {
		rows = (await db.prepare(select).all<Summary>()).results;
		total = rows.length;
	} else {
		const [count, data] = await db.batch([
			db.prepare(`SELECT count(*) AS total FROM probe_devices d ${where}`),
			db.prepare(select + ' LIMIT ? OFFSET ?').bind(size, offset)
		]);
		rows = data.results as Summary[];
		total = (count.results[0] as { total: number }).total;
	}
	return {
		style: 0,
		pagination: { all, page: all ? null : page, page_size: all ? null : size, total, has_more: !all && offset + rows.length < total },
		items: rows.map(row => basic(row, inspection(row, now)))
	};
}

function detail(row: Device, columns: Set<keyof Groups>, ids: string[], denied: string[], now: number) {
	const values: Fields = Object.create(null);
	for (const key of columns) {
		const raw = row[key];
		if (raw) Object.assign(values, JSON.parse(raw));
	}
	// 用同一份快照的容量求使用率。内部参与计算的字节字段不得自动进入结果。
	const metrics = Object.fromEntries(ids.map(id => {
		const match = /^(mem|disk|swap)\.used_pct$/.exec(id);
		return [id, (match ? capacity(values, match[1]) : values[id]) ?? null];
	}));
	const { group_name, region, location, provider, reported_at } = row;
	const observed = inspection(row, now);
	return {
		device: {
			...basic(row, observed), group_name, region, location, provider, tags: JSON.parse(row.tags),
			reported_at, declared_status: row.status, inspection_status: observed,
			...(metrics['edge.rtt_ms'] != null && row.edge_at_ms !== null
				? { edge_at: Math.floor(row.edge_at_ms / 1000), edge_source: row.edge_source } : {}),
			metrics, field_status: denied
		}
	};
}

// 只有目录中已登记的列名和短键可以进入 SQL。历史使用累计字符串，不返回连续段标记。
function historicalValue(id: string) {
	const source = historyFields.get(id);
	if (!source) throw new TypeError('未知历史字段');
	return source.key === null ? 'status' : `json_extract(${source.category}, '$.${source.key}')`;
}

type Value = number | string | null;

async function history(db: D1Database, input: QueryBase & HistoryRequest,
	ids: string[], { reported_at: latest, generation, expected_report_interval_s: period }: Device) {
	const { uuid, now } = input;
	const last = Math.max(Math.floor(now / 60000), Math.floor((latest ?? 0) / 60));
	const lower = (last - 43199) * 60;
	const upper = (last + 1) * 60;
	if (input.kind !== 'history' && !('points' in input)) {
		return intervalData(db, input, ids, lower, period);
	}
	const values = ids.map(historicalValue);
	if (input.kind === 'history') {
		const select = `SELECT reported_at,${values.join(',')} FROM probe_history
			WHERE device_uuid=? AND reported_at>=? AND reported_at<?`;
		// 先排除所有可读项都为空的行，避免借隐藏指标暴露时间。等距选较早的一份。
		const valid = values.map(value => value + ' IS NOT NULL').join(' OR ');
		const row = ids.length ? (await db.prepare(`${select} AND (${valid})
			ORDER BY abs(reported_at-?), reported_at LIMIT 1`).bind(uuid, lower, upper, input.at).raw<Value[]>())[0] : null;
		return {
			at: input.at, reported_at: row?.[0] ?? null,
			metrics: Object.fromEntries(ids.map((id, i) => [id, row?.[i + 1] ?? null]))
		};
	}

	const { start, end, points, boundary } = input;
	const times = Array.from({ length: points }, (_, i) => Math.floor((boundary(i) + boundary(i + 1)) / 2));
	const from = Math.max(lower, start);
	const series = ids.length && from < end
		? await cachedSeries(input, ids, from, generation, latest,
			(to, columns) => sampleWindow(db, input, from, to, values, columns))
		: Object.fromEntries(ids.map(id => [id, Array(points).fill(null)]));
	return { start, end, points, times, series };
}

/** 按设备可见性和字段权限查询，设备不存在或当前身份不可见时返回 null。 */
export async function queryDevice(db: D1Database, input: DeviceQuery) {
	const { kind, uuid, admin, now } = input;
	const columns = new Set<keyof Groups>();
	let projection = 'd.device_uuid';
	if (kind === 'detail') {
		for (const id of input.ids) columns.add(catalog[id][0]);
		projection = [summary, 'd.tags,d.group_name,d.region,d.location,d.provider,l.reported_at,l.edge_at_ms,l.edge_source',
			...[...columns].map(key => 'l.' + key)].join(',');
	} else if (kind !== 'fields') projection += ',l.reported_at';
	if (kind === 'stats') projection += ',d.expected_report_interval_s';
	if (kind === 'trends' || kind === 'status-dots') {
		// 复用登记时的随机标识，防止删除后用同一 UUID 重新登记时命中旧曲线。
		projection += ",(SELECT hex(nonce)||':'||d.history_revision FROM probe_credentials c WHERE c.device_uuid=d.device_uuid) AS generation";
	}

	// 权限发现无需关联快照。管理员不读展示名单，公开查询用同一 D1 批次取得两层配置。
	const statement = db.prepare(`SELECT ${projection}${admin ? '' : ',d.permissions,d.whitelist,d.blacklist'}
		FROM probe_devices d ${kind === 'fields' ? '' : 'LEFT JOIN probe_latest l USING(device_uuid)'}
		WHERE d.device_uuid=?${admin ? '' : ' AND d.visibility IN (1,2)'}`).bind(uuid);
	const results = await db.batch(admin ? [statement] : [statement,
		db.prepare("SELECT key,value,revision FROM board_settings WHERE category='display'")]);
	const row = results[0].results[0] as Device | undefined;
	if (!row) return null;
	let allowed: Set<string> | undefined;
	if (!admin) {
		const global = decodeDisplay(results[1].results as { key: string; value: string; revision: number }[]);
		allowed = publicFields({
			permissions: row.permissions, whitelist: JSON.parse(row.whitelist), blacklist: JSON.parse(row.blacklist)
		}, global.values);
	}
	const canRead = (id: string) => !allowed || allowed.has(id);
	if (kind === 'fields') return {
		device_uuid: uuid, current: currentIds.filter(canRead), history: historyIds.filter(canRead)
	};
	const ids = input.ids.filter(canRead);
	const denied = input.explicit ? input.ids.filter(id => !canRead(id)) : [];
	if (kind === 'detail') return detail(row, columns, ids, denied, now);
	return { device_uuid: uuid, field_status: denied, ...await history(db, input, ids, row) };
}

/** 返回单机接入事实和可解释的异常，不根据未认证流量推断密钥错误。 */
export async function diagnostics(db: D1Database, uuid: string, now: number) {
	const row = await db.prepare(`SELECT ${summary},d.enabled,l.reported_at,c.updated_at,c.created_at,d.inspection_from_ms,
		json_extract(l.agent,'$."agent.interval_s"') AS actual
		FROM probe_devices d JOIN probe_credentials c USING(device_uuid)
		LEFT JOIN probe_latest l USING(device_uuid) WHERE d.device_uuid=?`).bind(uuid)
		.first<Summary & { enabled: number; reported_at: number | null; created_at: number; inspection_from_ms: number; updated_at: number; actual: number | null }>();
	if (!row) return null;
	const observed = inspection(row, now);
	const warnings = [];
	if (!row.enabled) warnings.push('DISABLED');
	else if (observed === null) {
		const elapsed = now - Math.max(row.created_at * 1000, row.inspection_from_ms);
		warnings.push(elapsed >= row.expected_report_interval_s * row.offline_after_periods * 1000
			? 'FIRST_REPORT_OVERDUE' : 'AWAITING_FIRST_REPORT');
	} else if (observed !== 8) warnings.push('REPORT_OVERDUE');
	if (row.actual != null && Number(row.actual) !== row.expected_report_interval_s) warnings.push('INTERVAL_MISMATCH');
	return { device_uuid: uuid, enabled: !!row.enabled, observed_at: Math.floor(now / 1000),
		first_report_received: row.received_ms !== null, last_reported_at: row.reported_at,
		last_received_at: row.received_ms === null ? null : Math.floor(row.received_ms / 1000),
		expected_interval_s: row.expected_report_interval_s, reported_interval_s: row.actual,
		declared_status: row.status, inspection_status: observed, credential_updated_at: row.updated_at, warnings };
}
