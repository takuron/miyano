import { inspectDevices, consumePoints } from '../src/lib/server/inspection/rolling.ts';
import assert from 'node:assert/strict';
import { before, after, beforeEach, test } from 'node:test';
import { pbkdf2Sync } from 'node:crypto';
import { getPlatformProxy } from 'wrangler';
import { migrate } from './migrate.mjs';
import { apiRequest, apiClient } from '../src/lib/server/api/router.ts';
import {
	registerDevice, commitReport, saveDeviceDisplay, saveDisplayPolicy, saveSetting,
	resetSetting, readCategoryFresh, readSettingFresh
} from '../src/lib/server/storage/index.ts';

const origin = 'https://board.test';
const root = '/api/v1/devices';
const id = '00000000-0000-4000-8000-000000000001';
const path = root + '/' + id;
const now = Math.floor(Date.now() / 60000) * 60;
const day = 86400;
let proxy, db, env;

before(async () => {
	proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: false, remoteBindings: false });
	db = proxy.env.DB;
	await migrate(db);
});
after(async () => proxy?.dispose());
beforeEach(async () => {
	await db.batch([db.prepare('DELETE FROM probe_devices'), db.prepare('DELETE FROM board_settings')]);
	env = { DB: db };
});

async function device(uuid = id, overrides = {}) {
	await registerDevice(db, uuid, new Uint8Array(32), { version: 1, bytes: new Uint8Array(32) });
	assert.ok(await saveDeviceDisplay(db, uuid, 1, {
		name: 'test', visibility: 2, permissions: 0, whitelist: [], blacklist: [], ...overrides
	}));
}

async function read(response, status = 200) {
	const res = await response;
	const body = await res.json();
	assert.equal(res.status, status, JSON.stringify(body).slice(0, 300));
	assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
	return body.data ?? body.error.code;
}
const get = (url, status, headers) => read(apiRequest(new Request(origin + url, { headers }), env), status);

async function login(mode) {
	const b64 = bytes => bytes.toString('base64').replace(/=+$/, '');
	const salt = Buffer.alloc(16);
	const hash = pbkdf2Sync('test', salt, 10000, 32, 'sha256');
	Object.assign(env, {
		ADMIN_USERNAME: 'admin', ADMIN_JWT_SECRET: Buffer.alloc(32, 10).toString('base64'),
		ADMIN_PASSWORD_PHC: '$pbkdf2-sha256$i=10000,l=32$' + b64(salt) + '$' + b64(hash)
	});
	const res = await apiRequest(new Request(origin + '/api/v1/auth/login', {
		method: 'POST', headers: { origin, 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'admin', password: 'test', mode })
	}), env);
	assert.equal(res.status, 200);
	return mode === 'cookie' ? { Cookie: res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') } :
		{ Authorization: 'Bearer ' + (await res.json()).data.access_token };
}

test('仅分派 v1，拒绝非法路径、参数、来源及无效凭证', async () => {
	for (const url of ['/api/devices', '/api/v2/devices', '/api/auth/me', '/api/v2/auth/me', path + '/', root + '/']) {
		assert.equal((await apiRequest(new Request(origin + url), env)).status, 404);
	}
	for (const tail of ['?fields=cpu.used_pct.trend', '?category=cpu&fields=all', '?fields=__proto__',
		'?fields=cpu.arch,cpu.arch', '?category=bad', '?auth=x', '/fields?fields=all',
		'/history', '/history?at=1&fields=cpu.arch', '/trends?range=24h&points=1&fields=status.trend',
		'/trends?range=1d&points=1441', '/status-dots?points=1&range=2d', '/status-dots?points=0&range=7d']) {
		await get(path + tail, 400);
	}
	for (const tail of ['?all=true&page=2', '?page_size=501', '?style=1', '?all=no', '?page=1&page=2',
		'?fields=all', '/unknown', '?style=-1', '?page=1.5']) await get(root + tail, 400);
	await get(root, 403, { Origin: 'https://cross.test' });
	await get(root, 401, { Cookie: '__Host-kagami-access=' });
	await get(root, 503, { Authorization: 'Bearer bad' });
	assert.equal((await get(root, 200, { Cookie: '__Host-kagami-refresh=unused' })).scope, 'public');
	const post = await apiRequest(new Request(origin + path, { method: 'POST' }), env);
	assert.equal(post.status, 405);
	assert.equal(post.headers.get('Allow'), 'GET');
});

