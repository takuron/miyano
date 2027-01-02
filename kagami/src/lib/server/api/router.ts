import { operations } from './operations.ts';
import { matchNotifications, notificationsApi } from './notifications.ts';
import type { Defer } from '../storage/series-cache.ts';
import type * as CF from '@cloudflare/workers-types';
import { schedulerRequest } from '../inspection/client.ts';
import { authenticateRequest, queryScope } from './auth.ts';
import { matchSettings, settingsApi } from './settings.ts';
import { matchQuery, query } from './query.ts';
import { manageDevice, matchAdminDevice } from './device-admin.ts';
import { httpCheckApi, matchHttpCheck } from './http-checks.ts';
import { ApiError, stored } from './errors.ts';

declare const Response: typeof CF.Response;
declare const Request: typeof CF.Request;
const version = '/api/v1/';
const prefix = version + 'auth/';
const devices = version + 'devices';
const checks = version + 'http-checks';
const adminChecks = version + 'admin/http-checks';
const settings = version + 'admin/settings';
const notifications = version + 'admin/notifications/';
const clear = version + 'admin/system/clear';
const systemHealth = version + 'admin/system/health';
const notificationHealth = notifications + 'health';
const health = version + 'admin/scheduler/health';
const adminDevices = version + 'admin/devices';
const routes = new Map([['login', 'POST'], ['refresh', 'POST'], ['me', 'GET'], ['logout', 'POST']]);

async function readBody(request: CF.Request) {
	const length = request.headers.get('Content-Length');
	const invalid = new ApiError(400, 'INVALID_REQUEST');
	if (length !== null && !/^\d+$/.test(length)) throw invalid;
	if (request.method === 'GET') {
		if (request.body || Number(length) || request.headers.has('Transfer-Encoding')) throw invalid;
		return {};
	}
	if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(request.headers.get('Content-Type') ?? '') ||
		(request.headers.get('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity') {
		throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE');
	}
	const large = new ApiError(413, 'PAYLOAD_TOO_LARGE');
	if (Number(length) > 4096) throw large;
	const reader = request.body?.getReader();
	const bytes = new Uint8Array(4096);
	let used = 0;
	let text, body;
	try {
		while (reader) {
			const { done, value } = await reader.read();
			if (done) break;
			if (used + value.length > bytes.length) {
				void reader.cancel().catch(() => {});
				throw large;
			}
			bytes.set(value, used);
			used += value.length;
		}
		text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used));
		body = JSON.parse(text);
	} catch (error) {
		if (error instanceof ApiError) throw error;
		throw new ApiError(400, 'INVALID_JSON');
	} finally {
		reader?.releaseLock();
	}
	if ((length !== null && used !== Number(length)) || !body || typeof body !== 'object' || Array.isArray(body)) throw invalid;
	// 接口只接受扁平对象。跳过字符串后统计冒号，识别被 JSON.parse 覆盖的同名键和转义别名。
	let members = 0;
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === '"') quoted = !quoted;
		else if (quoted && text[i] === '\\') i++;
		else if (!quoted && text[i] === ':') members++;
	}
	if (members !== Object.keys(body).length) throw invalid;
	return body as Record<string, unknown>;
}

