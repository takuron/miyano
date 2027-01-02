import type { Defer } from '../storage/series-cache.ts';
import type { Request } from '@cloudflare/workers-types';
import { catalog, categories } from '../ingest/catalog.ts';
import { currentIds, historyFields, historyIds } from '../storage/display.ts';
import { listDevices, queryDevice } from '../storage/queries.ts';
import { alignedGrid } from '../storage/trends.ts';
import { queryScope } from './auth.ts';
import { ApiError, stored } from './errors.ts';

const invalid = () => new ApiError(400, 'INVALID_REQUEST');
const windows = new Map([['24h', 1], ['1d', 1], ['7d', 7], ['30d', 30]]);
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const selectors = ['fields', 'category'];
const sampling = ['range', 'points', 'end'];
const keys = {
	list: ['all', 'page', 'page_size', 'style'],
	stats: ['range', 'start', 'end'], traffic: ['range', 'start', 'end'],
	detail: selectors, fields: [] as string[], history: [...selectors, 'at'],
	trends: [...selectors, ...sampling], 'status-dots': sampling
};

/** 校验设备子路径，区分不支持的路由和格式错误的设备标识。 */
export function matchQuery(tail: string) {
	if (!tail) return { kind: 'list' as const, uuid: '' };
	const match = /^\/([^/]+)(?:\/(fields|history|trends|status-dots|stats|traffic))?$/.exec(tail);
	if (!match) return null;
	return { kind: (match[2] ?? 'detail') as Exclude<keyof typeof keys, 'list'>, uuid: match[1] };
}

function integer(raw: string | null, min = 0, max = Number.MAX_SAFE_INTEGER) {
	const value = Number(raw);
	if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw invalid();
	return value;
}

function selection(params: URLSearchParams, kind: keyof typeof keys) {
	if (kind === 'traffic') return { ids: ['net.tx_total_bytes.trend', 'net.rx_total_bytes.trend'], explicit: true };
	if (kind === 'stats' || kind === 'status-dots') return { ids: ['status.trend'], explicit: true };
	const category = params.get('category');
	const fields = params.get('fields');
	const ids = kind === 'detail' ? currentIds :
		kind === 'history' ? historyIds : historyIds.filter(id => id !== 'status.trend');
	if (category !== null) {
		if (fields !== null || !categories.some(c => c === category)) throw invalid();
		return {
			explicit: false,
			ids: ids.filter(id => (historyFields.get(id)?.category ?? catalog[id][0]) === category)
		};
	}
	if (fields === null || fields === 'all') return { ids, explicit: false };
	const requested = fields.split(',');
	if (new Set(requested).size !== requested.length || requested.some(id => !ids.includes(id))) throw invalid();
	return { ids: requested, explicit: true };
}

/** 设备查询共用凭证、参数校验和错误映射，时间在请求内固定。 */
export async function query(request: Request, env: App.WorkerEnv,
	route: NonNullable<ReturnType<typeof matchQuery>>, params: URLSearchParams, defer?: Defer) {
	const { kind, uuid } = route;
	const scope = await queryScope(request, env);
	const admin = scope === 'admin';
	const now = Date.now();
	const seen = new Set<string>();
	for (const [key, value] of params) {
		if (!value || seen.has(key) || !keys[kind].includes(key)) throw invalid();
		seen.add(key);
	}
	if (kind === 'list') {
		const flag = params.get('all') ?? 'false';
		const all = flag === 'true';
		const style = integer(params.get('style') ?? '0');
		if (flag !== 'true' && flag !== 'false') throw invalid();
		if (all ? params.has('page') || params.has('page_size') : style !== 0) throw invalid();
		const page = integer(params.get('page') ?? '1', 1);
		const size = integer(params.get('page_size') ?? '50', 1, 500);
		if (!Number.isSafeInteger((page - 1) * size)) throw invalid();
		return { scope, ...await stored(listDevices(env.DB, { admin, all, page, size, now })) };
	}
	if (!uuidPattern.test(uuid)) throw invalid();
	const base = { uuid, admin, now };
	const select = selection(params, kind);
	let input;
	if (kind === 'stats' || kind === 'traffic') {
		const end = integer(params.get('end') ?? String(Math.floor(now / 1000)), 60, Math.floor(now / 1000));
		if (params.has('start') && params.has('range')) throw invalid();
		const days = windows.get(params.get('range') ?? '24h');
		if (!days) throw invalid();
		const start = params.has('start') ? integer(params.get('start')) : end - days * 86400;
		if (start < 0 || end - start < 60 || end - start > 30 * 86400) throw invalid();
		input = { ...base, ...select, kind, start, end };
	} else if (kind === 'trends' || kind === 'status-dots') {
		const days = windows.get(params.get('range') ?? '');
		if (!days) throw invalid();
		const seconds = Math.floor(now / 1000);
		const duration = days * 86400;
		const end = integer(params.get('end') ?? String(seconds), duration, seconds);
		const points = integer(params.get('points'), 1, days * 1440);
		input = { ...base, ...select, kind, defer, origin: new URL(request.url).origin, ...alignedGrid(uuid, end, duration, points) };
	} else if (kind === 'history') {
		input = { ...base, ...select, kind, at: integer(params.get('at')) };
	} else {
		input = { ...base, ...select, kind };
	}
	const result = await stored(queryDevice(env.DB, input));
	if (!result) throw new ApiError(404, 'NOT_FOUND');
	return { scope, ...result };
}