test('风格 0 先过滤再排序分页，仅四项，巡查边界不写回声明状态', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: now * 1000 });
	await device();
	const other = crypto.randomUUID();
	await device(other);
	await device(crypto.randomUUID(), { visibility: 0 });
	const unlisted = crypto.randomUUID();
	await device(unlisted, { visibility: 1 });
	await get(root + '/' + unlisted);
	await db.prepare("UPDATE probe_devices SET sort_order=-1 WHERE device_uuid=?").bind(other).run();
	const list = await get(root + '?all=true&style=999');
	assert.equal(list.style, 0);
	assert.deepEqual(list.pagination, { all: true, page: null, page_size: null, total: 2, has_more: false });
	assert.deepEqual(list.items.map(d => d.device_uuid), [other, id]);
	assert.deepEqual(list.items[1], { device_uuid: id, description: null, name: 'test', status: null });
	assert.deepEqual((await get(root + '?page=2&page_size=1')).items, list.items.slice(1));
	assert.deepEqual((await get(root + '?page=3&page_size=1')).items, []);
	assert.equal(await commitReport(db, id, 1, { status: 8, received_ms: now * 1000, reported_at: now, data: [] }), 'stored');
	for (const [elapsed, expected] of [[599999, 8], [600000, 4], [899999, 4], [900000, 0]]) {
		t.mock.timers.setTime(now * 1000 + elapsed);
		const { device } = await get(path);
		assert.equal(device.status, expected);
		assert.equal(device.declared_status, 8);
		assert.equal((await get(root)).items[1].status, expected);
	}
});

test('两层策略原子写入和冲突，权限发现与数据存在性无关', async () => {
	await device(id, { whitelist: ['cpu.arch', 'network.private_ip'], blacklist: ['network.private_ip'] });
	const initial = await readCategoryFresh(db, 'display');
	assert.deepEqual(initial.values, { permissions: 2, whitelist: [], blacklist: [] });
	assert.ok(await saveDisplayPolicy(db, { revisions: initial.revisions, values: {
		permissions: 1, whitelist: ['cpu.used_pct.trend', 'system.hostname'], blacklist: ['cpu.arch']
	} }));
	const saved = await readCategoryFresh(db, 'display');
	assert.equal(await saveDisplayPolicy(db, { ...initial, revisions: { ...saved.revisions, permissions: 0 } }), false);
	assert.deepEqual(await readCategoryFresh(db, 'display'), saved);
	for (const [k, v] of [['permissions', 0], ['blacklist', ['x']], ['whitelist', ['cpu.arch', 'cpu.arch']]]) {
		await assert.rejects(saveSetting(env, 'display', k, v, 1));
	}
	const queries = [];
	env.DB = {
		prepare(sql) { queries.push(sql); return db.prepare(sql); },
		batch(statements) { return db.batch(statements); }
	};
	const fields = await get(path + '/fields');
	assert.deepEqual(fields.current, ['cpu.arch', 'system.hostname']);
	assert.deepEqual(fields.history, ['cpu.used_pct.trend']);
	assert.doesNotMatch(queries.join(' '), /probe_latest|probe_history|summary|reported_at/i);
	assert.deepEqual(Object.keys(fields).sort(), ['current', 'device_uuid', 'history', 'scope']);
	env.DB = db;
	assert.ok(await saveSetting(env, 'display', 'blacklist', ['system.hostname'], 1));
	assert.deepEqual((await get(path + '/fields')).current, ['cpu.arch']);
	assert.ok(await resetSetting(env, 'display', 'blacklist', 2));
	assert.equal((await readSettingFresh(db, 'display', 'blacklist')).revision, 3);
	assert.deepEqual(await get(path + '/fields'), fields);
	await db.prepare("UPDATE board_settings SET value='42' WHERE category='display' AND key='whitelist'").run();
	await get(path + '/fields', 503);
});