async function dispatch(request: CF.Request, env: App.WorkerEnv, path: string, source: 'http' | 'page' = 'http', defer?: Defer) {
	const operation = path === clear ? 'clear' : path === clear + '/prepare' ? 'prepare' :
		path === systemHealth ? 'system' : path === notificationHealth ? 'notification' : null;
	const devicePath = path === devices || path.startsWith(devices + '/');
	const adminPath = path === adminDevices || path.startsWith(adminDevices + '/');
	const check = matchHttpCheck(path);
	const notify = matchNotifications(path);
	const setting = matchSettings(path);
	const cache = operation || path === settings || path.startsWith(settings + '/') || notify || check || devicePath || adminPath || path === health ? 'private, no-store' : 'no-store';
	try {
		// 页面查询串只供页面路由使用。内部目标由客户端固定，仍校验原始来源、方法和请求体。
		const url = new URL(request.url);
		const action = path.slice(prefix.length);
		const route = devicePath ? matchQuery(path.slice(devices.length)) : null;
		const management = adminPath ? matchAdminDevice(path.slice(adminDevices.length), request.method) : null;
		const operationMethod = operation && (operation === 'prepare' || operation === 'clear' ? 'POST' : 'GET');
		const method = operationMethod ?? notify?.method ?? setting?.method ?? check?.method ?? management?.method ??
			(route || path === health ? 'GET' : path.startsWith(prefix) && routes.get(action));
		if (!method) throw new ApiError(404, 'NOT_FOUND');
		if (method !== request.method) throw new ApiError(405, 'METHOD_NOT_ALLOWED', { Allow: path === adminDevices ? 'GET, POST' : method });
		const acceptsQuery = management?.action === 'list' || notify?.action === 'list' || path === settings || route || (check && (!check.admin || check.action === 'logs'));
		if (url.protocol !== 'https:' || (!acceptsQuery && source === 'http' && request.url.includes('?')) || request.url.includes('#') ||
			request.url.includes('\\') || url.username || url.password || request.headers.has('Upgrade')) {
			throw new ApiError(400, 'INVALID_REQUEST');
		}
		if (request.bodyUsed) throw new ApiError(400, 'INVALID_REQUEST');
		const body = await readBody(request);
		let data;
		if (operation) data = await operations(request, env, operation, body);
		else if (notify) data = await notificationsApi(request, env, notify, url.searchParams, body);
		else if (setting) data = await settingsApi(request, env, setting, body);
		else if (check) data = await httpCheckApi(request, env, check, source === 'page' ? new URLSearchParams() : url.searchParams, body, defer);
		else if (path === health) {
			if (await queryScope(request, env) !== 'admin') throw new ApiError(401, 'AUTH_REQUIRED');
			data = await stored(schedulerRequest(env, 'health'));
		} else if (management) data = await manageDevice(request, env, management, body);
		else if (route) data = await query(request, env, route, url.searchParams, defer);
		else return await authenticateRequest(request, env, action, body);
		return Response.json({ ok: true, data }, { headers: { 'Cache-Control': cache } });
	} catch (error) {
		const e = error instanceof ApiError ? error : new ApiError(500, 'INTERNAL_ERROR');
		return Response.json({ ok: false, error: { code: e.code, message: e.message } }, {
			status: e.status, headers: { 'Cache-Control': cache, ...e.headers }
		});
	}
}

