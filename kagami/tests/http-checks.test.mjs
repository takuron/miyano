import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import { getPlatformProxy } from 'wrangler';
import { migrate } from './migrate.mjs';
import { apiRequest, apiClient } from '../src/lib/server/api/router.ts';
import { recordCheck, retention, scheduleTargets } from '../src/lib/server/storage/http-checks.ts';
import { httpModules } from '../src/lib/server/inspection/http-checks.ts';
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

// 固定 UUID 的候选相位。后缀 5、1、2 分别命中五轮分组的相位 1、2、3。
async function phaseTarget(n) {
	const row = await call(root, { ...initial, interval_s: 300 });
	const id = '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
	await db.prepare('UPDATE http_checks SET public_id=? WHERE public_id=?').bind(id, row.id).run();
	return { ...row, id };
}

test('公网模式无需逐条许可，登记和调度均过滤非法地址，收紧后取消出站', async t => {
	const tick = 60000, start = Math.ceil(Date.now() / (5 * tick)) * 5 * tick;
	t.mock.timers.enable({ apis: ['Date'], now: start });
	const policy = '/api/v1/admin/settings/readonly/http_check_url_policy';
	for (const raw of [undefined, '[]', 'oops', '["invalid"]']) {
		env.HTTP_CHECK_ALLOWED_URLS = raw;
		assert.equal((await call(policy)).value, 'disabled');
		await call(root, initial, 400);
	}
	env.HTTP_CHECK_ALLOWED_URLS = 'public';
	assert.equal((await call(policy)).value, 'public');
	await call(root, initial, 401, { origin });
	for (const url of ['http://a.test/', 'https://127.0.0.1/', 'https://metadata.google.internal/', urls[0] + '?x']) {
		await call(root, { ...initial, url }, 400);
	}
	await phaseTarget(5);
	const bad = await call(root, { ...initial, url: urls[1] });
	await db.prepare("UPDATE http_checks SET url='https://127.0.0.1/' WHERE public_id=?").bind(bad.id).run();
	const storage = memory();
	const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 0 }));
	const scheduler = new InspectionScheduler({ storage }, env);
	await scheduler.fetch(new Request('https://scheduler/check', { method: 'POST', body: String(start) }));
	await scheduler.alarm();
	t.mock.timers.setTime(start + tick + 3100);
	await scheduler.alarm();
	assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), [urls[0]]);
	t.mock.timers.setTime(start + 6 * tick + 3100);
	await new InspectionScheduler({ storage }, { ...env, HTTP_CHECK_ALLOWED_URLS: JSON.stringify([urls[1]]) }).alarm();
	assert.equal(fetch.mock.callCount(), 1);
});