test('详情按大类过滤，隐藏容量参与计算，零、false、null 与未授权区分', async () => {
	assert.ok(await saveSetting(env, 'probe', 'collection_categories', ['platform'], 0));
	await device(id, { whitelist: ['swap.total_bytes', 'system.hostname'], blacklist: ['cpu.arch'] });
	const data = Object.entries({
		'cpu.used_pct': 0, 'agent.healthy': 0, 'system.hostname': 'sample', 'mem.total_bytes': 8,
		'mem.used_bytes': 2, 'swap.total_bytes': 0, 'swap.used_pct': 60, 'network.private_ip': '10.0.0.1'
	}).map(([k, v]) => ({ k, v: String(v) }));
	assert.equal(await commitReport(db, id, 1, { status: 4, received_ms: Date.now(), reported_at: now, data },
		{ nonce: new Uint8Array((await db.prepare('SELECT nonce FROM probe_credentials WHERE device_uuid=?')
			.bind(id).first('nonce'))), limitedUntilMs: 0, onFull() {}, observe: () => ({
				peer: { 'location.country': 'JP', 'location.city': 'Tokyo', 'network.asn': 64500 },
				edge: { at: now * 1000, source: 'post', rtt: 0 }
			}) }), 'stored');
	const { device: d } = await get(path + '?fields=mem.total_bytes,cpu.used_pct,network.private_ip,agent.healthy,cpu.arch,system.hostname,os.family');
	assert.deepEqual(d.field_status, ['mem.total_bytes', 'network.private_ip', 'cpu.arch']);
	assert.deepEqual(d.metrics, { 'cpu.used_pct': 0, 'agent.healthy': false, 'system.hostname': 'sample', 'os.family': null });
	assert.equal(d.status, 4);
	assert.equal(d.edge_at, undefined);
	assert.deepEqual((await get(path + '?category=mem')).device.metrics,
		{ 'swap.total_bytes': 0, 'swap.used_pct': null, 'mem.used_pct': 25 });
	assert.deepEqual((await get(path + '?category=platform')).device.metrics, { 'location.country': 'JP' });
	const latency = (await get(path + '?category=latency')).device;
	assert.equal(latency.edge_at, now);
	assert.equal(latency.metrics['edge.rtt_ms'], 0);
	assert.equal(Object.keys(latency.metrics).length, 3);
});

const cpu = 'cpu.used_pct.trend';
const mem = 'mem.used_pct.trend';
const status = 'status.trend';
async function point(time, state, c, m = null, net = null) {
	await db.prepare(`INSERT INTO probe_history(device_uuid,slot,reported_at,status,cpu,mem,net)
		VALUES(?,?,?,?,?,?,?)`).bind(id, Math.floor(time / 60) % 43200, time, state,
		c === null ? null : JSON.stringify({ c }), m === null ? null : JSON.stringify({ m }),
		net && JSON.stringify(net)).run();
}

test('最近历史只匹配获准记录，过期槽位、等距和缺失点不会导致跨行拼接', async () => {
	await device(id, { permissions: 1, whitelist: [cpu, mem, 'net.tx_total_bytes.trend'] });
	const at = now - 600;
	await point(at - 60, 8, 0, null, { u: '9007199254740993', us: at - 60 });
	await point(at, 4, null);
	await point(at + 60, 4, 25, 30);
	await point(now - 30 * day - 120, 8, 99);
	const result = await get(path + '/history?at=' + at + '&fields=' + [status, cpu, mem]);
	assert.equal(result.reported_at, at - 60);
	assert.deepEqual(result.field_status, [status]);
	assert.deepEqual(result.metrics, { [cpu]: 0, [mem]: null });
	assert.equal((await get(path + '/history?at=0')).reported_at, at - 60);
	assert.deepEqual((await get(path + '/history?at=0&category=net')).metrics,
		{ 'net.tx_total_bytes.trend': '9007199254740993' });
	assert.equal((await get(path + '/history?at=' + at + '&fields=' + mem)).reported_at, at + 60);
	const hidden = await get(path + '/history?at=' + at + '&fields=' + status);
	assert.equal(hidden.reported_at, null);
	assert.deepEqual(hidden.metrics, {});
	assert.deepEqual((await get(path + '/status-dots?range=7d&points=1')).field_status, [status]);
});

