import { edgeCache } from '../storage/edge-cache.ts';
import type * as CF from '@cloudflare/workers-types';
import {
	createSession, readSessionFresh, readSessionView, reserveLogin, revokeSession, rotateSession, type Session
} from '../storage/auth-state.ts';
import { credentials, issue, tokenHash, validText, verify, type Credentials } from './credentials.ts';
import { ApiError, stored } from './errors.ts';

declare const Response: typeof CF.Response;
const accessName = '__Host-kagami-access';
const refreshName = '__Host-kagami-refresh';
const now = () => Math.floor(Date.now() / 1000);
const invalid = () => new ApiError(400, 'INVALID_REQUEST');
const revoked = () => new ApiError(401, 'SESSION_REVOKED');
type Mode = Session['mode'];
type Body = Record<string, unknown>;

function success(data: object) {
	return Response.json({ ok: true, data }, { headers: { 'Cache-Control': 'no-store' } });
}

function cookie(response: CF.Response, name: string, token?: string, end?: number) {
	const age = token ? (end === undefined ? '' : '; Max-Age=' + Math.max(0, end - now())) : '; Max-Age=0';
	response.headers.append('Set-Cookie', name + '=' + (token ?? '') +
		'; Path=/; Secure; HttpOnly; SameSite=Strict' + age);
}

function info(auth: Credentials, session: Pick<Session, 'remember' | 'expires_at'>, exp: number) {
	return { username: auth.username, remember: session.remember,
		access_expires_at: exp, session_expires_at: session.expires_at };
}

function signed(auth: Credentials, session: Session, tokens: Awaited<ReturnType<typeof issue>>) {
	const data = info(auth, session, tokens.accessEnd);
	if (session.mode === 'bearer') {
		return success({ ...data, access_token: tokens.access, refresh_token: tokens.refresh });
	}
	const response = success(data);
	cookie(response, accessName, tokens.access, session.remember ? tokens.accessEnd : undefined);
	cookie(response, refreshName, tokens.refresh, session.expires_at);
	return response;
}

async function login(env: App.WorkerEnv, mode: Mode, ip: string, body: Body, origin: string) {
	const { username, password, remember = false } = body;
	if (Object.keys(body).some(key => !['username', 'password', 'remember', 'mode'].includes(key)) ||
		!validText(username, 128) || !validText(password, 1024) || typeof remember !== 'boolean') throw invalid();
	const auth = await credentials(env);
	const until = await stored(reserveLogin({ DB: env.DB, cache: edgeCache(origin) }, 'ip.' + await auth.source(ip)));
	if (until) throw new ApiError(429, 'RATE_LIMITED', {
		'Retry-After': String(Math.max(1, Math.ceil(until - Date.now() / 1000)))
	});
	if (!await auth.matches(username, password)) throw new ApiError(401, 'INVALID_CREDENTIALS');

	const sid = crypto.randomUUID();
	const created_at = now();
	const expires_at = created_at + (remember ? 604800 : 3600);
	const tokens = await issue(auth, sid, created_at, expires_at, remember ? 0 : undefined);
	const base = { version: 1, credential_version: auth.version, mode, created_at, expires_at } as const;
	const session: Session = tokens.refresh
		? { ...base, remember: true, generation: 0, refresh_hash: await tokenHash(tokens.refresh) }
		: { ...base, remember: false };
	await stored(createSession(env, sid, session));
	return signed(auth, session, tokens);
}

async function refresh(env: App.WorkerEnv, auth: Credentials, mode: Mode, token: string) {
	const { sid, exp, generation } = await verify(auth, token, 'refresh');
	const row = await stored(readSessionFresh(env.DB, sid));
	if (!row || row.value.credential_version !== auth.version) throw revoked();
	const session = row.value;
	if (session.mode !== mode) throw invalid();
	const current = now();
	if (session.expires_at <= current) throw new ApiError(401, 'SESSION_EXPIRED');
	if (!session.remember || session.expires_at !== exp || generation !== session.generation ||
		session.refresh_hash !== await tokenHash(token)) throw revoked();

	const tokens = await issue(auth, sid, current, exp, session.generation + 1);
	const hash = await tokenHash(tokens.refresh!);
	const result = await stored(rotateSession(env.DB, sid, row.revision, session, hash));
	if (result === 'expired') throw new ApiError(401, 'SESSION_EXPIRED');
	if (result === 'conflict') {
		throw new ApiError(409, 'REFRESH_CONFLICT');
	}
	return signed(auth, session, tokens);
}

