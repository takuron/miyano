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
		{ tags: Array(17).fill('a') }, { permissions: 7 }, { blacklist: ['cpu.bad'] },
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

const settings = '/api/v1/admin/settings';

test('面板配置只向管理员开放固定项，单项和整类读取隔离会话、密钥与部署路径', async () => {
	const cookie = await login('cookie');
	await call(settings, undefined, 401, {});
	await read(page(undefined, cookie, '/').setting('readonly', 'admin_username'), 401);
	await read(page(undefined, cookie, '/').settings({ include_readonly: true }), 401);
	for (const suffix of ['/auth_session', '/auth_limit/global', '/readonly/ADMIN_PASSWORD_PHC',
		'/readonly/__proto__', '/probe/offline_timeout_s', '/probe/constructor', '/display/templates/7']) {
		await call(settings + suffix, undefined, 404);
	}
	for (const suffix of ['?include_readonly=1', '?include_readonly=true&include_readonly=false',
		'?other=true', '/display?include_readonly=true']) await call(settings + suffix, undefined, 400);
	await call(settings + '/readonly/admin_username', {}, 405);
	const all = await call(settings);
	assert.deepEqual(Object.keys(all).sort(), ['display', 'http_check', 'probe', 'scheduler']);
	assert.equal(Object.values(all).flatMap(group => Object.keys(group.values)).length, 10);
	assert.deepEqual(await call(settings + '?include_readonly=false'), all);
	env.PROBE_PATH = '/' + randomUUID();
	env.HTTP_CHECK_ALLOWED_URLS = '["https://example.com/test","https://example.com/test"]';
	const client = page(undefined, cookie);
	const full = await read(client.settings({ include_readonly: true }));
	assert.deepEqual(full.readonly, {
		admin_username: 'admin', probe_path_configured: true, psk_master_key_configured: true,
		http_check_url_policy: 'allowlist', http_check_allowed_url_count: 1, api_version: 'v1', protocol_version: 1,
		field_registry_revision: 10, permission_templates_revision: 1
	});
	assert.deepEqual(await call(settings + '/readonly'), full.readonly);
	assert.deepEqual(await read(client.setting('readonly', 'admin_username')),
		{ category: 'readonly', key: 'admin_username', value: 'admin', readonly: true });
	env.PROBE_PATH = '/api';
	env.PSK_MASTER_KEY_V1 = 'invalid';
	const info = await call(settings + '/readonly');
	assert.equal(info.probe_path_configured, false);
	assert.equal(info.psk_master_key_configured, false);
});

test('汇报父入口仅管理员单独查询可见，取当前 HTTPS 来源并忽略转发头', async () => {
	const key = 'probe_base_url';
	const endpoint = settings + '/readonly/' + key;
	const cookie = await login('cookie');
	const client = page(undefined, cookie);
	assert.equal((await call(endpoint)).value, null);
	env.PROBE_PATH = '/' + randomUUID();
	await call(endpoint, undefined, 401, {});
	await call(endpoint, undefined, 401, { Authorization: 'Bearer invalid' });
	await call(endpoint, undefined, 403, { ...cookie, origin: 'https://other.test' });
	await call(endpoint + '?url=1', undefined, 400);
	await read(page(undefined, cookie, '/').setting('readonly', key), 401);
	const expected = origin + env.PROBE_PATH + '/';
	const result = await call(endpoint, undefined, 200, { ...bearer, 'X-Forwarded-Host': 'other.test' });
	assert.ok(result.value === expected && result.readonly && result.key === key);
	env.PROBE_PATH += '/';
	assert.ok((await read(client.setting('readonly', key))).value === expected);
	for (const suffix of ['/readonly', '?include_readonly=true']) {
		const response = await call(settings + suffix);
		assert.ok(!JSON.stringify(response).includes(env.PROBE_PATH));
		assert.ok(!Object.hasOwn(response.readonly ?? response, key));
	}
	env.PROBE_PATH = '/api';
	assert.equal((await call(endpoint)).value, null);
});