test('趋势共用样本，参考网格保留空点，状态图取最严重声明', async () => {
	const now = Math.floor(Date.now() / (day * 1000)) * day;
	await device(id, { whitelist: [cpu, mem, status] });
	const start = now - day;
	await point(start + 10740, 8, 0);
	await point(start + 10860, 0, 33, 8);
	await point(start + 21600, 4, 9);
	await point(now - 60, 8, 1);
	await point(now, 0, 2);
	const window = '?range=24h&end=' + now + '&points=4';
	const trend = await get(path + '/trends' + window + '&fields=' + [cpu, mem, 'disk.used_pct.trend']);
	assert.deepEqual(trend.times, [10800, 32400, 54000, 75600].map(t => t + start));
	assert.deepEqual(trend.series, { [cpu]: [16.5, 9, null, 1], [mem]: [8, null, null, null] });
	assert.deepEqual(trend.field_status, ['disk.used_pct.trend']);
	const dots = await get(path + '/status-dots' + window);
	assert.deepEqual(dots.times, trend.times);
	assert.deepEqual(dots.series, { [status]: [0, 4, null, 8] });
	const uneven = await get(path + '/trends?range=1d&end=' + now + '&points=7&category=cpu');
	assert.equal(uneven.times.length, 7);
	assert.equal(uneven.series[cpu][1], 9);
	const max = await get(path + '/trends?range=30d&end=' + now + '&points=43200&fields=' + cpu);
	assert.equal(max.series[cpu].length, 43200);
	assert.equal(max.series[cpu].at(-1), 1);
	assert.equal(max.times.at(-1), now - 30);
});

test('三点中位数跨环形槽位，逐字段忽略缺值，累计字节保留整数精度', async t => {
	const wrap = 670 * 30 * day;
	const end = wrap + day / 2 + 17;
	t.mock.timers.enable({ apis: ['Date'], now: end * 1000 });
	const total = 'net.tx_total_bytes.trend';
	await device(id, { whitelist: [cpu, mem, total] });
	await point(wrap - 30 * day - 600, 8, 99, 99);
	await point(end - day - 18, 8, 88, 88);
	await point(wrap - 60, 8, 100, 0, { u: '9007199254740992', us: wrap - 60 });
	await point(wrap, 8, 0, null, { u: '9007199254740993', us: wrap - 60 });
	await point(wrap + 60, 8, 7, 20, { u: '9007199254740994', us: wrap - 60 });
	await point(end, 8, 99, 99);
	const url = path + '/trends?range=24h&points=1&end=' + end;
	const data = await get(url);
	assert.deepEqual(data.series, { [cpu]: [7], [mem]: [10], [total]: ['9007199254740993'] });
	assert.deepEqual((await get(url + '&fields=' + cpu)).series[cpu], [7]);
	const dense = await get(path + '/trends?range=24h&points=480&end=' + end);
	assert.equal(dense.series[cpu][239], 100);
	assert.equal(dense.series[cpu][240], 3.5);
	assert.equal(dense.series[mem][240], 20);
});