/** 保留整个 /api 命名空间，其他请求交由探针或页面处理。 */
export function apiRequest(request: CF.Request, env: App.WorkerEnv, defer?: Defer) {
	const path = new URL(request.url).pathname;
	if (path !== '/api' && !path.startsWith('/api/')) return null;
	const raw = request.url.slice(request.url.indexOf('/', request.url.indexOf('://') + 3)).split(/[?#]/, 1)[0];
	return dispatch(request, env, raw === path ? path : '/api', 'http', defer);
}

type Category = 'probe' | 'display' | 'scheduler' | 'http_check';
type IntervalParams = { range?: '24h' | '1d' | '7d' | '30d'; start?: number; end?: number };
type Selector = { fields?: string; category?: string };
type WindowParams = { range: '24h' | '1d' | '7d' | '30d'; points: number; end?: number };

function deviceClient(request: CF.Request, env: App.WorkerEnv, defer?: Defer) {
	const page = new URL(request.url);
	const management = page.pathname === '/admin' || page.pathname.startsWith('/admin/');
	function segment(uuid: string | null) {
		return typeof uuid === 'string' && /^[0-9a-f-]+$/.test(uuid) ? uuid : 'invalid';
	}
	function get(uuid: string | null, suffix: string, params: object, base = devices) {
		const url = new URL(base, page);
		// 不允许参数改变路由层级，格式错误由 HTTP 和内部客户端的同一校验处理。
		if (uuid !== null || suffix) url.pathname += '/' + segment(uuid) + suffix;
		for (const [key, value] of Object.entries(params)) {
			if (value !== undefined) url.searchParams.append(key, String(value));
		}
		// 固定目标和来源。公开渲染不向数据接口转发管理员凭证。
		const child = new Request(url.href, { method: 'GET', headers: request.headers });
		// 页面提交的实体头不属于内部 GET。
		child.headers.delete('Content-Length');
		child.headers.delete('Transfer-Encoding');
		if (!management) {
			child.headers.delete('Cookie');
			child.headers.delete('Authorization');
		}
		return dispatch(child, env, url.pathname, 'http', defer);
	}
	// 管理写操作只转交原始请求。公开页面不允许借用随请求携带的管理员凭证。
	function write(tail: string, base = adminDevices) {
		return dispatch(request, env, management ? base + tail : '/api', 'page');
	}
	// 仅允许单段配置名，避免页面参数切换内部目标路径。
	function settingPart(part: string) {
		return typeof part === 'string' && /^[a-z_]+$/.test(part) ? part : 'invalid';
	}
	return {
		settings: (params: { include_readonly?: boolean } = {}) => get(null, '', params, settings),
		settingsCategory: (category: Category | 'readonly') => get(null, '', {}, settings + '/' + settingPart(category)),
		setting: (category: Category | 'readonly', key: string) =>
			get(null, '', {}, settings + '/' + settingPart(category) + '/' + settingPart(key)),
		displayTemplates: () => get(null, '', {}, settings + '/display/templates'),
		displayTemplate: (id: number) => get(null, '', {}, settings + '/display/templates/' + (Number.isSafeInteger(id) ? id : 0)),
		displayFields: () => get(null, '', {}, settings + '/display/fields'),
		previewDisplay: () => write('/display/preview', settings),
		updateSettings: (category: Category) => write('/' + settingPart(category) + '/update', settings),
		resetSettings: (category: Category) => write('/' + settingPart(category) + '/reset', settings),
		httpChecks: (page = 1) => get(null, '', { page }, checks),
		httpCheck: (id: string) => get(id, '', {}, checks),
		httpCheckDots: (id: string, params: WindowParams | { start: number; end?: number; points: number }) =>
			get(id, '/status-dots', params, checks),
		httpCheckStats: (id: string, range?: '24h' | '7d' | '30d') => get(id, '/stats', { range }, checks),
		httpCheckConfig: (id: string) => get(id, '', {}, adminChecks),
		httpCheckLogs: (id: string, cursor?: string) => get(id, '/logs', { cursor }, adminChecks),
		createHttpCheck: () => write('', adminChecks),
		updateHttpCheck: (id: string) => write('/' + segment(id) + '/update', adminChecks),
		deleteHttpCheck: (id: string) => write('/' + segment(id) + '/delete', adminChecks),
		prepareClear: () => write('/prepare', clear),
		clearDatabase: () => write('', clear),
		systemHealth: () => get(null, '', {}, systemHealth),
		notificationHealth: () => get(null, '', {}, notificationHealth),
		adminDevices: (params: { page?: number; page_size?: number; style?: number } = {}) => get(null, '', params, adminDevices),
		deviceDiagnostics: (uuid: string) => get(uuid, '/diagnostics', {}, adminDevices),
		deviceStats: (uuid: string, params: IntervalParams = {}) => get(uuid, '/stats', params),
		deviceTraffic: (uuid: string, params: IntervalParams = {}) => get(uuid, '/traffic', params),
		notificationList: (kind: 'channels' | 'bindings' | 'events' | 'deliveries', before?: string | number,
			filters: { device_uuid?: string; http_check_uuid?: string; target_uuid?: string; target_type?: 'device' | 'http';
				event_type?: number; channel_id?: string; event_id?: number; state?: string } = {}) =>
			get(null, '', { ...filters, before }, notifications + settingPart(kind)),
		notificationDetail: (kind: 'channels' | 'bindings', id: string) => get(id, '', {}, notifications + settingPart(kind)),
		createNotification: (kind: 'channels' | 'bindings') => write('/create', notifications + settingPart(kind)),
		updateNotification: (kind: 'channels' | 'bindings', id: string) => write('/' + segment(id) + '/update', notifications + settingPart(kind)),
		deleteNotification: (kind: 'channels' | 'bindings', id: string) => write('/' + segment(id) + '/delete', notifications + settingPart(kind)),
		testNotification: (id: string) => write('/' + segment(id) + '/test', notifications + 'channels'),
		schedulerHealth: () => get(null, '', {}, health),
		registerDevice: () => write(''),
		deviceConfig: (uuid: string) => get(segment(uuid), '', {}, adminDevices),
		updateDevice: (uuid: string) => write('/' + segment(uuid) + '/update'),
		rotateDevicePsk: (uuid: string) => write('/' + segment(uuid) + '/rotate-psk'),
		deleteDevice: (uuid: string) => write('/' + segment(uuid) + '/delete'),
		devices: (params: { all?: boolean; page?: number; page_size?: number; style?: number } = {}) =>
			get(null, '', params),
		device: (uuid: string, params: Selector = {}) => get(uuid, '', params),
		fields: (uuid: string) => get(uuid, '/fields', {}),
		history: (uuid: string, params: Selector & { at: number }) => get(uuid, '/history', params),
		trends: (uuid: string, params: WindowParams & Selector) => get(uuid, '/trends', params),
		statusDots: (uuid: string, params: WindowParams) => get(uuid, '/status-dots', params)
	};
}

/** 绑定原始请求，不允许页面覆盖方法、来源、凭证或请求体。POST 只在对应的页面提交中调用。 */
export function apiClient(request: CF.Request, env: App.WorkerEnv, defer?: Defer) {
	return Object.freeze({
		...deviceClient(request, env, defer),
		login: () => dispatch(request, env, prefix + 'login', 'page'),
		me: () => dispatch(request, env, prefix + 'me', 'page'),
		refresh: () => dispatch(request, env, prefix + 'refresh', 'page'),
		logout: () => dispatch(request, env, prefix + 'logout', 'page')
	});
}

/** 仅供本次渲染使用的认证、设备查询与管理客户端。 */
export type ApiClient = ReturnType<typeof apiClient>;
