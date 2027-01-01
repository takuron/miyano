import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import { getPlatformProxy } from 'wrangler';
import { migrate } from './migrate.mjs';
import { apiRequest, apiClient } from '../src/lib/server/api/router.ts';
import { recordCheck, retention } from '../src/lib/server/storage/http-checks.ts';
import { InspectionScheduler } from '../src/lib/server/inspection/scheduler.ts';
import { saveSetting } from '../src/lib/server/storage/settings.ts';

const root = '/api/v1/admin/http-checks';
const view = '/api/v1/http-checks';
const urls = ['a', 'b', 'c', 'd'].map(h => 'https://' + h + '.example.test/health');
const initial = { name: ' 服务 ', url: urls[0], enabled: true, interval_s: 60, style: 101 };
const guest = path => call(path, undefined, 200, {});
const insert = (row, time, status, code = 200) =>
	recordCheck(db, row.id, row.revision, { started: time * 1000, status, code, until: 0 });

const origin = 'https://board.test';
const auth = '/api/v1/auth/';
let proxy, db, env, bearer;

before(async () => {
	proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: false, remoteBindings: false });
	db = proxy.env.DB;
	await migrate(db);
});
after(async () => proxy?.dispose());
beforeEach(async () => {
	await db.batch([db.prepare('DELETE FROM http_checks'), db.prepare('DELETE FROM board_settings')]);
	const salt = randomBytes(16);
	const b64 = bytes => bytes.toString('base64').replace(/=+$/, '');
	env = {
		DB: db, ADMIN_USERNAME: 'admin', ADMIN_JWT_SECRET: randomBytes(32).toString('base64'),
		ADMIN_PASSWORD_PHC: '$pbkdf2-sha256$i=10000,l=32$' + b64(salt) + '$' +
			b64(pbkdf2Sync('test', salt, 10000, 32, 'sha256')),
		HTTP_CHECK_ALLOWED_URLS: JSON.stringify(urls)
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
test('HTTP 和 SSR 校验可见性、凭证、字段和配置版本，公开预览不借用管理员身份', async () => {
	await call(root, initial, 401, { origin });
	await call(root, initial, 403, { ...bearer, origin: 'https://other.test' });
	for (const patch of [{ user_agent: 'other' }, { interval_s: 59 }, { interval_s: '60' },
		{ enabled: 1 }, { style: 1 }, { visibility: 3 }, { url: urls[0] + '?x' }, { url: 'https://other.test' }]) {
		await call(root, { ...initial, ...patch }, 400);
	}
	await call(root, '{"name":"x","name":"y"}', 400);
	const hidden = await read(page(initial, bearer).createHttpCheck());
	const direct = await call(root, { ...initial, visibility: 1 });
	const listed = await call(root, { ...initial, visibility: 2, enabled: false });
	assert.equal(hidden.revision, 1);
	assert.equal(hidden.name, '服务');
	const list = await guest(view);
	assert.deepEqual(list, { scope: 'public', page: 1, page_size: 20, total: 1,
		items: [{ id: listed.id, name: '服务', description: null, points: [] }] });
	assert.deepEqual(await read(page(undefined, bearer, '/').httpChecks()), list);
	assert.equal((await read(page(undefined, bearer).httpChecks())).total, 3);
	assert.equal((await read(page(undefined, bearer).httpCheckConfig(direct.id))).url, urls[0]);
	await call(view + '?scope=admin', undefined, 400);
	await call(view, undefined, 401, { Authorization: 'Bearer invalid' });
	for (const suffix of ['', '/stats', '/status-dots?range=24h&points=3']) {
		await call(view + '/' + hidden.id + suffix, undefined, 404, {});
		assert.equal((await guest(view + '/' + direct.id + suffix)).scope, 'public');
		assert.equal((await call(view + '/' + hidden.id + suffix)).scope, 'admin');
	}
	await call(root + '/' + direct.id + '/logs', undefined, 401, {});
	await call(root + '/' + listed.id + '/update', { revision: 1, visibility: 0 });
	assert.equal((await guest(view)).total, 0);
	await call(root + '/' + listed.id + '/delete', { revision: 1 }, 409);
	await call(root + '/' + listed.id + '/delete', { revision: 2 });
	await call(root + '/' + listed.id, undefined, 404);
});

test('按实际秒和最严重状态分格，空窗、边界、可达率、版本竞争及口径变更', async () => {
	const row = await call(root, { ...initial, visibility: 2 });
	const path = view + '/' + row.id;
	const end = Math.floor(Date.now() / 1000) - 5, start = end - 1201;
	const empty = await guest(path + '/stats');
	assert.equal(empty.health_ratio, null);
	assert.equal(empty.http_reachability_ratio, null);
	for (const [offset, status, code] of [[3, 0, null], [100, 4, 503], [300, 0, 200], [372, 8, 200], [1201, 4, null]]) {
		assert.equal(await insert(row, start + offset, status, code), true);
	}
	assert.equal(await insert(row, end, 8), false);
	const dots = await guest(path + '/status-dots?start=' + start + '&end=' + end + '&points=4');
	assert.deepEqual(dots.series['status.trend'], [0, 8, null, 4]);
	assert.deepEqual(dots.observed_at, [start + 300, start + 372, null, end]);
	assert.deepEqual(dots.times, [150, 450, 750, 1050].map(x => start + x));
	assert.deepEqual(await read(page(undefined, bearer, '/').httpCheckDots(row.id, { start, end, points: 4 })), dots);
	const stats = await guest(path + '/stats');
	assert.equal(stats.samples, 5);
	assert.equal(stats.health_ratio, 0.2);
	assert.equal(stats.http_reachability_ratio, 0.6);
	for (const query of ['points=1', 'range=1d', 'range=1d&points=1441', 'range=7d&points=0',
		'range=24h&start=0&points=1', 'range=7d&points=1&points=2', 'start=9&end=1&points=2']) {
		await call(path + '/status-dots?' + query, undefined, 400);
	}
	await read(page(undefined, bearer).httpCheckDots(row.id, { start: end, end, points: 1 }), 400);
	const update = root + '/' + row.id + '/update';
	await call(update, { revision: 1, interval_s: 90 });
	assert.equal(await insert(row, end - 500, 8), false);
	assert.equal((await guest(path)).item.points.length, 5);
	await call(update, { revision: 2, style: 102 });
	assert.deepEqual((await guest(path)).item.points, []);
});

test('环形回绕、列表 30 点、跨目标游标、停用后过期只隐藏不清理', async () => {
	const row = await call(root, initial);
	const other = await call(root, initial);
	const now = Math.floor(Date.now() / 1000);
	const id = await db.prepare('SELECT id FROM http_checks WHERE public_id=?').bind(row.id).first('id');
	const end = now - 60;
	await db.prepare(`WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<100)
		INSERT INTO http_check_logs SELECT ?,CAST((?-60*x)/60 AS INTEGER)%43201,?-60*x,8,200 FROM n`)
		.bind(id, end, end).run();
	const path = root + '/' + row.id + '/logs';
	const logs = await call(path);
	assert.equal(logs.items.length, 100);
	const query = '?cursor=' + encodeURIComponent(logs.next_cursor);
	assert.deepEqual((await call(path + query)).items, [{ observed_at: end - 6000, status: 8, http_code: 200 }]);
	await call(root + '/' + other.id + '/logs' + query, undefined, 400);
	assert.equal((await call(view + '/' + row.id)).item.points.length, 30);
	const dots = await call(view + '/' + row.id + '/status-dots?range=30d&points=43200&end=' + end);
	assert.equal(dots.observed_at.filter(Boolean).length, 101);
	await call(root + '/' + row.id + '/update', { revision: 1, enabled: false });
	const old = now - retention - 7200;
	await db.prepare('INSERT INTO http_check_logs VALUES (?,?,?,?,?)')
		.bind(id, Math.floor(old / 60) % 43201, old, 4, 503).run();
	assert.equal((await call(view + '/' + row.id + '/stats?range=30d')).samples, 101);
	assert.equal((await call(path + query)).items.length, 1);
	assert.equal(await db.prepare('SELECT count(*) n FROM http_check_logs').first('n'), 102);
});

function memory() {
	const data = new Map();
	return {
		data, async get(k) { return structuredClone(data.get(k)); },
		async put(k, v) { data.set(k, structuredClone(v)); },
		async delete(k) { data.delete(k); },
		async transaction(fn) { return fn(this); },
		async setAlarm(t) { this.alarm = t; }, async deleteAlarm() { this.alarm = null; },
		async getAlarm() { return this.alarm; }
	};
}

test('同轮合并设备与服务提醒，最多三个不同主机，重启保持冷却与实际时间', async t => {
	const tick = 60000, start = Math.ceil(Date.now() / tick) * tick;
	t.mock.timers.enable({ apis: ['Date'], now: start });
	const storage = memory();
	let scheduler = new InspectionScheduler({ storage }, env);
	const refresh = headers => scheduler.fetch(new Request('https://scheduler/refresh',
		{ method: 'POST', headers, body: String(Date.now()) }));
	for (const url of [...urls, urls[0]]) await call(root, { ...initial, url });
	const calls = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		calls.push({ url, options });
		return url === urls[0] ? new Response(null, { status: 429, headers: { 'Retry-After': '180' } }) :
			Response.json({ status: 0 });
	});
	await refresh({});
	await scheduler.alarm();
	const device = randomUUID(), service = (await db.prepare('SELECT public_id FROM http_checks LIMIT 1').first('public_id'));
	await refresh({ 'X-Inspection-Device': device });
	await refresh({ 'X-Inspection-Http-Check': service });
	assert.equal((await refresh({ 'X-Inspection-Device': device, 'X-Inspection-Http-Check': service })).status, 400);
	const dirty = (await storage.get('schedule')).dirty;
	assert.deepEqual(dirty['device.inspection'].ids, [device]);
	assert.deepEqual(dirty['http.schedule'].ids, [service]);
	await scheduler.alarm();
	t.mock.timers.setTime(start + tick + 3200);
	await scheduler.alarm();
	await scheduler.alarm();
	assert.equal(calls.length, 3);
	assert.equal(new Set(calls.map(c => c.url)).size, 3);
	assert.equal(calls[0].options.headers['User-Agent'], 'MiyaNoKagami-HTTP-Probe/1.0');
	assert.ok((await storage.get('schedule')).used <= 100);
	assert.equal(await db.prepare('SELECT count(*) n FROM http_check_logs WHERE observed_at=?')
		.bind(start / 1000 + 63).first('n'), 3);
	scheduler = new InspectionScheduler({ storage }, env);
	t.mock.timers.setTime(start + 2 * tick + 3300);
	await scheduler.alarm();
	assert.equal(calls.filter(c => c.url === urls[0]).length, 1);
	assert.ok(calls.some(c => c.url === urls[3]));
	assert.ok(!JSON.stringify([...storage.data]).includes('"origin"'));
});
test('跨圈两端均可读，迟到的旧圈不能覆盖新点，左边界过期立即消失', async t => {
	const row = await call(root, initial);
	const end = (Math.ceil(Date.now() / 60000) + 1) * 60 + 1;
	t.mock.timers.enable({ apis: ['Date'], now: end * 1000 });
	const oldest = end - retention + 58;
	const key = await db.prepare('SELECT id FROM http_checks WHERE public_id=?').bind(row.id).first('id');
	const stale = end - 43201 * 60;
	await db.prepare('INSERT INTO http_check_logs VALUES (?,?,?,?,?)')
		.bind(key, Math.floor(stale / 60) % 43201, stale, 0, null).run();
	assert.ok(await insert(row, oldest, 4));
	assert.ok(await insert(row, end, 8));
	assert.equal(await insert(row, stale, 0), false);
	const path = view + '/' + row.id;
	assert.deepEqual((await call(path)).item.points.map(p => p.observed_at), [oldest, end]);
	t.mock.timers.tick(58000);
	assert.deepEqual((await call(path)).item.points, [{ observed_at: end, status: 8 }]);
});

test('D1 结果未知时重启仅重放写入，原时间不变，撤销地址许可后停止出站', async t => {
	const tick = 60000, start = Math.ceil(Date.now() / tick) * tick;
	t.mock.timers.enable({ apis: ['Date'], now: start });
	await call(root, { ...initial, interval_s: 300 });
	const storage = memory();
	const broken = {
		prepare(sql) {
			if (sql.includes('INSERT INTO http_check_logs')) throw new Error('模拟 D1 失败');
			return db.prepare(sql);
		}
	};
	const scheduler = new InspectionScheduler({ storage }, { ...env, DB: broken });
	const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 0 }));
	await scheduler.fetch(new Request('https://scheduler/check', { method: 'POST', body: String(Date.now()) }));
	await scheduler.alarm();
	t.mock.timers.setTime(start + tick + 3100);
	await scheduler.alarm();
	assert.equal(fetch.mock.callCount(), 1);
	assert.equal((await storage.get('http:results')).length, 1);
	t.mock.timers.setTime(start + tick * 2 + 3100);
	await new InspectionScheduler({ storage }, env).alarm();
	assert.equal(await storage.get('http:results'), undefined);
	assert.equal(await db.prepare('SELECT observed_at FROM http_check_logs').first('observed_at'), start / 1000 + 63);
	t.mock.timers.setTime(start + tick * 6 + 3100);
	await new InspectionScheduler({ storage }, { ...env, HTTP_CHECK_ALLOWED_URLS: '[]' }).alarm();
	assert.equal(fetch.mock.callCount(), 1);
});
test('长周期同主机冷却到期先于下一期，可以单独唤醒消费，停用使在途结果失效', async t => {
	const tick = 60000, start = Math.ceil(Date.now() / tick) * tick;
	t.mock.timers.enable({ apis: ['Date'], now: start });
	const storage = memory();
	const scheduler = new InspectionScheduler({ storage }, env);
	for (let i = 0; i < 2; i++) await call(root, { ...initial, interval_s: 300 });
	let calls = 0;
	t.mock.method(globalThis, 'fetch', async () => {
		if (++calls === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
		await db.prepare('UPDATE http_checks SET enabled=0,revision=revision+1').run();
		return Response.json({ status: 0 });
	});
	await scheduler.fetch(new Request('https://scheduler/check', { method: 'POST', body: String(Date.now()) }));
	await scheduler.alarm();
	// 第三轮才唤醒，两项均到期。下一理想轮为第六轮，冷却在第五轮结束。
	t.mock.timers.setTime(start + 3 * tick);
	await scheduler.alarm();
	assert.equal(calls, 1);
	assert.equal(storage.alarm, start + 5 * tick);
	t.mock.timers.setTime(start + 5 * tick);
	await new InspectionScheduler({ storage }, env).alarm();
	assert.equal(calls, 2);
	assert.equal(await db.prepare('SELECT count(*) n FROM http_check_logs').first('n'), 1);
	assert.equal(await db.prepare('SELECT http_code FROM http_check_logs').first('http_code'), 429);
	assert.equal(storage.alarm, start + 6 * tick);
});
test('下一批按最新全局阈值判定，旧日志不重算，旧版清理任务和队列不再唤醒', async t => {
	const tick = 60000, start = Math.ceil(Date.now() / tick) * tick;
	t.mock.timers.enable({ apis: ['Date'], now: start });
	await call(root, initial);
	const storage = memory();
	const scheduler = new InspectionScheduler({ storage }, env);
	await scheduler.fetch(new Request('https://scheduler/check', { method: 'POST', body: String(start) }));
	await scheduler.alarm();
	const old = await storage.get('schedule');
	old.version = 4;
	old.tasks.push({ ...old.tasks[0], id: 'http.retention' });
	old.queues['http.cleanup'] = { ...old.queues['http.check'], pending: 1, ready: 1, oldestReadyAt: start };
	await storage.put('schedule', old);
	await scheduler.alarm();
	const plan = await storage.get('schedule');
	assert.deepEqual(plan.tasks.map(t => t.id), ['device.inspection', 'http.schedule']);
	assert.deepEqual(Object.keys(plan.queues).sort(), ['device.backfill', 'http.check']);
	t.mock.method(globalThis, 'fetch', async () => {
		t.mock.timers.tick(200);
		return Response.json({ status: 0 });
	});
	for (let i = 1; i <= 3; i++) {
		if (i === 2) assert.equal(await saveSetting(env, 'http_check', 'degrade_ms', 150, 0), true);
		if (i === 3) assert.equal(await saveSetting(env, 'http_check', 'timeout_ms', 200, 0), true);
		t.mock.timers.setTime(start + i * tick);
		await scheduler.alarm();
	}
	const logs = await db.prepare('SELECT observed_at,status FROM http_check_logs ORDER BY observed_at').all();
	assert.deepEqual(logs.results, [8, 4, 0].map((status, i) => ({ status, observed_at: start / 1000 + 60 * (i + 1) })));
});