test('每个区间从全段随机选三份不同报告，多个指标共用一次按点数增长的历史读取', async t => {
	const end = 670 * 30 * day + 13 * 3600;
	const start = end - day;
	t.mock.timers.enable({ apis: ['Date'], now: end * 1000 });
	await device(id, { whitelist: [cpu, mem] });
	await db.prepare(`WITH RECURSIVE minutes(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM minutes WHERE i<1439)
		INSERT INTO probe_history(device_uuid,slot,reported_at,status,cpu,mem)
		SELECT ?1,(?2/60+i)%43200,?2+60*i,8,json_object('c',i%60),json_object('m',100-i%60) FROM minutes`)
		.bind(id, start).run();
	const samples = [];
	env.DB = {
		batch(statements) { return db.batch(statements); },
		prepare(sql) {
			const statement = db.prepare(sql);
			if (!sql.includes('probe_history')) return statement;
			return { bind(...params) {
				return { async raw() {
					const { results, meta } = await statement.bind(...params).all();
					assert.ok(meta.rows_read < 24 * 20, '历史查询应按主键定位，避免扫描一整天');
					samples.push(results.map(r => r.reported_at));
					return results.map(r => Object.values(r));
				} };
			} };
		}
	};
	const url = path + '/trends?range=24h&points=24&end=' + end;
	const { series } = await get(url);
	assert.equal(samples.length, 1);
	assert.equal(samples[0].length, 72);
	assert.equal(new Set(samples[0]).size, 72);
	for (let i = 0; i < 24; i++) {
		const minutes = samples[0].map(time => (time - start) / 60 - i * 60)
			.filter(m => m >= 0 && m < 60).sort((a, b) => a - b);
		assert.equal(minutes.length, 3);
		assert.equal(series[cpu][i], minutes[1]);
		assert.equal(series[mem][i], 100 - minutes[1]);
	}
	// 分三段各抽一次会把中位数限制在中间二十分钟。
	assert.ok(series[cpu].some(m => m < 20 || m >= 40));
	assert.deepEqual((await get(url + '&fields=' + cpu)).series[cpu], series[cpu]);
	assert.deepEqual(samples[1], samples[0]);
});

test('六个接口独立认证，HTTP 和 SSR 共享校验，公开页面始终隔离管理员凭证', async () => {
	await device(id, { visibility: 0, permissions: 1 });
	const cookie = await login('cookie');
	const bearer = await login('bearer');
	const window = { range: '7d', points: 1, end: now };
	const active = apiClient(new Request(origin + '/admin/devices?tab=1', { headers: cookie }), env);
	const publicPage = apiClient(new Request(origin + '/devices', { headers: bearer }), env);
	const calls = [
		[root, c => c.devices()],
		[path, c => c.device(id)],
		[path + '/fields', c => c.fields(id)],
		[path + '/history?at=1', c => c.history(id, { at: 1 })],
		[path + '/trends?range=7d&points=1&end=' + now, c => c.trends(id, window)],
		[path + '/status-dots?range=7d&points=1&end=' + now, c => c.statusDots(id, window)]
	];
	for (const [url, invoke] of calls) {
		const expected = await get(url, 200, bearer);
		assert.equal(expected.scope, 'admin');
		assert.deepEqual(await get(url, 200, cookie), expected);
		assert.deepEqual(await read(invoke(active)), expected);
		const code = url === root ? 200 : 404;
		assert.deepEqual(await read(invoke(publicPage), code), await get(url, code));
		await get(url, 401, { Authorization: 'Bearer invalid' });
	}
	const fields = await get(path + '/fields', 200, bearer);
	assert.equal(fields.current.length, 81);
	assert.equal(fields.history.length, 16);
	assert.ok(fields.current.includes('network.private_ip'));
	assert.deepEqual((await get(root)).items, []);
	await get(root, 400, { ...cookie, ...bearer });
	assert.equal(await read(active.device(id, { fields: 'status.trend' }), 400), 'INVALID_REQUEST');
	await db.prepare("DELETE FROM board_settings WHERE category='auth_session'").run();
	assert.equal(await read(active.fields(id), 401), 'SESSION_REVOKED');
});

test('管理员查询过期凭证不降级，匿名查询无需配置密钥', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: now * 1000 });
	await device();
	const bearer = await login('bearer');
	t.mock.timers.setTime((now + 3600) * 1000);
	assert.equal(await get(path, 401, bearer), 'ACCESS_EXPIRED');
	assert.equal((await get(path)).scope, 'public');
});