test('面板单键保存与重置核对版本，单项直读不受同组坏行影响', async () => {
	const edit = { key: 'collection_categories', value: ['platform'], revision: 0 };
	const cookie = await login('cookie');
	await read(page(edit, cookie).updateSettings('probe'), 403);
	await call(settings + '/probe/update', { ...edit, value: ['platform', 'platform'] }, 400);
	await call(settings + '/probe/update', { ...edit, key: 'offline_timeout_s' }, 400);
	await call(settings + '/probe/update', { ...edit, extra: 'bad' }, 400);
	const saved = await read(page(edit, { ...cookie, origin }).updateSettings('probe'));
	assert.deepEqual(saved, { ...edit, revision: 1 });
	assert.equal(await call(settings + '/probe/update', edit, 409), 'SETTING_CONFLICT');
	assert.deepEqual(await call(settings + '/probe/' + edit.key),
		{ ...saved, category: 'probe', default: [], readonly: false });
	assert.deepEqual(await read(page({ key: edit.key, revision: 1 }).resetSettings('probe')),
		{ key: edit.key, value: [], revision: 2 });
	await db.prepare("INSERT INTO board_settings(category,key,value,updated_at) VALUES ('probe','history_fields','42',0)").run();
	await call(settings + '/probe', undefined, 503);
	assert.equal((await call(settings + '/probe/' + edit.key)).revision, 2);
	const tick = { key: 'tick_s', value: 30, revision: 0 };
	await call(settings + '/scheduler/update', tick);
	assert.deepEqual(await read(page().setting('scheduler', 'tick_s')),
		{ ...tick, category: 'scheduler', revision: 1, default: 60, readonly: false });
});

test('六种模板的预览、单机选择和继承共用公开字段规则，黑名单优先且组冲突不部分保存', async () => {
	const client = page();
	const { templates } = await read(client.displayTemplates());
	assert.deepEqual(templates.map(t => t.name), ['none', 'default', 'all', 'minimal', 'standard', 'monitoring']);
	const { fields } = await read(client.displayFields());
	assert.deepEqual(templates[2].fields, fields.map(f => f.id).sort());
	assert.deepEqual(templates[1].fields, fields.filter(f => f.level === 0).map(f => f.id).sort());
	assert.deepEqual(templates[3].fields, ['agent.healthy', 'cpu.used_pct', 'disk.used_pct', 'mem.used_pct', 'swap.used_pct']);
	assert.ok(templates[4].fields.includes('net.rx_bytes_per_s'));
	assert.equal(templates[4].includes_trends, false);
	assert.ok(templates[5].fields.includes('status.trend'));
	let device = await call(root, { ...initial, visibility: 2, whitelist: [], blacklist: [] });
	const guest = async () => {
		const data = await call(detail + '/fields', undefined, 200, {});
		return [...data.current, ...data.history].sort();
	};
	for (const template of templates) {
		assert.deepEqual(await read(client.displayTemplate(template.id)), template);
		const policy = { permissions: template.id, whitelist: [], blacklist: [] };
		const preview = await read(page(policy).previewDisplay());
		assert.deepEqual(preview.effective_fields, template.fields);
		assert.equal(preview.sensitive_fields.length, template.id === 3 ? 4 : 0);
		device = await call(path + '/update', { ...version(device), ...policy });
		assert.deepEqual(await guest(), template.fields);
	}
	await call(path + '/update', { ...version(device), permissions: 0 });
	const policy = { permissions: 4, whitelist: ['system.hostname', 'cpu.used_pct.trend'], blacklist: ['cpu.used_pct.trend'] };
	const preview = await read(page(policy).previewDisplay());
	assert.deepEqual(preview.trend_fields, []);
	assert.deepEqual(preview.sensitive_fields, ['system.hostname']);
	for (const permissions of [0, 7, '4']) await read(page({ ...policy, permissions }).previewDisplay(), 400);
	const versions = { permissions_revision: 0, whitelist_revision: 0, blacklist_revision: 0 };
	const saved = await read(page({ ...policy, ...versions }).updateSettings('display'));
	assert.deepEqual(await guest(), preview.effective_fields);
	await read(page({ ...versions, whitelist_revision: 1, blacklist_revision: 1 }).resetSettings('display'), 409);
	assert.deepEqual(await read(client.settingsCategory('display')), saved);
	await read(page({ permissions_revision: 1, whitelist_revision: 1, blacklist_revision: 1 }).resetSettings('display'));
	assert.deepEqual(await guest(), templates[1].fields);
});