test('D1 结果未知时重启仅重放写入，原时间不变，撤销地址许可后停止出站', async t => {
	const tick = 60000, start = Math.ceil(Date.now() / (5 * tick)) * 5 * tick;
	t.mock.timers.enable({ apis: ['Date'], now: start });
	await phaseTarget(5);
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
	const tick = 60000, start = Math.ceil(Date.now() / (5 * tick)) * 5 * tick;
	t.mock.timers.enable({ apis: ['Date'], now: start });
	const storage = memory();
	const scheduler = new InspectionScheduler({ storage }, env);
	await phaseTarget(1);
	await phaseTarget(2);
	let calls = 0;
	t.mock.method(globalThis, 'fetch', async () => {
		if (++calls === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
		await db.prepare('UPDATE http_checks SET enabled=0,revision=revision+1').run();
		return Response.json({ status: 0 });
	});
	await scheduler.fetch(new Request('https://scheduler/check', { method: 'POST', body: String(Date.now()) }));
	await scheduler.alarm();
	// 第一轮建表，相位 2 和 3 的任务在第三轮合并发现。冷却早于下一次相位 2。
	t.mock.timers.setTime(start + tick);
	await scheduler.alarm();
	assert.equal(calls, 0);
	t.mock.timers.setTime(start + 3 * tick);
	await scheduler.alarm();
	assert.equal(calls, 1);
	assert.equal(storage.alarm, start + 5 * tick);
	t.mock.timers.setTime(start + 5 * tick);
	await new InspectionScheduler({ storage }, env).alarm();
	assert.equal(calls, 2);
	assert.equal(await db.prepare('SELECT count(*) n FROM http_check_logs').first('n'), 1);
	assert.equal(await db.prepare('SELECT http_code FROM http_check_logs').first('http_code'), 429);
	assert.equal(storage.alarm, start + 7 * tick);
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
	assert.deepEqual(Object.keys(plan.queues).sort(), ['device.backfill', 'http.check', 'notification.send']);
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

test('排期按最近 2T 读取跨圈标记，包含边界，排除旧圈、未来和超窗样本', async () => {
	const now = 700 * 43201 * 60 + 17;
	const targets = [];
	for (const [age, status] of [[0, 8], [60, 4], [120, 0], [121, 8], [43201 * 60, 8], [-1, 8]]) {
		const target = await call(root, { ...initial, interval_s: 86400 });
		targets.push(target.id);
		const at = now - age;
		await db.prepare('INSERT INTO http_check_logs SELECT id,?,?,?,NULL FROM http_checks WHERE public_id=?')
			.bind(Math.floor(at / 60) % 43201, at, status, target.id).run();
	}
	const recent = async (tick, ids) => (await scheduleTargets(db, now * 1000, tick, ids)).map(t => t.recent);
	assert.deepEqual(await recent(60000), [1, 1, 1, 0, 0, 0]);
	assert.deepEqual(await recent(30000), [1, 1, 0, 0, 0, 0]);
	assert.deepEqual(await recent(90000, [targets[3], targets[4]]), [1, 0]);
	assert.deepEqual(await recent(60000, []), []);
});

test('四小时复核主动重排并避让最近执行，热轮不读表，冷启动不补旧任务', async () => {
	const tick = 60000, base = Math.floor(Date.now() / 300000) * 5;
	const row = await phaseTarget(5);
	const storage = memory();
	const setup = () => httpModules(env.HTTP_CHECK_ALLOWED_URLS).periodic[0];
	let module = setup();
	async function run(round, checked, dirty = [], source = db) {
		const result = await module.run(source, { storage, round, checked, dirty, tick, now: round * tick, pending: 0 });
		(await result.save(storage))?.();
		return result;
	}
	assert.equal((await run(base, 0)).nextRequiredAt, (base + 1) * tick);
	const noRead = { prepare() { throw Error('不应读表'); } };
	assert.equal((await run(base, 0, [], noRead)).queue.pending, 0);
	// 模拟刚执行过，碰到原相位的完整重排应避让本轮。
	const at = (base + 240) * 60;
	await db.prepare('INSERT INTO http_check_logs SELECT id,?,?,4,503 FROM http_checks WHERE public_id=?')
		.bind(Math.floor(at / 60) % 43201, at, row.id).run();
	const rebalance = await run(base + 241, 1);
	assert.equal(rebalance.queue.pending, 0);
	assert.ok(rebalance.nextRequiredAt > (base + 241) * tick);
	// 丢失 SQLite 时钟页时才重算基础相位，单纯换实例应保留刚分配的避让结果。
	module = setup();
	assert.equal((await run(base + 241, 1, [], noRead)).nextRequiredAt, rebalance.nextRequiredAt);
	await storage.delete('http:clock:page:0');
	module = setup();
	assert.equal((await run(base + 300, 1)).queue.pending, 0);
	assert.equal((await run(base + 301, 1)).queue.pending, 1);
	assert.equal((await run(base + 310, 1, [], noRead)).queue.pending, 1);
	module = setup();
	assert.equal((await run(base + 315, 1)).queue.oldestReadyAt, (base + 301) * tick);
});

test('旧版 last 只迁移未到期的 60 秒保护，重启后按毫秒放行', async () => {
	const tick = 60000, round = Math.floor(Date.now() / tick);
	const row = await call(root, initial);
	const storage = memory();
	await storage.put('http:meta', { pages: 1, token: 'old' });
	await storage.put('http:page:0', JSON.stringify([['last', row.id, round * tick - 59999],
		['last', randomUUID(), round * tick - 60000]]));
	for (const offset of [0, 1]) {
		const mod = httpModules(env.HTTP_CHECK_ALLOWED_URLS).periodic[0];
		const result = await mod.run(db, { storage, now: round * tick + offset, round, tick, checked: 0, dirty: [] });
		(await result.save(storage))?.();
		assert.equal(result.queue.ready, offset);
		const entries = JSON.parse(await storage.get('http:page:0'));
		assert.deepEqual(entries.filter(e => e[0] !== 'pending'), offset ? [] : [['guard', row.id, round * tick + 1]]);
	}
});

// 临时 D1 保持真实读写，单独模拟跨请求的 Cache API，并统计实际准备的日志查询。
function cachedBackend(t) {
	const saved = Object.getOwnPropertyDescriptor(globalThis, 'caches');
	const entries = new Map();
	const metrics = { entries, logs: 0, matches: 0, broken: false };
	t.after(() => {
		if (saved) Object.defineProperty(globalThis, 'caches', saved);
		else delete globalThis.caches;
	});
	globalThis.caches = { async open() {
		if (metrics.broken) throw Error('cache unavailable');
		return {
			async match(key) {
				metrics.matches++;
				return entries.get(key)?.clone();
			},
			async put(key, response) { entries.set(key, response); }
		};
	} };
	env.DB = {
		batch(statements) { return db.batch(statements); },
		prepare(sql) {
			if (sql.includes('FROM http_check_logs')) metrics.logs++;
			return db.prepare(sql);
		}
	};
	return metrics;
}

test('展示点跨列表、详情与 SSR 复用，混合命中仅补缺，权限与配置始终直读', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const a = await call(root, { ...initial, visibility: 2 });
	const b = await call(root, { ...initial, visibility: 2 });
	const at = Math.floor(Date.now() / 1000) - 3;
	for (const row of [a, b]) await insert(row, at, 4, 503);
	const cache = cachedBackend(t);
	const path = view + '/' + a.id;
	assert.deepEqual((await guest(path)).item.points, [{ observed_at: at, status: 4 }]);
	assert.equal(cache.logs, 1);
	assert.equal((await guest(view)).items.length, 2);
	assert.equal(cache.logs, 2);
	await read(page(undefined, bearer, '/').httpChecks());
	await call(path);
	assert.equal(cache.logs, 2);
	assert.equal(cache.entries.size, 2);
	for (const response of cache.entries.values()) {
		assert.equal(response.headers.get('Cache-Control'), 'max-age=60');
		assert.doesNotMatch(await response.clone().text(), /http_code|https:|visibility|description|interval_s/);
	}
	const update = root + '/' + a.id + '/update';
	await call(update, { revision: 1, visibility: 0 });
	assert.equal((await guest(view)).total, 1);
	await call(path, undefined, 404, {});
	assert.equal(cache.logs, 2);
	assert.equal((await call(path)).item.points.length, 1);
	await call(update, { revision: 2, style: 102 });
	assert.deepEqual((await call(path)).item.points, []);
	const before = cache.logs;
	await guest(view);
	assert.equal(cache.logs, before);
	t.mock.timers.tick(60000);
	await guest(view);
	assert.equal(cache.logs, before + 1);
});

test('滚动散点精确跨格，统计移出左边界立即失效，日志与管理配置绕过缓存', async t => {
	const now = Math.ceil(Date.now() / 1000);
	t.mock.timers.enable({ apis: ['Date'], now: now * 1000 });
	const row = await call(root, { ...initial, visibility: 2 });
	const path = view + '/' + row.id;
	await insert(row, now - 86400 + 3, 8);
	await insert(row, now - 43200 + 2, 0, null);
	const cache = cachedBackend(t);
	const dots = path + '/status-dots?range=24h&points=2';
	const stats = path + '/stats';
	assert.deepEqual((await guest(dots)).series['status.trend'], [8, 0]);
	assert.equal((await guest(stats)).samples, 2);
	t.mock.timers.tick(1000);
	assert.equal((await guest(dots)).end, now + 1);
	assert.equal((await guest(stats)).start, now + 1 - 86400);
	assert.equal(cache.logs, 2);
	t.mock.timers.tick(1000);
	assert.deepEqual((await guest(dots)).series['status.trend'], [0, null]);
	assert.equal(cache.logs, 3);
	t.mock.timers.tick(1000);
	assert.equal((await guest(stats)).samples, 1);
	assert.equal(cache.logs, 4);
	const fixed = dots + '&end=' + now;
	assert.deepEqual((await guest(fixed)).series['status.trend'], [8, 0]);
	await guest(fixed);
	assert.equal(cache.logs, 5);
	await guest(fixed.replace('points=2', 'points=3'));
	assert.equal(cache.logs, 6);
	const matches = cache.matches;
	await call(root + '/' + row.id);
	await call(root + '/' + row.id + '/logs');
	assert.equal(cache.matches, matches);
	await call(root + '/' + row.id + '/update', { revision: 1, visibility: 0 });
	await call(dots, undefined, 404, {});
	await call(stats, undefined, 404, {});
	assert.equal(cache.matches, matches);
});

test('统计和点图按时长缓存，缓存损坏、失效和不可用时回源，过期记录不可见', async t => {
	const now = Math.ceil(Date.now() / 1000);
	t.mock.timers.enable({ apis: ['Date'], now: now * 1000 });
	const row = await call(root, { ...initial, visibility: 2 });
	const path = view + '/' + row.id;
	await insert(row, now - retention + 1, 8);
	const cache = cachedBackend(t);
	const stats = path + '/stats?range=7d';
	const dots = path + '/status-dots?range=7d&points=10';
	await guest(stats);
	await guest(dots);
	assert.equal(cache.entries.size, 2);
	for (const entry of cache.entries.values()) assert.equal(entry.headers.get('Cache-Control'), 'max-age=300');
	assert.equal((await guest(path)).item.points.length, 1);
	t.mock.timers.tick(1000);
	assert.equal((await guest(path)).item.points.length, 0);
	assert.equal(cache.logs, 3);
	for (const key of cache.entries.keys()) cache.entries.set(key, new Response('bad-json'));
	await guest(stats);
	await guest(dots);
	assert.equal(cache.logs, 5);
	await guest(stats);
	await guest(dots);
	assert.equal(cache.logs, 5);
	t.mock.timers.tick(300000);
	await guest(stats);
	await guest(dots);
	assert.equal(cache.logs, 7);
	cache.broken = true;
	assert.equal((await guest(stats)).samples, 0);
	assert.deepEqual((await guest(dots)).observed_at, Array(10).fill(null));
	assert.equal(cache.logs, 9);
});

test('热追加只读变更目标，删除释放相位，换 T 重算，复核失败不提交半份时钟', async () => {
	const first = await phaseTarget(5);
	const storage = memory();
	const module = httpModules(env.HTTP_CHECK_ALLOWED_URLS).periodic[0];
	const base = Math.floor(Date.now() / 300000) * 5;
	async function run(dirty = [], tick = 60000, source = db) {
		const now = base * 60000;
		const result = await module.run(source, { storage, round: Math.floor(now / tick), checked: 0, dirty, tick, now });
		(await result.save(storage))?.();
		return result;
	}
	assert.equal((await run()).nextRequiredAt, (base + 1) * 60000);
	const other = await phaseTarget(1);
	const filtered = { prepare(sql) {
		assert.match(sql, /public_id IN/);
		return db.prepare(sql);
	} };
	assert.equal((await run([other.id], 60000, filtered)).nextRequiredAt, (base + 1) * 60000);
	await db.prepare('DELETE FROM http_checks WHERE public_id=?').bind(first.id).run();
	assert.equal((await run([first.id], 60000, filtered)).nextRequiredAt, (base + 2) * 60000);
	const before = await storage.get('http:meta');
	await assert.rejects(run(null, 60000, { prepare() { throw Error('复核失败'); } }), /复核失败/);
	assert.deepEqual(await storage.get('http:meta'), before);
	assert.equal((await run()).nextRequiredAt, (base + 2) * 60000);
	const changed = await run([], 300000);
	assert.equal(changed.queue.pending, 1);
	assert.equal(changed.nextRequiredAt, base * 60000 + 300000);
});

test('固定截止散点在留存边界过期，同一请求展示查询回填可延迟到响应之后', async t => {
	const now = Math.ceil(Date.now() / 1000);
	t.mock.timers.enable({ apis: ['Date'], now: now * 1000 });
	const row = await call(root, { ...initial, visibility: 2 });
	await insert(row, now - retention + 1, 4);
	const cache = cachedBackend(t);
	const path = view + '/' + row.id + '/status-dots?range=30d&points=10&end=' + now;
	const writes = [];
	const first = await read(apiRequest(request(path, undefined, {}), env, task => writes.push(task)));
	assert.equal(first.observed_at[0], now - retention + 1);
	assert.equal(writes.length, 1);
	await Promise.all(writes);
	assert.deepEqual(await guest(path), first);
	assert.equal(cache.logs, 1);
	t.mock.timers.tick(1000);
	assert.equal((await guest(path)).observed_at[0], null);
	assert.equal(cache.logs, 2);
});

test('HTTP 多页相位在每轮实例丢失后只读 SQLite，缺页、版本异常和许可变化才全量重建', async () => {
	const storage = memory(), tick = 60000;
	const base = Math.floor(Date.now() / tick);
	const allowed = env.HTTP_CHECK_ALLOWED_URLS;
	await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<300)
		INSERT INTO http_checks(public_id,name,url,enabled,activated_ms,interval_s,style)
		SELECT printf('00000000-0000-4000-8000-%012d',i),'test',?,1,0,3600,0 FROM n`).bind(urls[0]).run();
	let queries = 0, reads = 0, writes = 0;
	const tracked = { prepare(sql) { queries++; return db.prepare(sql); } };
	const io = { ...storage,
		async get(key) {
			if (key.startsWith('http:clock:page:')) reads++;
			return storage.get(key);
		},
		async put(key, value) {
			if (key.startsWith('http:clock:page:')) writes++;
			return storage.put(key, value);
		}
	};
	const run = async (i, checked = 0, raw = allowed, dirty = []) => {
		const module = httpModules(raw).periodic[0];
		const round = base + i;
		const result = await module.run(tracked, { storage: io, now: round * tick, tick, round, checked, dirty });
		(await result.save(io))?.();
	};
	await run(0);
	assert.equal(queries, 2);
	assert.equal(writes, 3);
	for (let i = 1; i <= 10; i++) await run(i);
	assert.deepEqual([queries, reads, writes], [2, 30, 3]);
	const id = '00000000-0000-4000-8000-000000000001';
	await db.prepare('UPDATE http_checks SET revision=2 WHERE public_id=?').bind(id).run();
	await run(11, 0, allowed, [id]);
	assert.deepEqual([queries, writes], [3, 4]);
	await storage.delete('http:clock:page:1');
	await run(12);
	assert.deepEqual([queries, writes], [5, 7]);
	const page = await storage.get('http:clock:page:2');
	page.rows[0].phase = -1;
	await storage.put('http:clock:page:2', page);
	await run(13);
	assert.equal(queries, 7);
	await run(14, 1);
	assert.equal(queries, 9);
	await run(15, 1, JSON.stringify([urls[1]]));
	assert.equal(queries, 11);
	assert.equal((await storage.get('http:meta')).clocks.count, 0);
	assert.equal(await storage.get('http:clock:page:0'), undefined);
	assert.equal(await storage.get('http:clock:page:2'), undefined);
});

test('HTTP 未提交的重排不得污染已提交的相位，实例恢复仍能按旧页继续', async () => {
	const storage = memory(), tick = 60000, round = Math.floor(Date.now() / 300000) * 5;
	await phaseTarget(5);
	const module = httpModules(env.HTTP_CHECK_ALLOWED_URLS).periodic[0];
	const input = { storage, tick, round, now: round * tick, checked: 1, dirty: [] };
	const first = await module.run(db, input);
	(await first.save(storage))?.();
	await db.prepare('UPDATE http_checks SET enabled=0').run();
	assert.equal((await module.run(db, { ...input, dirty: null })).nextRequiredAt, null);
	const again = await module.run({ prepare() { throw Error('不应回源'); } }, input);
	assert.equal(again.nextRequiredAt, first.nextRequiredAt);
});

test('到期轮事务回滚后仍按上次已提交的热轮合并漏轮', async () => {
	const tick = 60000, base = Math.floor(Date.now() / 300000) * 5;
	await phaseTarget(5);
	const storage = memory(), module = httpModules(env.HTTP_CHECK_ALLOWED_URLS).periodic[0];
	const run = round => module.run(db, { storage, tick, now: round * tick, round, dirty: [], checked: 1 });
	const first = await run(base);
	(await first.save(storage))();
	assert.equal(first.nextRequiredAt, (base + 1) * tick);
	const lost = await run(base + 1);
	assert.equal(lost.queue.pending, 1);
	// 写入隔离副本后抛弃该事务的回调。
	await lost.save(memory());
	assert.equal((await run(base + 2)).queue.pending, 1);
});

test('重放旧配置结果不确认新版本待办，下一轮可正常请求', async t => {
	const tick = 60000, now = Math.floor(Date.now() / tick) * tick;
	const row = await call(root, initial);
	await db.prepare('UPDATE http_checks SET revision=2').run();
	const storage = memory(), http = httpModules(env.HTTP_CHECK_ALLOWED_URLS);
	const job = { id: row.id, host: new URL(initial.url).hostname, revision: 1, at: now - 2 * tick };
	await storage.put('http:meta', { pages: 1, token: 'old' });
	await storage.put('http:page:0', JSON.stringify([['pending', job]]));
	await storage.put('http:results', [{ ...job, result: { started: job.at, status: 8, code: 200, until: 0 } }]);
	const scan = await http.periodic[0].run(db, { storage, now, tick, round: now / tick, checked: 1, dirty: [row.id] });
	(await scan.save(storage))();
	assert.equal(scan.queue.pending, 2);
	assert.equal(scan.queue.ready, 1);
	const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 0 }));
	t.mock.timers.enable({ apis: ['Date'], now });
	const consume = (time, n) => http.consumers[0].consume(db, storage, time, n, 1, tick,
		{ until: time + 45000, checkpoint: fn => fn(storage) });
	const replay = await consume(now, 2);
	await replay.save(storage);
	assert.equal(replay.written, 0);
	assert.equal(replay.queue.pending, 1);
	assert.equal(replay.queue.ready, 1);
	assert.equal(fetch.mock.callCount(), 0);
	assert.equal(await storage.get('http:results'), undefined);
	t.mock.timers.setTime(now + tick);
	assert.equal((await consume(now + tick, 1)).written, 1);
	assert.equal(fetch.mock.callCount(), 1);
});

test('三个主机同格解除冷却时按主机数放行，重复主机和较晚解冻的任务不占额度', async () => {
	const storage = memory(), tick = 60000, now = Math.floor(Date.now() / tick) * tick;
	const http = httpModules(env.HTTP_CHECK_ALLOWED_URLS);
	for (const url of [urls[0], ...urls]) await call(root, { ...initial, url });
	await storage.put('http:meta', { pages: 1, token: 'old' });
	for (const count of [2, 3]) {
		await storage.put('http:page:0', JSON.stringify(urls.map((url, i) =>
			['cool', new URL(url).hostname, now + (i < count ? 1000 + i : tick * 2)])));
		const result = await http.periodic[0].run(db, { storage, now, tick, round: now / tick, checked: 0, dirty: [] });
		assert.equal(result.queue.ready, 0);
		assert.equal(result.queue.nextReadyAt, now + tick);
		assert.equal(http.consumers[0].release(result.queue, now + tick).ready, count);
	}
});

test('请求期间租约被替换，旧执行者不能写入 journal 或 D1', async t => {
	const tick = 60000, start = Math.ceil(Date.now() / tick) * tick;
	t.mock.timers.enable({ apis: ['Date'], now: start });
	await call(root, initial);
	const storage = memory(), scheduler = new InspectionScheduler({ storage }, env);
	const fetch = t.mock.method(globalThis, 'fetch', async () => {
		const plan = await storage.get('schedule');
		plan.lease.id = 'replacement';
		await storage.put('schedule', plan);
		return Response.json({ status: 0 });
	});
	await scheduler.fetch(new Request('https://scheduler/check', { method: 'POST', body: String(start) }));
	await scheduler.alarm();
	t.mock.timers.setTime(start + tick);
	await scheduler.alarm();
	assert.equal(fetch.mock.callCount(), 1);
	assert.equal((await storage.get('schedule')).lease.id, 'replacement');
	assert.equal(await storage.get('http:results'), undefined);
	assert.equal(await db.prepare('SELECT COUNT(*) n FROM http_check_logs').first('n'), 0);
});

test('租约余量不足整批顺延，下一格用一次 D1 批量写入三个结果', async t => {
	const tick = 60000, start = Math.ceil(Date.now() / tick) * tick;
	t.mock.timers.enable({ apis: ['Date'], now: start });
	for (const url of urls.slice(0, 3)) await call(root, { ...initial, url });
	await saveSetting(env, 'http_check', 'timeout_ms', 25000, 0);
	const storage = memory(), batches = [];
	let delay = 18000;
	const slow = {
		prepare(sql) {
			if (sql.includes('FROM board_settings WHERE category=?') && sql.includes('SELECT key, value, revision')) {
				t.mock.timers.tick(delay);
			}
			return db.prepare(sql);
		},
		batch(statements) { batches.push(statements.length); return db.batch(statements); }
	};
	const scheduler = new InspectionScheduler({ storage }, { ...env, DB: slow });
	const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 0 }));
	await scheduler.fetch(new Request('https://scheduler/check', { method: 'POST', body: String(start) }));
	await scheduler.alarm();
	t.mock.timers.setTime(start + tick);
	await scheduler.alarm();
	const { recent, queues } = await (await scheduler.fetch(new Request('https://scheduler/health'))).json();
	assert.equal(fetch.mock.callCount(), 0);
	assert.equal(queues.ready, 3);
	assert.equal(recent.processed, 0);
	assert.equal(recent.completed, 2);
	assert.equal(recent.lease_deferred, 3);
	assert.equal(recent.deferred, 1);
	assert.equal(storage.alarm, start + 2 * tick);
	delay = 3000;
	t.mock.timers.setTime(start + 2 * tick);
	await scheduler.alarm();
	assert.deepEqual(batches, [3]);
	assert.equal(fetch.mock.callCount(), 3);
	assert.equal(await db.prepare('SELECT COUNT(*) n FROM http_check_logs').first('n'), 3);
});