test('显式模板隔离全局名单，授权收紧立即影响已有数据与旧客户端', async () => {
	await device(id, { permissions: 3, blacklist: ['cpu.arch'] });
	await point(now - 300, 4, 1);
	await saveSetting(env, 'display', 'blacklist', [cpu], 0);
	const client = apiClient(new Request(origin + '/'), env);
	assert.ok((await read(client.fields(id))).history.includes(cpu));
	const params = { at: now, fields: cpu };
	assert.equal((await read(client.history(id, params))).metrics[cpu], 1);
	const updated = { name: 'test', visibility: 2, permissions: 0, whitelist: [], blacklist: [] };
	assert.ok(await saveDeviceDisplay(db, id, 2, updated));
	assert.equal(await saveDeviceDisplay(db, id, 2, { ...updated, permissions: 3 }), false);
	assert.deepEqual((await read(client.history(id, params))).field_status, [cpu]);
	assert.deepEqual((await read(client.fields(id))).history, []);
	const cross = apiClient(new Request(origin + '/', { headers: { Origin: 'https://cross.test' } }), env);
	await read(cross.devices(), 403);
	await read(client.device('..'), 400);
	assert.ok(await saveDeviceDisplay(db, id, 3, { ...updated, visibility: 0 }));
	await read(client.fields(id), 404);
});

// Wrangler 的 getPlatformProxy 只提供空的 Cache API，测试用独立副本模拟命名缓存。
function trackCache(t, beforePut) {
	const entries = new Map();
	const calls = { history: 0, matches: 0, puts: 0, entries };
	const original = Object.getOwnPropertyDescriptor(globalThis, 'caches');
	t.after(() => {
		if (original) Object.defineProperty(globalThis, 'caches', original);
		else delete globalThis.caches;
	});
	globalThis.caches = {
		async open(name) {
			assert.equal(name, 'kagami-series-v1');
			return {
				async match(key) {
					calls.matches++;
					return entries.get(key)?.clone();
				},
				async put(key, response) {
					calls.puts++;
					if (beforePut) await beforePut();
					entries.set(key, response);
				}
			};
		}
	};
	env.DB = {
		batch(statements) { return db.batch(statements); },
		prepare(sql) {
			if (sql.includes('probe_history')) calls.history++;
			return db.prepare(sql);
		}
	};
	return calls;
}

test('相近的显式与默认时间复用 Cache API，字段重排、权限收紧、管理员和重新登记相互隔离', async t => {
	const end = Math.floor(now / 300) * 300;
	t.mock.timers.enable({ apis: ['Date'], now: (end + 299) * 1000 });
	await device(id, { permissions: 1, whitelist: [cpu, mem, status] });
	await point(end - 60, 4, 9, 5);
	await point(end, 0, 12, 3);
	const counts = trackCache(t);
	const url = path + '/trends?range=24h&points=288&fields=' + [cpu, mem];
	const first = await get(url + '&end=' + (end + 1));
	assert.equal(first.start, end - day);
	assert.equal(first.end, end);
	assert.equal(first.times.at(-1), end - 150);
	assert.equal(first.series[cpu].at(-1), 9);
	const client = apiClient(new Request(origin + '/'), env);
	assert.deepEqual(await read(client.trends(id, { range: '1d', points: 288, fields: [mem, cpu].join(',') })), first);
	assert.equal(counts.history, 1);
	assert.equal(counts.puts, 1);
	const [entry] = counts.entries.values();
	assert.equal(entry.headers.get('Cache-Control'), 'max-age=300');
	assert.deepEqual(Object.keys(await entry.clone().json()).sort(), ['from', 'generation', 'series', 'through']);
	const dots = path + '/status-dots?range=24h&points=288';
	assert.equal((await get(dots)).series[status].at(-1), 4);
	assert.deepEqual((await get(dots + '&end=' + (end + 2))).times, first.times);
	assert.equal(counts.history, 2);
	const bearer = await login('bearer');
	assert.ok(await saveDeviceDisplay(db, id, 2, {
		name: 'test', visibility: 2, permissions: 1, whitelist: [cpu], blacklist: []
	}));
	const restricted = await get(url);
	assert.deepEqual(restricted.field_status, [mem]);
	assert.deepEqual(restricted.series, { [cpu]: first.series[cpu] });
	assert.deepEqual((await get(url, 200, bearer)).series, first.series);
	const matches = counts.matches;
	assert.deepEqual((await get(dots)).field_status, [status]);
	assert.equal(counts.matches, matches);
	assert.equal(counts.history, 3);
	await db.prepare('DELETE FROM probe_devices WHERE device_uuid=?').bind(id).run();
	await get(url, 404);
	await device(id, { permissions: 1, whitelist: [cpu, mem] });
	assert.equal((await get(url)).series[cpu].at(-1), null);
	assert.equal(counts.history, 4);
});