test('HTTP 阈值可一次跨越旧超时，并发提交仅一组生效', async () => {
	const edit = { degrade_ms: 6000, timeout_ms: 8000, degrade_ms_revision: 0, timeout_ms_revision: 0 };
	const url = settings + '/http_check/update';
	for (const timeout_ms of [6000, 25001, '7000']) await call(url, { ...edit, timeout_ms }, 400);
	const results = await Promise.all([edit, { ...edit, degrade_ms: 7000, timeout_ms: 9000 }]
		.map(body => apiRequest(request(url, body), env)));
	assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
	const saved = await read(results.find(r => r.ok));
	assert.equal(saved.values.timeout_ms - saved.values.degrade_ms, 2000);
	assert.deepEqual(await call(settings + '/http_check'), saved);
	const reset = await call(settings + '/http_check/reset', { degrade_ms_revision: 1, timeout_ms_revision: 1 });
	assert.deepEqual(reset, { values: { degrade_ms: 500, timeout_ms: 5000 }, revisions: { degrade_ms: 2, timeout_ms: 2 } });
});

test('专属管理列表只返回风格零，诊断和运行健康仅向管理员开放', async () => {
	await call(root, initial);
	await call(root, undefined, 401, {});
	await call(root + '?style=1', undefined, 400);
	await call(root + '?page=1&page=1', undefined, 400);
	const data = await call(root + '?page=1&page_size=1');
	assert.deepEqual(data.items, [{ device_uuid: id, name: '测试', description: null, status: null }]);
	assert.deepEqual(await read(page().adminDevices({ style: 0, page_size: 1 })), data);
	await read(page(undefined, bearer, '/').adminDevices(), 401);
	await call(path + '/diagnostics', undefined, 401, {});
	const info = await read(page().deviceDiagnostics(id));
	assert.equal(info.first_report_received, false);
	assert.deepEqual(info.warnings, ['DISABLED']);
	await call('/api/v1/admin/system/health', undefined, 401, {});
	const health = await read(page().systemHealth());
	assert.equal(health.components.schema, 'ok');
	assert.equal(health.components.notification, 'disabled');
	assert.equal(health.components.scheduler, 'error');
	assert.ok(!JSON.stringify(health).includes(env.PSK_MASTER_KEY_V1));
});

test('状态按时间覆盖，流量严格检查分向权限、端点、连续段和大整数', async () => {
	await call(root, { ...initial, visibility: 2, enabled: true, expected_report_interval_s: 60,
		whitelist: ['net.tx_total_bytes.trend'] });
	const start = Math.floor(Date.now() / 60_000) * 60 - 600;
	for (const [i, status] of [[0,8],[1,4],[3,0]]) {
		const at = start + i * 60;
		const net = { u: (9999999999999999999n + BigInt(i)).toString(), us: start, d: '10', ds: at };
		await db.prepare('INSERT INTO probe_history(device_uuid,slot,reported_at,status,net) VALUES(?,?,?,?,?)')
			.bind(id, at / 60 % 43200, at, status, JSON.stringify(net)).run();
	}
	const params = { start, end: start + 240 };
	const stats = await read(page().deviceStats(id, params));
	assert.deepEqual(stats.stats, { normal_seconds: 60, degraded_seconds: 60, offline_seconds: 60,
		unknown_seconds: 60, coverage_ratio: .75, availability_ratio: 2/3, normal_ratio: 1/3 });
	const data = await read(page().deviceTraffic(id, params));
	assert.deepEqual(data.traffic.tx, { first_at: start, last_at: start + 180, bytes: '3' });
	assert.equal(data.traffic.rx.bytes, null);
	const pub = await call(detail + '/traffic?range=24h', undefined, 200, {});
	assert.deepEqual(pub.field_status, ['net.rx_total_bytes.trend']);
	assert.equal(pub.traffic.rx, undefined);
	assert.equal(pub.traffic.tx.bytes, '3');
	assert.equal((await call(detail + '/stats', undefined, 200, {})).stats, null);
	await call(detail + '/traffic?range=7d&start=1', undefined, 400);
	await call(detail + '/stats?start=100&end=120', undefined, 400);
	await call(detail + '/stats?range=31d', undefined, 400);
	await call(detail + '/stats?range=30d');
});

