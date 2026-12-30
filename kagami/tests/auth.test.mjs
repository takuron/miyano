import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createHmac, hkdfSync, pbkdf2Sync } from 'node:crypto';
import { getPlatformProxy } from 'wrangler';
import { migrate } from './migrate.mjs';
import { apiRequest, apiClient } from '../src/lib/server/api/router.ts';
import { credentials } from '../src/lib/server/api/credentials.ts';

const origin = 'https://board.test';
const prefix = origin + '/api/v1/auth/';
const user = { username: '管理员', password: ' 密码: "🔑" ' };
const bearer = { ...user, mode: 'bearer', remember: true };
const root = Buffer.alloc(32, 17);
const b64 = bytes => bytes.toString('base64').replace(/=+$/, '');
function phc(i = 10000, length = 32, salt = Buffer.alloc(16), params = 'i=' + i + ',l=' + length) {
	return ['$pbkdf2-sha256', params, b64(salt), b64(pbkdf2Sync(user.password, salt, i, length, 'sha256'))].join('$');
}
let proxy, db, env;
before(async () => {
	proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: false, remoteBindings: false });
	db = proxy.env.DB;
	await migrate(db);
});
after(async () => proxy?.dispose());
beforeEach(async () => {
	await db.prepare("DELETE FROM board_settings WHERE category IN ('auth_limit','auth_session')").run();
	env = {
		DB: db, ADMIN_USERNAME: user.username, ADMIN_PASSWORD_PHC: phc(), ADMIN_JWT_SECRET: root.toString('base64')
	};
});
function request(action, body, headers = {}) {
	return new Request(prefix + action, {
		method: body === undefined ? 'GET' : 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: typeof body === 'string' ? body : JSON.stringify(body)
	});
}
const call = (...args) => apiRequest(request(...args), env);
const auth = token => ({ authorization: 'Bearer ' + token });
const cookies = response => response.headers.getSetCookie().map(x => x.split(';')[0]).join('; ');
async function data(response, status = 200) {
	assert.equal(response.headers.get('Cache-Control'), 'no-store');
	assert.equal(response.status, status);
	const result = await response.json();
	assert.equal(result.ok, status === 200);
	return result.data ?? result.error.code;
}

test('独立 PBKDF2 向量、参数顺序、配置错误和登录失败', async () => {
	for (const value of [phc(3, 18, Buffer.from('abc'), 'i=3'), phc(11000, 32, Buffer.alloc(8), 'l=32,i=11000')]) {
		env.ADMIN_PASSWORD_PHC = value;
		await data(await call('login', bearer));
	}
	for (const bad of ['', 'l=32', 'i=0', 'i=2,i=3', 'i=1,l=33', 'i=4294967296', 'x=2,i=1']) {
		env.ADMIN_PASSWORD_PHC = phc(1, 32, Buffer.alloc(8), bad);
		assert.equal(await data(await call('login', bearer), 503), 'AUTH_NOT_CONFIGURED');
	}
	env.ADMIN_PASSWORD_PHC = phc();
	for (const field of ['username', 'password']) {
		assert.equal(await data(await call('login', { ...bearer, [field]: 'wrong' }), 401), 'INVALID_CREDENTIALS');
	}
	delete env.ADMIN_JWT_SECRET;
	await data(await call('me'), 503);
});

test('严格分派、大小、来源、重复键和混合凭证', async () => {
	assert.equal(apiRequest(new Request(origin + '/'), env), null);
	for (const path of ['/api', '/api/v1/auth/login/', '/api/foo']) {
		await data(await apiRequest(new Request(origin + path), env), 404);
	}
	const wrong = await call('login');
	assert.equal(wrong.headers.get('Allow'), 'POST');
	await data(wrong, 405);
	await data(await call('me?token=x'), 400);
	await data(await call('login', user), 403);
	await data(await call('login', bearer, { origin: 'https://else.test' }), 403);
	await data(await call('login', bearer, { cookie: '__Host-kagami-access=x' }), 400);
	await data(await call('login', bearer, { 'Content-Type': 'text/plain' }), 415);
	await data(await call('login', ' '.repeat(4097)), 413);
	assert.equal(await data(await call('login', '{'), 400), 'INVALID_JSON');
	for (const bad of [{ ...bearer, extra: 1 }, { ...bearer, remember: null }, { ...bearer, password: '汉'.repeat(342) },
		JSON.stringify(bearer).replace('{', '{"\\u006dode":"cookie",')]) await data(await call('login', bad), 400);
	assert.equal(await db.prepare('SELECT count(*) AS n FROM board_settings').first('n'), 0);
});