test('命中后重新裁剪 30 天留存，新增报告、缓存损坏及读写故障回源，不缓存最近历史', async t => {
	const end = Math.floor(now / 7200) * 7200;
	t.mock.timers.enable({ apis: ['Date'], now: end * 1000 });
	await device(id, { whitelist: [cpu, status] });
	const start = end - 30 * day;
	await point(start + 60, 0, 100);
	await point(start + 120, 4, 2);
	const counts = trackCache(t);
	const tail = '?range=30d&points=360';
	const trends = path + '/trends' + tail + '&fields=' + cpu;
	const dots = path + '/status-dots' + tail;
	assert.equal((await get(trends)).series[cpu][0], 51);
	assert.equal((await get(dots)).series[status][0], 0);
	t.mock.timers.setTime((end + 60) * 1000);
	assert.equal((await get(trends)).series[cpu][0], 2);
	assert.equal((await get(dots)).series[status][0], 4);
	assert.equal(counts.puts, 2);
	await point(end - 60, 8, 42);
	await db.prepare('UPDATE probe_latest SET reported_at=?,received_ms=?,status=8 WHERE device_uuid=?')
		.bind(end - 60, end * 1000, id).run();
	assert.equal((await get(trends)).series[cpu].at(-1), 42);
	assert.equal(counts.puts, 3);
	for (const key of counts.entries.keys()) counts.entries.set(key, new Response('broken'));
	assert.equal((await get(trends)).series[cpu].at(-1), 42);
	assert.equal(counts.puts, 4);
	const matches = counts.matches;
	assert.equal((await get(path + '/history?fields=' + cpu + '&at=' + end)).metrics[cpu], 42);
	assert.equal(counts.matches, matches);
	globalThis.caches.open = async () => ({
		async match() { throw new Error('read'); }, async put() { throw new Error('write'); }
	});
	assert.equal((await get(trends)).series[cpu].at(-1), 42);
});

test('滚动一格后重叠区间不重新随机，非整除点数的参考时间和右边界稳定', async t => {
	const end = Math.floor(now / day) * day;
	t.mock.timers.enable({ apis: ['Date'], now: (end + 3600) * 1000 });
	await device(id, { whitelist: [cpu] });
	await db.prepare(`WITH RECURSIVE minutes(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM minutes WHERE i<1439)
		INSERT INTO probe_history(device_uuid,slot,reported_at,status,cpu)
		SELECT ?1,(?2/60+i)%43200,?2+60*i,8,json_object('c',i%60) FROM minutes`)
		.bind(id, end - day).run();
	const counts = trackCache(t);
	const url = path + '/trends?range=24h&points=25&fields=' + cpu + '&end=';
	const first = await get(url + end);
	const width = Math.floor(day / 25);
	const next = await get(url + (end + width));
	assert.equal(counts.history, 2);
	assert.deepEqual(next.times.slice(0, -1), first.times.slice(1));
	assert.deepEqual(next.series[cpu].slice(0, -1), first.series[cpu].slice(1));
	const uneven = path + '/trends?range=24h&points=29&fields=' + cpu + '&end=';
	const left = await get(uneven + end);
	const right = await get(uneven + (end + Math.floor(day / 29)));
	assert.equal(right.end - right.start, day);
	assert.deepEqual(right.times.slice(0, -1), left.times.slice(1));
	assert.deepEqual(right.series[cpu].slice(0, -1), left.series[cpu].slice(1));
	assert.deepEqual(await get(uneven + (right.end + 1)), right);
	assert.equal(counts.history, 4);
});

