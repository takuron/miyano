import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import { getPlatformProxy } from 'wrangler';
import { migrate } from './migrate.mjs';
import { memoryCache } from './edge-cache.mjs';
import { client } from '../scripts/client.mjs';
import { apiRequest, apiClient } from '../src/lib/server/api/router.ts';
import { receiveReport } from '../src/lib/server/protocol/report.ts';

const origin = 'https://board.test';
const root = '/api/v1/admin/devices';
const auth = '/api/v1/auth/';
const id = randomUUID();
const path = root + '/' + id;
const detail = '/api/v1/devices/' + id;
const key = randomBytes(32);
const initial = {
	device_uuid: id, psk_base64: key.toString('base64'), name: ' 测试 ', enabled: false, visibility: 0,
	group_name: '亚太', tags: [' a ', 'b'], whitelist: ['cpu.used_pct.trend'], blacklist: ['cpu.arch']
};
const version = ({ revision, credential_tag }) => ({ revision, credential_tag });
let proxy, db, env, bearer;

before(async () => {
	proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: false, remoteBindings: false });
	db = proxy.env.DB;
	await migrate(db);
});
after(async () => proxy?.dispose());
beforeEach(async () => {
	await db.batch([db.prepare('DELETE FROM probe_devices'), db.prepare('DELETE FROM board_settings')]);
	const salt = randomBytes(16);
	const b64 = bytes => bytes.toString('base64').replace(/=+$/, '');
	env = {
		DB: db, ADMIN_USERNAME: 'admin', ADMIN_JWT_SECRET: randomBytes(32).toString('base64'),
		ADMIN_PASSWORD_PHC: '$pbkdf2-sha256$i=10000,l=32$' + b64(salt) + '$' +
			b64(pbkdf2Sync('test', salt, 10000, 32, 'sha256')),
		PSK_MASTER_KEY_V1: randomBytes(32).toString('base64')
	};
	bearer = await login('bearer');
});

function request(url, body, headers = bearer) {
	return new Request(origin + url, {
		method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...headers },
		body: typeof body === 'string' ? body : JSON.stringify(body)
	});
}
async function login(mode) {
	const res = await apiRequest(request(auth + 'login', { username: 'admin', password: 'test', mode }, { origin }), env);
	assert.equal(res.status, 200);
	return mode === 'cookie' ? { Cookie: res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') } :
		{ Authorization: 'Bearer ' + (await res.json()).data.access_token };
}
async function read(response, status = 200) {
	const res = await response;
	assert.equal(res.status, status);
	assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
	const result = await res.json();
	assert.equal(result.ok, status === 200);
	return result.data ?? result.error.code;
}
const call = (url, body, status, headers) => read(apiRequest(request(url, body, headers), env), status);
const page = (body, headers, url = '/admin/edit') => apiClient(request(url, body, headers), env);

test('HTTP 与 SSR 强制鉴权、同源和会话检查，公开页面不能借用身份', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	assert.equal(await call(path, undefined, 401, {}), 'AUTH_REQUIRED');
	await read(page(undefined, {}).deviceConfig(id), 401);
	await call(root, initial, 401, { origin, Cookie: '__Host-kagami-refresh=unused' });
	await call(path, undefined, 401, { Authorization: 'Bearer invalid' });
	await call(root, initial, 403, { ...bearer, origin: 'https://other.test' });
	await call(path, undefined, 404);
	await call(path + '/', undefined, 404);
	await call(path + '?id=x', undefined, 400);
	await call(path + '/delete', undefined, 405);
	const cookie = await login('cookie');
	await call(root, initial, 403, cookie);
	await read(page(initial, cookie).registerDevice(), 403);
	await read(page(initial, { ...cookie, origin: 'https://other.test' }).registerDevice(), 403);
	await read(page(undefined, cookie, '/').deviceConfig(id), 401);
	assert.equal((await page(initial, { ...cookie, origin }, '/').registerDevice()).status, 404);
	const editor = page(initial, { ...cookie, origin }, '/admin/edit?/register');
	const config = await read(editor.registerDevice());
	await read(editor.registerDevice(), 400);
	assert.deepEqual(await read(page(undefined, cookie).deviceConfig(id)), config);
	await read(page().deleteDevice(id), 405);
	await read(page().deviceConfig(id + '/delete'), 400);
	assert.equal((await apiRequest(request(auth + 'logout', {}, { ...cookie, origin }), env)).status, 200);
	assert.equal(await read(page(undefined, cookie).deviceConfig(id), 401), 'SESSION_REVOKED');
	await call(path, undefined, 401, cookie);
	t.mock.timers.tick(3600000);
	assert.equal(await call(path, undefined, 401), 'ACCESS_EXPIRED');
	assert.equal(await read(page().deviceConfig(id), 401), 'ACCESS_EXPIRED');
});