test('清理必须显式确认并原子消费，保留配置与全库重置相互隔离', async () => {
	const clear = '/api/v1/admin/system/clear';
	const prepare = clear + '/prepare';
	await call(root, initial);
	await db.prepare('INSERT INTO probe_history(device_uuid,slot,reported_at,status) VALUES(?,1,60,8)').bind(id).run();
	await db.prepare('INSERT INTO event_input(target_uuid,event_type) VALUES(?,101)').bind(id).run();
	await call(prepare, { scope: 'all' }, 401, { origin });
	await call(prepare, { scope: 'all' }, 403, await login('cookie'));
	await call(clear, { scope: 'all' }, 400);
	const { token } = await read(page({ scope: 'history' }).prepareClear());
	await call(clear, { scope: 'all', token, confirm: 'CLEAR ALL' }, 409);
	const body = { scope: 'history', token, confirm: 'CLEAR HISTORY' };
	await call(clear, { ...body, confirm: 'CLEAR ALL' }, 400);
	assert.ok(await db.prepare('SELECT 1 FROM probe_history').first());
	assert.ok((await read(page(body).clearDatabase())).cleared);
	assert.equal(await db.prepare('SELECT 1 FROM probe_history').first(), null);
	assert.equal(await db.prepare('SELECT 1 FROM internal_events').first(), null);
	await call(path);
	await db.prepare('INSERT INTO event_input(target_uuid,event_type) VALUES(?,101)').bind(id).run();
	await call(clear, body, 409);
	assert.ok(await db.prepare('SELECT 1 FROM internal_events').first());
	const next = await call(prepare, { scope: 'all' });
	await call(clear, { scope: 'all', token: next.token, confirm: 'CLEAR ALL' });
	assert.equal(await db.prepare('SELECT 1 FROM probe_devices').first(), null);
	assert.equal(await db.prepare('SELECT 1 FROM board_settings').first(), null);
	await call(root, undefined, 401);
});

test('确认码过期和 D1 中途失败不清除历史或事件，旧确认不能覆盖新申请', async () => {
	await call(root, initial);
	const url = '/api/v1/admin/system/clear';
	const prepare = async () => ({ scope: 'history', confirm: 'CLEAR HISTORY',
		token: (await call(url + '/prepare', { scope: 'history' })).token });
	const expired = await prepare();
	await db.prepare("UPDATE board_settings SET updated_at=unixepoch()-60 WHERE category='maintenance'").run();
	await call(url, expired, 409);
	const old = await prepare();
	const current = await prepare();
	await call(url, old, 409);
	await db.prepare('INSERT INTO probe_history(device_uuid,slot,reported_at,status) VALUES(?,1,60,8)').bind(id).run();
	await db.prepare('INSERT INTO event_input(target_uuid,event_type) VALUES(?,101)').bind(id).run();
	await db.prepare("CREATE TRIGGER block_clear BEFORE DELETE ON probe_history BEGIN SELECT RAISE(ABORT,'blocked'); END").run();
	try {
		await call(url, current, 503);
		assert.ok(await db.prepare('SELECT 1 FROM internal_events').first());
		assert.ok(await db.prepare('SELECT 1 FROM probe_history').first());
	} finally {
		await db.prepare('DROP TRIGGER block_clear').run();
	}
	await call(url, current);
});