test('补点单独失效状态缓存，历史查询按权限选点，纯状态行不占数值采样名额', async t => {
	await device(id, { whitelist: [cpu, status] });
	const base = now - 1800;
	await commitReport(db, id, 1, { reported_at: base, received_ms: base * 1000, status: 8, data: [{ k: 'cpu.used_pct', v: '42' }] });
	const counts = trackCache(t);
	const dots = path + '/status-dots?range=24h&points=1440&end=' + now;
	const values = async () => (await get(dots)).series[status].filter(v => v !== null);
	assert.deepEqual(await values(), [8]);
	const queue = new Map();
	const storage = { get: k => queue.get(k), put: (k, v) => queue.set(k, v), delete: k => queue.delete(k) };
	const scan = await inspectDevices(db, { now: now * 1000, checked: 0, dirty: [], storage, pending: 0 });
	await scan.save(storage);
	assert.deepEqual(await values(), [8]);
	const batch = await consumePoints(db, storage, now * 1000, scan.queue.pending, scan.queue.ready);
	await batch.save(storage);
	assert.deepEqual(await values(), [8, 0, 0]);
	assert.equal(counts.puts, 2);
	const history = path + '/history?at=' + (base + 1200) + '&fields=';
	assert.equal((await get(history + cpu)).reported_at, base);
	assert.equal((await get(history + status)).reported_at, base + 1200);
	const trend = await get(path + '/trends?range=24h&points=288&end=' + now + '&fields=' + cpu);
	assert.deepEqual(trend.series[cpu].filter(v => v !== null), [42]);
});

test('HTTP 和 SSR 趋势回填不阻塞响应，迟到的旧缓存无法覆盖新历史语义', { timeout: 8000 }, async t => {
	await device(id, { whitelist: [status] });
	const gate = Promise.withResolvers();
	const tasks = [];
	const defer = task => tasks.push(task);
	const counts = trackCache(t, () => counts.puts === 1 ? gate.promise : undefined);
	const url = path + '/status-dots?range=24h&points=1440&end=' + now;
	const first = await read(apiRequest(new Request(origin + url), env, defer));
	assert.equal(tasks.length, 1);
	assert.equal(counts.entries.size, 0);
	assert.ok(first.series[status].every(v => v === null));
	await point(now - 120, 4, 1, 1);
	await db.prepare('UPDATE probe_devices SET history_revision=history_revision+1 WHERE device_uuid=?').bind(id).run();
	const page = apiClient(new Request(origin + '/'), env, defer);
	const current = await read(page.statusDots(id, { range: '24h', points: 1440, end: now }));
	assert.equal(tasks.length, 2);
	await tasks[1];
	assert.ok(current.series[status].includes(4));
	gate.resolve();
	await tasks[0];
	assert.deepEqual(await get(url), current);
	assert.equal(counts.history, 3);
});

test('后台回填异常不改变 HTTP 和 SSR 的已授权结果', async t => {
	await device(id, { whitelist: [cpu] });
	const counts = trackCache(t, async () => { throw new Error('put failed'); });
	const tasks = [];
	const defer = task => tasks.push(task);
	const params = { range: '24h', points: 288, fields: cpu, end: now };
	const url = path + '/trends?' + new URLSearchParams(params);
	const response = await read(apiRequest(new Request(origin + url), env, defer));
	assert.deepEqual(await read(apiClient(new Request(origin + '/'), env, defer).trends(id, params)), response);
	assert.equal(counts.puts, 2);
	assert.equal(tasks.length, 2);
	await Promise.all(tasks);
});
