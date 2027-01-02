import type { Request } from '@cloudflare/workers-types';
import { notifyScheduler } from '../inspection/client.ts';
import { httpCheckPolicy, publicUrl } from '../inspection/http-probe.ts';
import {
	checkDots, checkList, checkLogs, checkStats, deleteCheck, readCheck, retention, saveCheck,
	type CheckConfig, type CheckRow
} from '../storage/http-checks.ts';
import { httpCache } from '../storage/http-cache.ts';
import type { Defer } from '../storage/series-cache.ts';
import { queryScope } from './auth.ts';
import { ApiError, stored } from './errors.ts';

const invalid = () => new ApiError(400, 'INVALID_REQUEST');
const conflict = () => new ApiError(409, 'HTTP_CHECK_CONFLICT');
const ranges = new Map([['24h', 86400], ['1d', 86400], ['7d', 604800], ['30d', retention]]);
const fields = ['name', 'description', 'url', 'enabled', 'interval_s', 'style', 'visibility', 'sort_order'];

/** 只接收固定的查询和管理路径，身份校验后再验证目标 UUID。 */
export function matchHttpCheck(path: string) {
	const match = /^\/api\/v1\/(admin\/)?http-checks(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(path);
	if (!match) return null;
	const admin = !!match[1], id = match[2], suffix = match[3];
	if (suffix && !(admin ? ['logs', 'update', 'delete'] : ['stats', 'status-dots']).includes(suffix)) return null;
	const action = suffix ?? (id ? 'detail' : admin ? 'create' : 'list');
	return { admin, id, action, method: ['create', 'update', 'delete'].includes(action) ? 'POST' : 'GET' };
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER) {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw invalid();
	return value;
}

function decimal(value: string | null, min: number, max?: number) {
	if (!value || !/^\d+$/.test(value)) throw invalid();
	return integer(Number(value), min, max);
}

function config(row: CheckRow) {
	const { public_id: id, name, description, url, enabled, interval_s, style, visibility, sort_order, revision } = row;
	return { id, name, description, url, enabled: !!enabled, interval_s, style, visibility, sort_order, revision };
}

function validate(env: App.WorkerEnv, patch: Record<string, unknown>, old?: CheckRow): CheckConfig {
	if (!Object.keys(patch).length || Object.keys(patch).some(k => !fields.includes(k))) throw invalid();
	const { name, description, url, enabled, interval_s, style, visibility, sort_order } = {
		...(old ? config(old) : { description: null, visibility: 0, sort_order: 0 }), ...patch
	} as Record<string, unknown>;
	const valid = (s: string, max: number) => !/[\u0000\ud800-\udfff]/u.test(s) && new TextEncoder().encode(s).length <= max;
	if (typeof name !== 'string' || !name.trim() || !valid(name.trim(), 128) ||
		(description !== null && (typeof description !== 'string' || !valid(description, 512))) ||
		typeof enabled !== 'boolean' || typeof style !== 'number' || ![0, 101, 102].includes(style)) throw invalid();
	const address = publicUrl(url);
	// 撤销许可后仍允许管理员停用原配置。
	if (!address || (!httpCheckPolicy(env.HTTP_CHECK_ALLOWED_URLS).allows(address) &&
		!(old && !enabled && old.url === address))) throw invalid();
	return {
		name: name.trim(), description, url: address, enabled, style,
		interval_s: integer(interval_s, 60, Math.floor((Number.MAX_SAFE_INTEGER - Date.now()) / 2000)),
		visibility: integer(visibility, 0, 2), sort_order: integer(sort_order, -2147483648, 2147483647)
	};
}

function paramsFor(action: string, params: URLSearchParams) {
	const keys = action === 'list' ? ['page'] : action === 'logs' ? ['cursor'] :
		action === 'stats' ? ['range'] : action === 'status-dots' ? ['start', 'end', 'points', 'range'] : [];
	for (const [key, value] of params) {
		if (!keys.includes(key) || !value || params.getAll(key).length !== 1) throw invalid();
	}
}

function cursorEnd(cursor: string | null, id: string, now: number) {
	if (!cursor) return now;
	let raw;
	try { raw = atob(cursor); } catch { throw invalid(); }
	if (btoa(raw) !== cursor || !raw.startsWith(id + ':')) throw invalid();
	return decimal(raw.slice(id.length + 1), 1, now) - 1;
}

/** HTTP 和 SSR 共用的探测 API。检查当前权限后才读取目标的时间序列。 */
export async function httpCheckApi(request: Request, env: App.WorkerEnv,
	route: NonNullable<ReturnType<typeof matchHttpCheck>>, params: URLSearchParams, body: Record<string, unknown>, defer?: Defer) {
	const { id, action } = route;
	const scope = await queryScope(request, env);
	const admin = scope === 'admin';
	if (route.admin && !admin) throw new ApiError(401, 'AUTH_REQUIRED');
	const db = env.DB;
	const now = Math.floor(Date.now() / 1000);
	paramsFor(action, params);
	const cache = httpCache(new URL(request.url).origin, now, defer);
	if (action === 'list') {
		const page = decimal(params.get('page') ?? '1', 1, Math.floor(Number.MAX_SAFE_INTEGER / 20));
		return { scope, ...await stored(checkList(db, admin, page, now, cache)) };
	}
	if (action === 'create') {
		const row = await stored(saveCheck(db, validate(env, body)));
		if (!row) throw conflict();
		await notifyScheduler(env, row.public_id, 'http');
		return config(row);
	}
	if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw invalid();
	const row = await stored(readCheck(db, id, admin));
	if (!row) throw new ApiError(404, 'NOT_FOUND');
	if (action === 'detail') {
		if (route.admin) return config(row);
		return { scope, item: (await stored(checkList(db, admin, 1, now, cache, row))).items[0] };
	}
	if (action === 'logs') {
		const end = cursorEnd(params.get('cursor'), id, now);
		const items = await stored(checkLogs(db, row.id, now, end));
		const next_cursor = items.length > 100 ? btoa(id + ':' + items[99].observed_at) : null;
		return { items: items.slice(0, 100), next_cursor };
	}
	if (action === 'stats') {
		const range = params.get('range') ?? '24h';
		const seconds = ranges.get(range);
		if (!seconds || range === '1d') throw invalid();
		return { scope, range, ...await stored(checkStats(db, row, now - seconds, now, cache)) };
	}
	if (action === 'status-dots') {
		if (params.has('range') === params.has('start')) throw invalid();
		const end = decimal(params.get('end') ?? String(now), 0, now);
		const start = params.has('start') ? decimal(params.get('start'), 0) : end - (ranges.get(params.get('range')!) ?? 0);
		if (start < 0 || end - start < 60 || end - start > retention) throw invalid();
		const points = decimal(params.get('points'), 1, Math.floor((end - start) / 60));
		return { scope, id, ...await stored(checkDots(db, row, now, start, end, points, cache,
			params.has('range') && !params.has('end'))) };
	}
	const { revision, ...patch } = body;
	if (integer(revision, 1) !== row.revision) throw conflict();
	if (action === 'delete') {
		if (Object.keys(patch).length) throw invalid();
		if (!await stored(deleteCheck(db, row))) throw conflict();
		await notifyScheduler(env, id, 'http');
		return { id, deleted: true };
	}
	const saved = await stored(saveCheck(db, validate(env, patch, row), row));
	if (!saved) throw conflict();
	await notifyScheduler(env, id, 'http');
	return config(saved);
}