test('Cookie 生命周期、模式绑定和注销', async () => {
	const simple = await call('login', user, { origin });
	const [access, clear] = simple.headers.getSetCookie();
	assert.doesNotMatch(access, /Max-Age|Domain/i);
	assert.match(clear, /Max-Age=0/);
	assert.equal((await data(simple)).remember, false);
	const response = await call('login', { ...user, remember: true }, { origin });
	for (const line of response.headers.getSetCookie()) {
		assert.match(line, /Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=[1-9]/);
		assert.doesNotMatch(line, /Domain/i);
	}
	const result = await data(response);
	assert.equal(Object.keys(result).length, 4);
	const cookie = cookies(response);
	assert.deepEqual(await data(await call('me', undefined, { cookie })), result);
	await data(await call('me', undefined, auth(cookie.split(';')[0].split('=')[1])), 400);
	await data(await call('refresh', {}, { cookie }), 403);
	const rotated = await call('refresh', {}, { cookie, origin });
	await data(rotated);
	await data(await call('refresh', {}, { cookie, origin }), 401);
	await data(await call('logout', {}, { origin, cookie: access.split(';')[0] + '; ' + cookies(rotated).split('; ')[1] }), 400);
	const out = await call('logout', {}, { origin, cookie: cookies(rotated) });
	assert.equal(out.headers.getSetCookie().filter(s => s.includes('Max-Age=0')).length, 2);
	await data(out);
	await data(await call('me', undefined, { cookie }), 401);
});

test('独立 HKDF 和 HS256 向量、重启、模式隔离和凭证变更', async () => {
	const response = await call('login', bearer);
	assert.equal(response.headers.has('Set-Cookie'), false);
	const { access_token, refresh_token } = await data(response);
	const key = (...args) => hkdfSync('sha256', root, '', JSON.stringify(['miyanokagami', 'v1', ...args]), 32);
	const mac = (key, input) => createHmac('sha256', key).update(input).digest('base64url');
	const version = mac(key('credential'), JSON.stringify([user.username, env.ADMIN_PASSWORD_PHC]));
	assert.equal((await credentials(env)).version, version);
	for (const [token, purpose] of [[access_token, 'access'], [refresh_token, 'refresh']]) {
		const [h, p, signature] = token.split('.');
		const { iat } = JSON.parse(Buffer.from(p, 'base64url'));
		assert.equal(signature, mac(key(purpose, version, String(Math.floor(iat / 86400))), h + '.' + p));
	}
	await data(await call('me', undefined, auth(refresh_token)), 401);
	await data(await call('refresh', { refresh_token: access_token }), 401);
	const me = request('me', undefined, auth(access_token));
	await data(await apiRequest(me, env));
	env = { ...env };
	assert.equal(Object.keys(await data(await apiClient(me, env).me())).length, 4);
	assert.equal(await data(await apiClient(request('me'), env).me(), 401), 'AUTH_REQUIRED');
	env.ADMIN_PASSWORD_PHC = phc(10001);
	await data(await apiRequest(me, env), 401);
	env.ADMIN_PASSWORD_PHC = phc();
	env.DB = {};
	await data(await apiRequest(me, env), 503);
	env.DB = db;
	await data(await apiRequest(me, env));
});