test('登记严格校验必填项及类型，D1 故障回滚，重复登记不覆盖', async () => {
	for (const field of ['device_uuid', 'psk_base64', 'name', 'enabled', 'visibility']) {
		await call(root, { ...initial, [field]: undefined }, 400);
	}
	for (const patch of [
		{ device_uuid: 'bad' }, { psk_base64: 'bad' }, { name: '  ' }, { name: null }, { enabled: 1 },
		{ visibility: '2' }, { tags: ['a', ' a'] }, { tags: [{}] }, { name: '汉'.repeat(43) },
		{ tags: Array(17).fill('a') }, { permissions: 4 }, { blacklist: ['cpu.bad'] },
		{ whitelist: ['cpu.arch', 'cpu.arch'] }, { sort_order: 2147483648 }, { offline_after_periods: 2 },
		{ expected_report_interval_s: 59 }, { expected_report_interval_s: 3002399751581 },
		{ revision: 1 }, { asset_metadata: {} }, { preview: true }
	]) await call(root, { ...initial, ...patch }, 400);
	await call(root, JSON.stringify(initial).replace('{', '{"name":"dup",'), 400);
	await call(root, { ...initial, description: 'a'.repeat(4096) }, 413);
	const master = env.PSK_MASTER_KEY_V1;
	delete env.PSK_MASTER_KEY_V1;
	await call(root, initial, 503);
	env.PSK_MASTER_KEY_V1 = master;
	await db.prepare("CREATE TRIGGER reject_key BEFORE INSERT ON probe_credentials BEGIN SELECT RAISE(ABORT,'test'); END").run();
	try {
		await call(root, initial, 503);
		assert.equal(await db.prepare('SELECT 1 FROM probe_devices').first(), null);
		assert.equal(await db.prepare('SELECT 1 FROM probe_latest').first(), null);
	} finally {
		await db.prepare('DROP TRIGGER reject_key').run();
	}
	const created = await call(root, { ...initial, visibility: 2 });
	assert.equal(created.enabled, false);
	assert.equal((await call(detail, undefined, 200, {})).device.name, '测试');
	assert.equal(await call(root, { ...initial, name: 'changed' }, 409), 'DEVICE_EXISTS');
	assert.deepEqual(await call(path), created);
});

test('局部合并后校验，公开权限直接生效，空值和零值可写，过期版本不能覆盖', async () => {
	const created = await call(root, initial);
	const first = version(created);
	const update = path + '/update';
	await call(update, first, 400);
	for (const patch of [{ name: null, visibility: 1 }, { offline_after_periods: 0 }, { status: 8 },
		{ credential_tag: null }, { revision: '1' }, { confirm_l2: [] }, { tags: null }]) {
		await call(update, { ...first, ...patch }, 400);
	}
	assert.deepEqual(await call(path), created);
	const changes = { enabled: true, visibility: 2, permissions: 1, whitelist: ['cpu.used_pct'],
		sort_order: -1, description: ' hello ', expected_report_interval_s: 60, offline_after_periods: 4 };
	const saved = await read(page({ ...first, ...changes }).updateDevice(id));
	assert.deepEqual(saved, { ...created, ...changes, description: 'hello', revision: 2, updated_at: saved.updated_at });
	assert.deepEqual((await call(detail + '/fields', undefined, 200, {})).current, ['cpu.used_pct']);
	assert.equal(await call(update, { ...first, name: '旧' }, 409), 'DEVICE_CONFLICT');
	await call(update, { ...version(saved), name: null }, 400);
	const hidden = await call(update, { ...version(saved), visibility: 0, name: null,
		sort_order: 0, tags: [], whitelist: [], description: null });
	assert.equal(hidden.name, null);
	assert.equal(hidden.sort_order, 0);
	assert.deepEqual(hidden.tags, []);
	assert.deepEqual(hidden.whitelist, []);
	await call(detail, undefined, 404, {});
});

test('主表及凭证并发写入最多一个成功，重登后旧删除请求失效', async () => {
	const first = version(await call(root, initial));
	const statuses = await Promise.all([
		request(path + '/update', { ...first, name: '新名称' }),
		request(path + '/rotate-psk', { ...first, psk_base64: randomBytes(32).toString('base64') })
	].map(async req => (await apiRequest(req, env)).status));
	assert.deepEqual(statuses.sort(), [200, 409]);
	const saved = await call(path);
	await call(path + '/delete', { ...version(saved), confirm_uuid: randomUUID() }, 400);
	await call(path + '/delete', { ...version(saved), confirm_uuid: id });
	await call(path + '/delete', { ...version(saved), confirm_uuid: id }, 404);
	const next = await call(root, initial);
	assert.notEqual(next.credential_tag, first.credential_tag);
	await call(path + '/delete', { ...first, confirm_uuid: id }, 409);
	assert.deepEqual(await call(path), next);
});