async function logout(env: App.WorkerEnv, auth: Credentials, mode: Mode, access?: string, refresh?: string) {
	// 无效令牌不能阻止清除本地 Cookie，也不能用来指定删除目标。
	async function candidate(token: string | undefined, purpose: 'access' | 'refresh') {
		if (!token) return;
		let claims;
		try {
			claims = await verify(auth, token, purpose);
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) return;
			throw error;
		}
		const { sid, exp, generation } = claims;
		const row = await stored(readSessionFresh(env.DB, sid));
		if (!row) return;
		const session = row.value;
		if (session.mode !== mode) throw invalid();
		if (session.credential_version !== auth.version || session.expires_at <= now()) return;
		const hash = purpose === 'refresh' ? await tokenHash(token) : null;
		if (hash && (!session.remember || session.generation !== generation ||
			session.refresh_hash !== hash || session.expires_at !== exp)) return;
		return { sid, hash };
	}
	const a = await candidate(access, 'access');
	const r = await candidate(refresh, 'refresh');
	if (a && r && a.sid !== r.sid) throw invalid();
	const current = a ?? r;
	if (current) await stored(revokeSession(env, current.sid, auth.version, mode, current.hash));
	const response = success({ logged_out: true });
	if (mode === 'cookie') {
		cookie(response, accessName);
		cookie(response, refreshName);
	}
	return response;
}

function parseCookies(header: string) {
	const result = new Map<string, string>();
	for (const part of header.split(';')) {
		const i = part.indexOf('=');
		if (i < 0) continue;
		const name = part.slice(0, i).trim();
		if (name !== accessName && name !== refreshName) continue;
		if (result.has(name)) throw invalid();
		result.set(name, part.slice(i + 1).trim());
	}
	return result;
}

function requestMode(request: CF.Request, action: string, body: Body) {
	const headers = request.headers;
	const origin = headers.get('Origin');
	const cookies = parseCookies(headers.get('Cookie') ?? '');
	const authorization = headers.get('Authorization');
	const header = authorization !== null;
	const inBody = 'refresh_token' in body;
	const mode = action === 'login' ? (body.mode === undefined ? 'cookie' : body.mode)
		: header || inBody ? 'bearer' : 'cookie';
	if (mode !== 'cookie' && mode !== 'bearer') throw invalid();
	if (origin !== null ? origin !== new URL(request.url).origin : mode === 'cookie' && request.method === 'POST') {
		throw new ApiError(403, 'ORIGIN_FORBIDDEN');
	}
	if ((mode === 'bearer' && cookies.size) || (mode === 'cookie' && header)) throw invalid();
	const access = header ? /^Bearer +([^\s,]+)$/i.exec(authorization)?.[1] : cookies.get(accessName);
	return { headers, cookies, mode: mode as Mode, header, inBody, access };
}

async function checkAccess(env: App.WorkerEnv, auth: Credentials, access: string, mode: Mode) {
	const { sid, exp } = await verify(auth, access, 'access');
	const session = await stored(readSessionView(env, sid, auth.version));
	if (exp <= now()) throw new ApiError(401, 'ACCESS_EXPIRED');
	if (!session || session.expires_at < exp) throw revoked();
	if (session.mode !== mode) throw invalid();
	return info(auth, session, exp);
}

/** 查询只有完全未传 Access 时才走公开权限，禁止把无效凭证降级为匿名。 */
export async function queryScope(request: CF.Request, env: App.WorkerEnv) {
	const { mode, header, cookies, access } = requestMode(request, 'query', {});
	if (!header && !cookies.has(accessName)) return 'public';
	if (!access) throw new ApiError(401, 'INVALID_TOKEN');
	await checkAccess(env, await credentials(env), access, mode);
	return 'admin';
}

/** 核对同源和凭证传递方式，按固定接口执行会话操作。 */
export async function authenticateRequest(request: CF.Request, env: App.WorkerEnv, action: string, body: Body) {
	const { headers, cookies, mode, header, inBody, access } = requestMode(request, action, body);
	if (action === 'login') {
		// 缺少边缘地址的本地请求共享一个额度，忽略客户端转发头。
		return login(env, mode, headers.get('CF-Connecting-IP') || 'unknown', body, new URL(request.url).origin);
	}
	if (Object.keys(body).some(key => key !== 'refresh_token') ||
		(inBody && (typeof body.refresh_token !== 'string' || !body.refresh_token)) ||
		(header && (inBody || action === 'refresh'))) throw invalid();

	const auth = await credentials(env);
	const refreshToken = inBody ? body.refresh_token as string : cookies.get(refreshName);
	if (header && !access) throw new ApiError(401, 'INVALID_TOKEN');
	if (action === 'logout') return logout(env, auth, mode, access, refreshToken);
	if (action === 'refresh') {
		if (!refreshToken) throw new ApiError(401, 'AUTH_REQUIRED');
		return refresh(env, auth, mode, refreshToken);
	}
	if (!access) throw new ApiError(401, 'AUTH_REQUIRED');
	return success(await checkAccess(env, auth, access, mode));
}