test('并发刷新只提交一次，旧摘要不能注销新会话，注销后旧令牌立即失效', async () => {
	const result = await data(await call('login', bearer));
	const old = { refresh_token: result.refresh_token };
	const responses = await Promise.all([call('refresh', old), call('refresh', old)]);
	assert.equal(responses.filter(r => r.ok).length, 1);
	assert.ok([401, 409].includes(responses.find(r => !r.ok).status));
	const next = await data(responses.find(r => r.ok));
	await data(await call('refresh', old), 401);
	await data(await call('logout', old));
	await data(await call('me', undefined, auth(result.access_token)));
	for (let i = 0; i < 2; i++) await data(await call('logout', {}, auth(next.access_token)));
	await data(await call('me', undefined, auth(result.access_token)), 401);
	await data(await call('refresh', { refresh_token: next.refresh_token }), 401);
	await data(await call('me', undefined, auth(next.access_token)), 401);
});

test('跨日和七天固定截止，过期或伪造 JWT 不读取 D1', async t => {
	const start = (Math.floor(Date.now() / 86400000) + 2) * 86400 - 5;
	t.mock.timers.enable({ apis: ['Date'], now: start * 1000 });
	const simple = await data(await call('login', { ...bearer, remember: false }));
	assert.equal(simple.refresh_token, undefined);
	const long = await data(await call('login', bearer));
	t.mock.timers.setTime((start + 3599) * 1000);
	await data(await call('me', undefined, auth(simple.access_token)));
	let reads = 0;
	env.DB = { prepare() { reads++; throw Error(); } };
	t.mock.timers.setTime((start + 3600) * 1000);
	assert.equal(await data(await call('me', undefined, auth(simple.access_token)), 401), 'ACCESS_EXPIRED');
	await data(await call('me', undefined, auth(long.access_token + 'x')), 401);
	assert.equal(reads, 0);
	env.DB = db;
	t.mock.timers.setTime((start + 604799) * 1000);
	const last = await data(await call('refresh', { refresh_token: long.refresh_token }));
	assert.equal(last.access_expires_at, start + 604800);
	t.mock.timers.setTime((start + 604800) * 1000);
	await data(await call('me', undefined, auth(last.access_token)), 401);
	await data(await call('refresh', { refresh_token: last.refresh_token }), 401);
});

test('D1 并发限流、五会话上限与全局拒绝不新增来源', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: Math.floor(Date.now() / 60000) * 60000 + 1000 });
	const results = await Promise.all(Array.from({ length: 7 }, (_, i) =>
		call('login', bearer, { 'X-Forwarded-For': String(i) })));
	assert.equal(results.filter(r => r.ok).length, 5);
	assert.equal(results.filter(r => r.status === 429).length, 2);
	assert.equal(results.find(r => !r.ok).headers.get('Retry-After'), '59');
	await data(await call('login', bearer, { 'CF-Connecting-IP': '192.0.2.1' }));
	assert.equal(await db.prepare("SELECT count(*) AS n FROM board_settings WHERE category='auth_session'").first('n'), 5);
	await db.prepare("UPDATE board_settings SET value=json_set(value,'$.attempts',30) WHERE key='global'").run();
	await data(await call('login', bearer, { 'CF-Connecting-IP': '192.0.2.2' }), 429);
	assert.equal(await db.prepare("SELECT count(*) AS n FROM board_settings WHERE category='auth_limit'").first('n'), 3);
});

test('内部调用与 HTTP 共用原始来源、参数和会话验证，GET 不能隐式刷新', async () => {
	const page = (body, headers) => apiClient(new Request(origin + '/page',
		request('login', body, headers)), env);
	await data(await page(user, { origin: 'https://else.test' }).login(), 403);
	await data(await page({ ...user, extra: 1 }, { origin }).login(), 400);
	const response = await page({ ...user, remember: true }, { origin }).login();
	const active = { origin, cookie: cookies(response) };
	const client = page(undefined, active);
	assert.deepEqual(await data(await client.me()), await data(response));
	await data(await client.refresh(), 405);
	const fresh = await page({}, active).refresh();
	await data(fresh);
	await data(await page({}, { origin, cookie: cookies(fresh) }).logout());
	await data(await client.me(), 401);
	await data(await call('me', undefined, active), 401);
});