test('管理配置独立于私有监控，停收、轮换和删除后旧凭证及连接不能继续写入', async () => {
	const { ctx, flush } = memoryCache();
	const session = {};
	const now = Math.floor(Date.now() / 1000);
	async function report(psk, at, wss = true) {
		const agent = client(id, psk);
		const bytes = agent.packet(JSON.stringify({ version: 1, reported_at: at, status: 8,
			data: [{ k: 'cpu.used_pct', v: '36' }] }));
		const result = await receiveReport(env, ctx, Uint8Array.from(bytes).buffer, Date.now(),
			wss ? { uuid: id, session, origin } : { origin });
		await flush();
		return typeof result === 'string' ? result : agent.ack(Buffer.from(result), at);
	}
	const config = await call(root, { ...initial, enabled: true });
	assert.match(config.credential_tag, /^[a-f0-9]{64}$/);
	assert.deepEqual(config, {
		device_uuid: id, revision: 1, updated_at: config.updated_at, credential_tag: config.credential_tag,
		name: '测试', enabled: true, visibility: 0, group_name: '亚太', tags: ['a', 'b'], sort_order: 0,
		description: null, provider: null, location: null, region: null, permissions: 0,
		whitelist: initial.whitelist, blacklist: initial.blacklist, expected_report_interval_s: 300, offline_after_periods: 3
	});
	assert.equal(await report(key, now - 60), 'stored');
	assert.equal((await call(detail)).device.metrics['cpu.used_pct'], 36);
	await call(detail, undefined, 404, {});
	assert.deepEqual(await call(path), config);
	const paused = await call(path + '/update', { ...version(config), enabled: false });
	assert.equal(await report(key, now), 'unauthorized');
	assert.equal(await report(key, now, false), 'unauthorized');
	const nextKey = randomBytes(32);
	const rotated = await read(page({ ...version(paused), psk_base64: nextKey.toString('base64') }).rotateDevicePsk(id));
	assert.notEqual(rotated.credential_tag, paused.credential_tag);
	assert.deepEqual(rotated, { ...paused, credential_tag: rotated.credential_tag });
	assert.deepEqual(await call(path), rotated);
	await call(path + '/update', { ...version(paused), enabled: true }, 409);
	const active = await call(path + '/update', { ...version(rotated), enabled: true });
	assert.equal(await report(key, now), 'unauthorized');
	assert.equal(await report(key, now, false), 'unauthorized');
	assert.equal(await report(nextKey, now, false), 'stored');
	assert.equal(await db.prepare('SELECT count(*) AS n FROM probe_history').first('n'), 2);
	assert.deepEqual(await read(page({ ...version(active), confirm_uuid: id }).deleteDevice(id)),
		{ device_uuid: id, deleted: true });
	assert.equal(await report(nextKey, now), 'unauthorized');
	await call(path, undefined, 404);
	for (const table of ['probe_devices', 'probe_latest', 'probe_history', 'probe_credentials']) {
		assert.equal(await db.prepare('SELECT 1 FROM ' + table).first(), null);
	}
});

test('巡查健康快照在 HTTP 和 SSR 共用管理员鉴权，故障返回 503', async () => {
	const url = '/api/v1/admin/scheduler/health';
	const snapshot = {
		status: 'idle', recent: null,
		queues: { pending: 0, ready: 0, retrying: 0, oldest_wait_s: 0 },
		budget: { credits_per_tick: 100, mean_planned: null, peak_planned: null }
	};
	let calls = 0;
	env.SCHEDULER = {
		getByName(name) {
			assert.equal(name, 'global');
			return {
				async fetch(target) {
					calls++;
					assert.equal(new URL(target).pathname, '/health');
					return Response.json(snapshot);
				}
			};
		}
	};
	await call(url, undefined, 401, {});
	await call(url, undefined, 401, { Authorization: 'Bearer bad' });
	await call(url, undefined, 403, { ...bearer, origin: 'https://other.test' });
	await call(url + '?x=1', undefined, 400);
	await call(url, {}, 405);
	await read(page(undefined, bearer, '/').schedulerHealth(), 401);
	assert.equal(calls, 0);
	assert.deepEqual(await call(url), snapshot);
	assert.deepEqual(await read(page(undefined, await login('cookie')).schedulerHealth()), await call(url));
	assert.equal(calls, 3);
	delete env.SCHEDULER;
	assert.equal(await call(url, undefined, 503), 'SERVICE_UNAVAILABLE');
});

test('登记、巡查规则变化和删除通知对应的设备，展示修改不触发复查', async () => {
	const notified = [];
	env.SCHEDULER = { getByName: () => ({ async fetch(url, options) {
		assert.equal(new URL(url).pathname, '/refresh');
		notified.push(new Headers(options.headers).get('X-Inspection-Device'));
		return Response.json({ ok: true });
	} }) };
	const created = await call(root, initial);
	const edited = await call(path + '/update', { ...version(created), description: '仅展示' });
	assert.deepEqual(notified, [id]);
	const active = await call(path + '/update', { ...version(edited), enabled: true });
	const changed = await call(path + '/update', { ...version(active), expected_report_interval_s: 90 });
	await call(path + '/delete', { ...version(changed), confirm_uuid: id });
	assert.deepEqual(notified, [id, id, id, id]);
});
