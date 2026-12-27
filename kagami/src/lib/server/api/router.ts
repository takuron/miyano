import type * as CF from '@cloudflare/workers-types';
import { authenticateRequest } from './auth.ts';
import { ApiError } from './errors.ts';

declare const Response: typeof CF.Response;
const prefix = '/api/v1/auth/';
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

async function dispatch(request: CF.Request, env: App.WorkerEnv, path: string) {
	try {
		const url = new URL(request.url);
		const action = path.slice(prefix.length);
		const method = routes.get(action);
		if (!path.startsWith(prefix) || !method) throw new ApiError(404, 'NOT_FOUND');
		if (method !== request.method) throw new ApiError(405, 'METHOD_NOT_ALLOWED', { Allow: method });
		if (url.protocol !== 'https:' || request.url.includes('?') || request.url.includes('#') ||
			request.url.includes('\\') || url.username || url.password || request.headers.has('Upgrade')) {
			throw new ApiError(400, 'INVALID_REQUEST');
		}
		return await authenticateRequest(request, env, action, await readBody(request));
	} catch (error) {
		const e = error instanceof ApiError ? error : new ApiError(500, 'INTERNAL_ERROR');
		return Response.json({ ok: false, error: { code: e.code, message: e.message } }, {
			status: e.status, headers: { 'Cache-Control': 'no-store', ...e.headers }
		});
	}
}

/** 保留整个 /api 命名空间，其他请求交由探针或页面处理。 */
export function apiRequest(request: CF.Request, env: App.WorkerEnv) {
	const path = new URL(request.url).pathname;
	if (path !== '/api' && !path.startsWith('/api/')) return null;
	const raw = request.url.slice(request.url.indexOf('/', request.url.indexOf('://') + 3)).split(/[?#]/, 1)[0];
	return dispatch(request, env, raw === path ? path : '/api');
}

/** 绑定原始请求，不允许页面覆盖方法、来源、凭证或请求体。POST 只在对应的页面提交中调用。 */
export function apiClient(request: CF.Request, env: App.WorkerEnv) {
	return Object.freeze({
		login: () => dispatch(request, env, prefix + 'login'),
		me: () => dispatch(request, env, prefix + 'me'),
		refresh: () => dispatch(request, env, prefix + 'refresh'),
		logout: () => dispatch(request, env, prefix + 'logout')
	});
}

/** 仅供本次渲染使用的管理 API 客户端。 */
export type ApiClient = ReturnType<typeof apiClient>;