test('刷新提交前注销时返回冲突，不会恢复会话。D1 删除失败时保留会话', async () => {
	const { access_token, refresh_token } = await data(await call('login', bearer));
	const normal = env;
	const logout = () => apiRequest(request('logout', {}, auth(access_token)), normal);
	await db.prepare("CREATE TRIGGER fail_delete BEFORE DELETE ON board_settings BEGIN SELECT RAISE(ABORT,'fail'); END").run();
	try {
		assert.equal(await data(await logout(), 503), 'SERVICE_UNAVAILABLE');
	} finally {
		await db.prepare('DROP TRIGGER fail_delete').run();
	}
	env = { ...normal, DB: {
		prepare: sql => db.prepare(sql),
		async batch(statements) {
			await data(await logout());
			return db.batch(statements);
		}
	} };
	assert.equal(await data(await call('refresh', { refresh_token }), 409), 'REFRESH_CONFLICT');
	await data(await call('refresh', { refresh_token }), 401);
});

test('页面查询串不进入认证 API，直接 HTTP 仍拒绝查询串', async () => {
	const response = await apiClient(new Request(origin + '/login?/submit',
		request('login', user, { origin })), env).login();
	const cookie = cookies(response);
	await data(response);
	await data(await apiClient(new Request(origin + '/admin?tab=1', { headers: { cookie } }), env).me());
	await data(await call('me?tab=1', undefined, { cookie }), 400);
	await data(await call('login?/submit', user, { origin }), 400);
});

test('刷新提交跨过 D1 截止秒时报告过期', async () => {
	const { refresh_token, session_expires_at } = await data(await call('login', bearer));
	env.DB = {
		prepare(sql) {
			if (sql.includes('AS current_s')) return { first: async () => session_expires_at };
			return db.prepare(sql);
		},
		async batch() { return [{ results: [] }]; }
	};
	assert.equal(await data(await call('refresh', { refresh_token }), 401), 'SESSION_EXPIRED');
});

test('并发复用管理员密钥，隔离用途、周期和部署配置，超过容量后重新派生', async () => {
	const [first, second] = await Promise.all([credentials(env), credentials({ ...env })]);
	assert.equal(first, second);
	const [a, b] = await Promise.all([first.signingKey('access', '1'), second.signingKey('access', '1')]);
	assert.equal(a, b);
	assert.equal(a.extractable, false);
	assert.notEqual(a, await first.signingKey('refresh', '1'));
	for (let i = 2; i <= 17; i++) assert.notEqual(a, await first.signingKey('access', String(i)));
	assert.notEqual(a, await first.signingKey('access', '1'));
	for (const changed of [
		{ ADMIN_USERNAME: 'other' }, { ADMIN_PASSWORD_PHC: phc(11000) },
		{ ADMIN_JWT_SECRET: Buffer.alloc(32, 9).toString('base64') }
	]) {
		const current = await credentials(env);
		const next = await credentials({ ...env, ...changed });
		assert.notEqual(current.version, next.version);
		assert.notEqual(await current.signingKey('access', '1'), await next.signingKey('access', '1'));
	}
});

test('密钥派生失败不污染后续请求', async t => {
	const local = { ...env, ADMIN_USERNAME: 'retry' };
	const failure = () => Promise.reject(new Error('temporary'));
	const mock = t.mock.method(crypto.subtle, 'deriveKey');
	mock.mock.mockImplementationOnce(failure);
	await assert.rejects(credentials(local), { code: 'AUTH_NOT_CONFIGURED' });
	const current = await credentials(local);
	mock.mock.mockImplementationOnce(failure);
	await assert.rejects(current.signingKey('access', '12'));
	assert.equal((await current.signingKey('access', '12')).extractable, false);
});
