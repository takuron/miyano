import { memoryCache } from './edge-cache.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from './migrate.mjs';
import { getPlatformProxy } from 'wrangler';
import { canRejectFromCache } from '../src/lib/server/storage/reports.ts';
import { categoryCache, readProbeSettings } from '../src/lib/server/storage/settings.ts';
import { authenticate } from '../src/lib/server/protocol/auth.ts';
import { client } from '../scripts/client.mjs';
import { handshake } from '../src/lib/server/protocol/packet.ts';

import {
	registerDevice, readCredential, rotateCredential, setDeviceEnabled, deleteDevice,
	InvalidReport, commitReport, saveSetting, readCategoryFresh
} from '../src/lib/server/storage/index.ts';

const settingsKey = categoryCache('probe').key;
let proxy, db;

before(async () => {
	// 使用临时 D1，禁止复用开发数据库。
	proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: false, remoteBindings: false });
	db = proxy.env.DB;
	await migrate(db);
});

after(async () => proxy?.dispose());

test('数据库时钟支持毫秒精度', async () => {
	const now = await db.prepare("SELECT CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) AS ms").first('ms');
	assert.ok(Math.abs(Date.now() - now) < 60_000);
});

const randomKey = () => crypto.getRandomValues(new Uint8Array(32));
const master = { version: 1, bytes: randomKey() };
const start = Math.floor(Date.now() / 60000) * 60 - 600;

async function device(psk = randomKey()) {
	const uuid = crypto.randomUUID();
	await registerDevice(db, uuid, psk, master);
	return uuid;
}

async function deviceHints(id) {
	const nonce = await db.prepare('SELECT nonce FROM probe_credentials WHERE device_uuid=?').bind(id).first('nonce');
	return { nonce: new Uint8Array(nonce), limitedUntilMs: 0, onFull() {} };
}

function connection(uuid, { nonce }, rtt, at = start * 1000) {
	return { pending: { uuid, nonce, revision: 1, edge: { at, rtt, source: 'upgrade' } } };
}

function report(seconds = 0, fields = {}) {
	const data = Object.entries(fields).map(([k, value]) => ({ k, v: String(value) }));
	return { reported_at: start + seconds, received_ms: Date.now(), status: 8, data };
}

function latest(id) {
	return db.prepare('SELECT * FROM probe_latest WHERE device_uuid=?').bind(id).first();
}

async function history(id) {
	return (await db.prepare('SELECT * FROM probe_history WHERE device_uuid=? ORDER BY reported_at')
		.bind(id).all()).results;
}

test('凭证加密、重复登记回滚、轮换、启停与注销级联', async () => {
	await assert.rejects(registerDevice(db, 'invalid', randomKey(), master), TypeError);
	const psk = randomKey();
	const id = await device(psk);
	await assert.rejects(registerDevice(db, id, randomKey(), master));
	await assert.rejects(readCredential(db, id, randomKey));
	const credential = await readCredential(db, id, () => master.bytes);
	assert.equal(credential.hmac.extractable, false);
	const data = new TextEncoder().encode('test');
	const key = await crypto.subtle.importKey('raw', psk, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const tag = await crypto.subtle.sign('HMAC', key, data);
	assert.ok(await crypto.subtle.verify('HMAC', credential.hmac, tag, data));
	assert.equal(await rotateCredential(db, id, 1, randomKey(), master), true);
	assert.equal(await rotateCredential(db, id, 1, randomKey(), master), false);
	assert.equal(await commitReport(db, id, 1, report()), 'unauthorized');
	assert.equal(await commitReport(db, id, 2, report()), 'stored');
	await setDeviceEnabled(db, id, false);
	assert.equal(await readCredential(db, id, () => master.bytes), null);
	assert.equal(await commitReport(db, id, 2, report(60)), 'unauthorized');
	await setDeviceEnabled(db, id, true);
	assert.equal(await deleteDevice(db, id), true);
	assert.equal(await latest(id), null);
	assert.equal((await history(id)).length, 0);
	assert.equal(await db.prepare('SELECT * FROM probe_credentials WHERE device_uuid=?').bind(id).first(), null);
});

test('三次配额覆盖重复和过密报告，超额不刷新时间', async () => {
	const id = await device();
	assert.equal(await commitReport(db, id, 1, report()), 'stored');
	assert.equal(await commitReport(db, id, 1, report(59)), 'interval');
	assert.equal(await commitReport(db, id, 1, report()), 'ignored');
	const before = await latest(id);
	assert.ok(before.t1 >= before.t2 && before.t2 >= before.t3 && before.t3 > 0);
	assert.equal(await commitReport(db, id, 1, report(60)), 'rate');
	assert.deepEqual(await latest(id), before);
});

test('并发重复报告只写一次，历史和累计与赢家一致', async () => {
	const id = await device();
	const results = await Promise.all([100, 200].map((n) =>
		commitReport(db, id, 1, report(0, { 'net.window_start': start - 60, 'net.tx_bytes': n }))));
	assert.deepEqual(results.sort(), ['ignored', 'stored']);
	const rows = await history(id);
	assert.equal(rows.length, 1);
	const row = await latest(id);
	assert.equal(JSON.parse(rows[0].net).u, row.tx_total_bytes);
	assert.equal(String(JSON.parse(row.net)['net.tx_bytes']), row.tx_total_bytes);
});

test('同起点延伸、逐分钟历史和单方向缺项', async () => {
	const id = await device();
	const first = report(0, { 'net.window_start': start - 60, 'net.tx_bytes': 100, 'net.rx_bytes': 0 });
	assert.equal(await commitReport(db, id, 1, first), 'stored');
	await commitReport(db, id, 1, report(60, { 'net.window_start': start - 60, 'net.tx_bytes': 350 }));
	assert.equal((await latest(id)).tx_total_bytes, '350');
	await commitReport(db, id, 1, report(300, { 'net.window_start': start, 'net.rx_bytes': 0 }));
	const row = await latest(id);
	assert.equal(row.tx_total_bytes, '350');
	assert.equal(JSON.parse(row.net)['net.tx_total_bytes'], undefined);
	const points = await history(id);
	assert.equal(points.length, 3);
	assert.deepEqual(JSON.parse(points[0].net), { u: '100', us: start, d: '0', ds: start });
	assert.deepEqual(JSON.parse(points[1].net), { u: '350', us: start });
	assert.deepEqual(JSON.parse(points[2].net), { d: '0', ds: start });
});

test('容量推导、缺失清空和 Board 接入观测隔离', async () => {
	const id = await device();
	const hints = await deviceHints(id);
	const session = connection(id, hints, 0);
	await commitReport(db, id, 1, report(0, {
		'edge.rtt_ms': 99, 'mem.used_bytes': 3, 'mem.available_bytes': 5, 'mem.used_pct': 90,
		'swap.total_bytes': 0, 'swap.used_pct': 50, 'load.avg': [1, 2, 3], 'system.hostname': 'test-host',
		'net.tx_total_bytes': '900', message: 'test', unknown: true
	}), hints, session);
	assert.equal(session.pending, undefined);
	const point = (await history(id))[0];
	assert.deepEqual(JSON.parse(point.mem), { m: 37.5 });
	assert.deepEqual(JSON.parse(point.cpu), { l: 1 });
	assert.deepEqual(JSON.parse(point.latency), { e: 0 });
	assert.equal(point.sys, null);
	assert.equal(point.net, null);
	await commitReport(db, id, 1, { ...report(300), status: 0 });
	const row = await latest(id);
	assert.equal(row.sys, null);
	assert.equal(row.mem, null);
	assert.equal(row.status, 0);
	assert.deepEqual(JSON.parse(row.latency), { 'edge.rtt_ms': 0 });
	assert.equal((await history(id))[1].latency, null);
});

test('配置按版本写入，清空摘要不影响原始快照', async () => {
	const id = await device();
	const key = 'summary_fields';
	assert.deepEqual((await readCategoryFresh(db, 'probe')).values[key], []);
	await assert.rejects(saveSetting(proxy.env, 'probe', key, ['unknown'], 0));
	await assert.rejects(saveSetting(proxy.env, 'probe', 'history_fields', ['message'], 0));
	assert.equal(await saveSetting(proxy.env, 'probe', key, ['cpu.used_pct'], 0), true);
	await commitReport(db, id, 1, report(0, { 'cpu.used_pct': 0 }));
	assert.equal(await saveSetting(proxy.env, 'probe', key, [], 0), false);
	assert.deepEqual(JSON.parse((await latest(id)).summary), { 'cpu.used_pct': 0 });
	assert.equal(await saveSetting(proxy.env, 'probe', key, [], 1), true);
	const row = await latest(id);
	assert.equal(row.summary, '{}');
	assert.deepEqual(JSON.parse(row.cpu), { 'cpu.used_pct': 0 });
	assert.equal((await readCategoryFresh(db, 'probe')).revisions[key], 2);
});

test('已知值和重复键先于裁决校验，未知值与 Board 专属值跳过', async () => {
	const id = await device();
	const valid = report(0, {
		'cpu.used_pct': '100.00000000', 'agent.healthy': '0', 'network.private_ip': 'fd00::1',
		message: '0', 'edge.rtt_ms': 'invalid', 'net.rx_total_bytes': 'invalid', unknown: 'invalid'
	});
	assert.equal(await commitReport(db, id, 1, valid), 'stored');
	const row = await latest(id);
	assert.deepEqual(JSON.parse(row.sys), { message: '0' });
	assert.deepEqual(JSON.parse(row.agent), { 'agent.healthy': false });
	assert.deepEqual(JSON.parse(row.net), { 'network.private_ip': 'fd00::1' });
	assert.equal(row.latency, null);
	for (const fields of [
		{ message: 'a\nb' }, { message: '<test>' }, { message: '\ud800' }, { message: 'x'.repeat(513) },
		{ 'net.tx_bytes': '01' }, { 'net.window_start': start }, { 'agent.sampled_at': start + 1 },
		{ 'network.private_ip': '192.168.1.256' }, { 'network.private_ip': 'fd00::1::1' },
		{ 'mem.used_bytes': 2, 'mem.total_bytes': 1 }, { 'cpu.used_pct': '100.00000001' },
		{ 'response_ms': '9007199254740991.00000001' }, { 'response_ms': '1.000000000' },
		{ 'load.avg': '1,2' }, { 'agent.healthy': 'true' }
	]) {
		await assert.rejects(commitReport(db, id, 1, report(0, fields)), InvalidReport);
	}
	const duplicate = { ...valid, data: [...valid.data, { k: 'unknown', v: 'x' }] };
	await assert.rejects(commitReport(db, id, 1, duplicate), InvalidReport);
	assert.deepEqual(await latest(id), row);
});

test('过期报告只更新最新行，轮换时清空旧槽位的分类', async () => {
	const id = await device();
	const old = start - 43200 * 60;
	assert.equal(await commitReport(db, id, 1, report(old - start)), 'stored');
	assert.equal((await history(id)).length, 0);
	await db.prepare("INSERT INTO probe_history(device_uuid,slot,reported_at,status,cpu) VALUES (?,?,?,4,'{\"c\":1}')")
		.bind(id, (old / 60) % 43200, old).run();
	assert.equal(await commitReport(db, id, 1, report()), 'stored');
	const points = await history(id);
	assert.equal(points.length, 1);
	assert.equal(points[0].reported_at, start);
	assert.equal(points[0].cpu, null);
});

test('历史写入失败时整批回滚，重试可正常入库', async () => {
	const id = await device();
	const hints = await deviceHints(id);
	assert.equal(await commitReport(db, id, 1, report(), hints), 'stored');
	const session = connection(id, hints, 8, (start + 300) * 1000);
	assert.equal(await commitReport(db, id, 1, report(), hints, session), 'ignored');
	const before = await latest(id);
	const cached = structuredClone(session);
	await db.prepare("CREATE TRIGGER fail_history BEFORE INSERT ON probe_history BEGIN SELECT RAISE(ABORT, 'test'); END").run();
	try {
		await assert.rejects(commitReport(db, id, 1, report(300, {
			'net.window_start': start - 60, 'net.tx_bytes': 15
		}), hints, session), /test/);
		assert.deepEqual(session, cached);
		assert.deepEqual(await latest(id), before);
		assert.equal((await history(id)).length, 1);
	} finally {
		await db.prepare('DROP TRIGGER fail_history').run();
	}
	assert.equal(await commitReport(db, id, 1, report(300), hints, session), 'stored');
	assert.equal(session.pending, undefined);
	assert.deepEqual(JSON.parse((await history(id))[1].latency), { e: 8 });
});

test('超大累计、重叠区间和重新开始的连续段', async () => {
	const id = await device();
	const n = Number.MAX_SAFE_INTEGER;
	for (const [offset, from, bytes] of [[0, -60, n], [300, -30, 10], [600, 0, 2]]) {
		assert.equal(await commitReport(db, id, 1, report(offset, {
			'net.window_start': start + from, 'net.tx_bytes': bytes
		})), 'stored');
	}
	const points = await history(id);
	assert.equal(points[1].net, null);
	assert.deepEqual(JSON.parse(points[2].net), { u: '9007199254740993', us: start + 600 });
	assert.equal((await latest(id)).tx_total_bytes, '9007199254740993');
});

test('数据库时钟回退返回 busy，旧名额过期后允许新报告', async () => {
	const id = await device();
	await db.prepare('UPDATE probe_latest SET t1=? WHERE device_uuid=?').bind(Date.now() + 60000, id).run();
	assert.equal(await commitReport(db, id, 1, report()), 'busy');
	await db.prepare('UPDATE probe_latest SET t1=1,t2=1,t3=1 WHERE device_uuid=?').bind(id).run();
	assert.equal(await commitReport(db, id, 1, report()), 'stored');
	assert.equal((await latest(id)).t2, 1);
});

test('四次并发只占三个名额，迟到的报告不回退快照', async () => {
	const id = await device();
	const results = await Promise.all([0, 1, 2, 3].map(() => commitReport(db, id, 1, report(60))));
	assert.deepEqual(results.sort(), ['ignored', 'ignored', 'rate', 'stored']);
	await db.prepare('UPDATE probe_latest SET t3=1 WHERE device_uuid=?').bind(id).run();
	const before = await latest(id);
	assert.equal(await commitReport(db, id, 1, report()), 'ignored');
	const row = await latest(id);
	assert.equal(row.reported_at, start + 60);
	assert.equal(row.received_ms, before.received_ms);
	assert.equal((await history(id)).length, 1);
});

test('独立观测只接受新值，关闭曲线后仍保存累计', async () => {
	const id = await device();
	const summaryKey = 'summary_fields';
	const historyKey = 'history_fields';
	const { revisions, values } = await readCategoryFresh(db, 'probe');
	await saveSetting(proxy.env, 'probe', summaryKey, ['edge.rtt_ms'], revisions[summaryKey]);
	await saveSetting(proxy.env, 'probe', historyKey, [], revisions[historyKey]);
	try {
		const edge = { at: start * 1000, rtt: 2, source: 'post' };
		const hints = await deviceHints(id);
		await commitReport(db, id, 1, report(0, {
			'cpu.used_pct': 80, 'net.window_start': start - 60, 'net.rx_bytes': 0
		}), { ...hints, postEdge: edge });
		for (const at of [edge.at - 1, edge.at]) {
			const session = connection(id, hints, 1, at);
			const offset = at === edge.at ? 120 : 60;
			assert.equal(await commitReport(db, id, 1, report(offset), hints, session), 'stored');
			assert.equal(session.pending, undefined);
		}
		assert.deepEqual(JSON.parse((await latest(id)).summary), { 'edge.rtt_ms': 2 });
		const [point] = await history(id);
		assert.equal(point.cpu, null);
		assert.equal(point.latency, null);
		assert.deepEqual(JSON.parse(point.net), { d: '0', ds: start });
	} finally {
		await saveSetting(proxy.env, 'probe', summaryKey, values[summaryKey], revisions[summaryKey] + 1);
		await saveSetting(proxy.env, 'probe', historyKey, values[historyKey], revisions[historyKey] + 1);
	}
});

test('满额提示严格保留最后一秒，非法或过远的时间回源', () => {
	const now = 1700000000000;
	for (const delta of [1001, 59000, 60000]) assert.equal(canRejectFromCache(now + delta, now), true);
	for (const delta of [-1, 0, 999, 1000, 1000.5, 60001, NaN, Infinity]) {
		assert.equal(canRejectFromCache(now + delta, now), false);
	}
});

// 统计实际 D1 读请求和批次，prepare/bind 只在本地构造语句。
function traceDatabase() {
	const calls = [];
	const originals = new WeakMap();
	const binding = {
		prepare(sql) {
			const statement = db.prepare(sql);
			const instrument = (target) => {
				const wrapper = {
					bind: (...args) => instrument(target.bind(...args)),
					first: (...args) => { calls.push('state'); return target.first(...args); },
					all: (...args) => { calls.push('settings'); return target.all(...args); }
				};
				originals.set(wrapper, target);
				return wrapper;
			};
			return instrument(statement);
		},
		batch(statements) {
			calls.push('batch');
			return db.batch(statements.map(s => originals.get(s)));
		}
	};
	return { binding, calls };
}

test('缓存满额直接拒绝，仍先验签和校验业务值，凭证变更与缓存故障可回源', async () => {
	const psk = randomKey();
	const id = await device(psk);
	const origin = 'https://board.test';
	const { entries, ctx, flush, api, calls: operations } = memoryCache(origin);
	const env = {
		DB: db, PSK_MASTER_KEY_V1: Buffer.from(master.bytes).toString('base64')
	};

	const signed = key => handshake(new Headers(client(id, key).headers()), Date.now());
	const input = signed(psk);
	const auth = await authenticate(env, ctx, input, 'upgrade', origin);
	const credential = 'probe:v1:credential:' + id;
	const rate = 'probe:v1:rate:' + id;
	await flush();
	assert.deepEqual(operations, [['get', credential], ['get', settingsKey], ['put', credential, 900]]);
	const sealed = JSON.parse(entries.get(credential));
	assert.deepEqual(Object.keys(sealed).sort(), ['key_version', 'nonce', 'psk_encrypted', 'revision']);
	assert.equal(sealed.psk_encrypted.length, 48);
	entries.set(credential, 'invalid');
	assert.equal((await authenticate(env, ctx, input, 'upgrade', origin)).revision, 1);
	await flush();
	const noDB = { prepare() { assert.fail('命中限流缓存不应查询 D1'); } };
	entries.set(rate, String(Date.now() + 30000));
	const hinted = await authenticate({ ...env, DB: noDB }, ctx, input, 'report', origin);
	const before = await latest(id);
	await assert.rejects(commitReport(noDB, id, 1, report(0, { message: '<>' }), hinted), InvalidReport);
	assert.equal(await commitReport(noDB, id, 1, report(), hinted), 'rate');
	assert.deepEqual(await latest(id), before);
	await assert.rejects(authenticate(env, ctx, signed(randomKey()), 'report', origin), { code: 1008 });
	entries.set(rate, 'corrupt');
	const invalid = await authenticate(env, ctx, input, 'report', origin);
	assert.equal(invalid.limitedUntilMs, 0);
	assert.equal(await commitReport(db, id, 1, report(), invalid), 'stored');
	entries.delete(rate);
	for (let i = 0; i < 2; i++) assert.equal(await commitReport(db, id, 1, report(), auth), 'ignored');
	await flush();
	assert.equal(Number(entries.get(rate)), (await latest(id)).t3 + 60000);
	assert.equal(await commitReport(db, id, 1, report(), hinted), 'rate');
	await rotateCredential(db, id, 1, psk, master);
	assert.equal(await commitReport(db, id, 1, report(), hinted), 'rate');
	assert.equal(await commitReport(db, id, 1, report(), auth), 'unauthorized');
	assert.equal((await authenticate(env, ctx, input, 'upgrade', origin)).revision, 2);
	const next = randomKey();
	await rotateCredential(db, id, 2, next, master);
	await assert.rejects(authenticate(env, ctx, input, 'upgrade', origin), { code: 1008 });
	const fresh = signed(next);
	assert.equal((await authenticate(env, ctx, fresh, 'upgrade', origin)).revision, 3);
	await setDeviceEnabled(db, id, false);
	await assert.rejects(authenticate(env, ctx, fresh, 'upgrade', origin), { code: 1008 });
	await setDeviceEnabled(db, id, true);
	api.match = api.put = async () => { throw Error('Cache unavailable'); };
	assert.equal((await authenticate(env, ctx, fresh, 'upgrade', origin)).revision, 3);
});

test('同一连接正常报告只需一个 D1 批次，重连复用全局配置，旧连接冲突后重算', async () => {
	const psk = randomKey();
	const id = await device(psk);
	const { binding, calls } = traceDatabase();
	const origin = 'https://board.test';
	const { entries, ctx, flush } = memoryCache(origin);
	const env = {
		DB: db, PSK_MASTER_KEY_V1: Buffer.from(master.bytes).toString('base64')
	};
	const input = handshake(new Headers(client(id, psk).headers()), Date.now());
	const first = connection(id, await deviceHints(id), 26);
	const second = {};
	async function send(session, seconds, bytes) {
		const auth = await authenticate(env, ctx, input, 'report', origin);
		const data = { 'net.window_start': start - 60, 'net.tx_bytes': bytes };
		const result = await commitReport(binding, id, auth.revision, report(seconds, data), auth, session);
		await flush();
		return result;
	}
	assert.equal(await send(first, 0, 10), 'stored');
	assert.deepEqual(calls.splice(0), ['state', 'settings', 'batch']);
	assert.ok(entries.has(settingsKey));
	assert.equal(await send(first, 60, 20), 'stored');
	assert.deepEqual(calls.splice(0), ['batch']);
	assert.equal(JSON.parse((await latest(id)).latency)['edge.rtt_ms'], 26);
	assert.equal(await send(second, 120, 30), 'stored');
	assert.deepEqual(calls.splice(0), ['state', 'batch']);
	assert.equal(await send(first, 60, 20), 'rate');
	assert.deepEqual(calls, []);
	// 模拟 本地缓存丢失，第三次获准记录仍由 D1 保护。
	entries.clear();
	assert.equal(await send(first, 180, 40), 'rate');
	assert.equal((await latest(id)).tx_total_bytes, '30');
});

test('并发连接交错，旧计算状态无法重复计入流量，重读后保存最新增量', async () => {
	const id = await device();
	const hints = await deviceHints(id);
	const session = {};
	const send = (t, bytes, connection) => commitReport(db, id, 1, report(t, {
		'net.window_start': start + t - 60, 'net.tx_bytes': bytes
	}), hints, connection);
	assert.equal(await send(0, 10, session), 'stored');
	assert.equal(await send(60, 20, {}), 'stored');
	assert.equal(await send(120, 30, session), 'stored');
	const row = await latest(id);
	assert.equal(row.tx_total_bytes, '60');
	assert.equal(row.revision, 3);
	assert.equal(session.last.state.revision, 3);
});

test('缓存配置损坏或过期时回源，版本冲突不占配额、不写旧曲线', async () => {
	const id = await device();
	const { binding, calls } = traceDatabase();
	const session = {};
	const settings = { raw: '{', store(raw) { settings.raw = raw; } };
	const hints = { ...await deviceHints(id), settings };
	const key = 'history_fields';
	const { values, revisions } = await readCategoryFresh(db, 'probe');
	const send = offset => commitReport(binding, id, 1, report(offset, { 'cpu.used_pct': 20 }), hints, session);
	assert.equal(await send(0), 'stored');
	assert.deepEqual(calls.splice(0), ['state', 'settings', 'batch']);
	const previous = settings.raw;
	assert.ok(await saveSetting(proxy.env, 'probe', key, [], revisions[key]));
	try {
		assert.equal(await send(300), 'stored');
		assert.deepEqual(calls.splice(0), ['batch', 'state', 'settings', 'batch']);
		assert.notEqual(settings.raw, previous);
		const points = await history(id);
		assert.deepEqual(JSON.parse(points[0].cpu), { c: 20 });
		assert.equal(points[1].cpu, null);
		assert.equal((await latest(id)).t3, null);
		assert.equal(await send(600), 'stored');
		assert.deepEqual(calls, ['batch']);
	} finally {
		const deleted = [];
		const cache = { delete: async name => deleted.push(name) };
		assert.ok(await saveSetting({ DB: db, cache }, 'probe', key, values[key], revisions[key] + 1));
		assert.deepEqual(deleted, [settingsKey]);
	}
});

test('握手观测跨 ignored 保留，首次 stored 原子写入且只消耗一个版本', async () => {
	const id = await device();
	const hints = await deviceHints(id);
	const session = connection(id, hints, 7, (start + 300) * 1000);
	assert.equal(await commitReport(db, id, 1, report(), hints), 'stored');
	assert.equal(await commitReport(db, id, 1, report(), hints, session), 'ignored');
	assert.equal((await latest(id)).edge_at_ms, null);
	assert.ok(session.pending);
	assert.equal(await commitReport(db, id, 1, report(300), hints, session), 'stored');
	assert.equal(session.pending, undefined);
	const row = await latest(id);
	assert.equal(row.revision, 3);
	assert.equal(row.edge_source, 'upgrade');
	assert.equal(row.edge_at_ms, (start + 300) * 1000);
	assert.deepEqual(JSON.parse((await history(id))[1].latency), { e: 7 });
});

test('重新登记、轮换凭证或不同设备不能带入旧握手观测', async () => {
	for (const change of ['nonce', 'revision', 'uuid']) {
		const id = await device();
		const hints = await deviceHints(id);
		const session = connection(id, hints, 9);
		if (change === 'nonce') session.pending.nonce = hints.nonce.map(v => v ^ 1);
		if (change === 'revision') session.pending.revision++;
		if (change === 'uuid') session.pending.uuid = crypto.randomUUID();
		assert.equal(await commitReport(db, id, 1, report(), hints, session), 'stored');
		assert.equal(session.pending, undefined);
		assert.equal((await latest(id)).edge_at_ms, null);
	}
});

test('跨分钟仍按汇报秒判定间隔，非整分起报和非整分周期逐份保留', async () => {
	const id = await device();
	assert.equal(await commitReport(db, id, 1, report(47)), 'stored');
	assert.equal(await commitReport(db, id, 1, report(106)), 'interval');
	assert.equal(await commitReport(db, id, 1, report(107)), 'stored');
	assert.deepEqual((await history(id)).map(row => row.reported_at), [start + 47, start + 107]);

	const other = await device();
	const times = [47, 108, 198];
	for (const offset of times) {
		assert.equal(await commitReport(db, other, 1, report(offset)), 'stored');
	}
	assert.deepEqual((await history(other)).map(row => [row.reported_at, row.slot]),
		times.map(t => [start + t, Math.floor((start + t) / 60) % 43200]));
});

test('设备巡查周期独立设置，离线阈值严格晚于两倍期望周期，上报不改写配置', async () => {
	const id = await device();
	const other = await device();
	const intervals = uuid => db.prepare(`SELECT expected_report_interval_s, offline_after_periods
		FROM probe_devices WHERE device_uuid=?`).bind(uuid).first();
	const configure = (seconds, periods) => db.prepare(`UPDATE probe_devices
		SET expected_report_interval_s=?, offline_after_periods=? WHERE device_uuid=?`)
		.bind(seconds, periods, id).run();
	const defaults = { expected_report_interval_s: 300, offline_after_periods: 3 };
	assert.deepEqual(await intervals(id), defaults);
	for (const [seconds, periods] of [[59, 3], [60, 2], [60, 3.5], [60, null], [60, 150119987580]]) {
		await assert.rejects(configure(seconds, periods));
	}
	await configure(60, 5);
	await db.prepare('UPDATE probe_devices SET expected_report_interval_s=120 WHERE device_uuid=?')
		.bind(id).run();
	await commitReport(db, id, 1, report());
	assert.deepEqual(await intervals(id), { expected_report_interval_s: 120, offline_after_periods: 5 });
	assert.deepEqual(await intervals(other), defaults);
});

test('设备主表独立保留展示配置，禁用后旧连接和重传均不能写入', async () => {
	const id = await device();
	const config = () => db.prepare('SELECT * FROM probe_devices WHERE device_uuid=?').bind(id).first();
	const initial = await config();
	assert.equal(initial.enabled, 1);
	assert.equal(initial.visibility, 0);
	assert.equal(initial.permissions, 0);
	assert.equal(initial.name, null);
	assert.equal(initial.asset_metadata, null);
	for (const key of ['tags', 'whitelist', 'blacklist']) assert.equal(initial[key], '[]');
	for (const change of ["visibility=2", "name=' '", "permissions=4", "tags='{}'",
		"blacklist='null'", "whitelist='{}'", "asset_metadata='[]'"]) {
		await assert.rejects(db.prepare(`UPDATE probe_devices SET ${change} WHERE device_uuid=?`).bind(id).run());
	}
	await db.prepare(`UPDATE probe_devices SET name='test', visibility=2, permissions=1,
		whitelist='["cpu.used_pct"]', revision=revision+1 WHERE device_uuid=?`).bind(id).run();
	const saved = await config();
	const hints = await deviceHints(id);
	const session = {};
	assert.equal(await commitReport(db, id, 1, report(), hints, session), 'stored');
	assert.ok(session.last);
	assert.deepEqual(await config(), saved);
	const snapshot = await latest(id);
	assert.equal(await setDeviceEnabled(db, id, false), true);
	assert.equal((await config()).revision, saved.revision + 1);
	for (const offset of [0, 60]) {
		assert.equal(await commitReport(db, id, 1, report(offset), hints, session), 'unauthorized');
	}
	assert.deepEqual(await latest(id), snapshot);
	assert.equal((await history(id)).length, 1);
	await setDeviceEnabled(db, id, true);
	assert.equal(await commitReport(db, id, 1, report(60), hints, session), 'stored');
	assert.equal((await config()).whitelist, saved.whitelist);
	await deleteDevice(db, id);
	assert.equal(await config(), null);
	assert.equal(await commitReport(db, id, 1, report(120), hints, session), 'unauthorized');
});

test('登记凭证失败时设备和空快照一并回滚', async () => {
	const id = crypto.randomUUID();
	await db.prepare(`CREATE TRIGGER reject_registration BEFORE INSERT ON probe_credentials
		BEGIN SELECT RAISE(ABORT, 'test'); END`).run();
	try {
		await assert.rejects(registerDevice(db, id, randomKey(), master));
		assert.equal(await db.prepare('SELECT 1 FROM probe_devices WHERE device_uuid=?').bind(id).first(), null);
		assert.equal(await latest(id), null);
	} finally {
		await db.prepare('DROP TRIGGER reject_registration').run();
	}
});

test('分钟历史从 43199 回绕到 0，删除设备主行直接级联所有关联行', async () => {
	const id = await device();
	const boundary = 43200 * 60 * 600;
	for (const time of [boundary - 13, boundary + 47]) {
		await db.prepare(`INSERT INTO probe_history(device_uuid,slot,reported_at,status)
			VALUES (?,?,?,4)`).bind(id, Math.floor(time / 60) % 43200, time).run();
	}
	assert.deepEqual((await history(id)).map(row => row.slot), [43199, 0]);
	for (const slot of [43200, 1]) {
		await assert.rejects(db.prepare('UPDATE probe_history SET slot=? WHERE device_uuid=? AND slot=0')
			.bind(slot, id).run());
	}
	for (const table of ['probe_latest', 'probe_history', 'probe_credentials']) {
		const fk = await db.prepare(`PRAGMA foreign_key_list(${table})`).first();
		assert.equal(fk.table, 'probe_devices');
		assert.equal(fk.on_delete, 'CASCADE');
	}
	await deleteDevice(db, id);
	assert.equal((await history(id)).length, 0);
});

test('同一 WSS 连接按最新采集黑名单重算快照、摘要与历史，不能复用旧配置', async () => {
	const id = await device();
	const settings = { raw: null, store(raw) { settings.raw = raw; } };
	const hints = { ...await deviceHints(id), settings };
	const session = connection(id, hints, 8);
	session.peer = { uuid: id, nonce: hints.nonce, peer: { 'location.country': 'JP', 'location.city': 'Tokyo' } };
	const { values, revisions } = await readCategoryFresh(db, 'probe');
	const key = 'collection_blacklist';
	for (const invalid of [['cpu.arch'], ['unknown'], ['net.tx_total_bytes'], ['location.city', 'location.city'], 42]) {
		await assert.rejects(saveSetting(proxy.env, 'probe', key, invalid, 0), TypeError);
	}
	const categories = 'collection_categories';
	assert.deepEqual(values[categories], []);
	assert.deepEqual(values[key], []);
	for (const invalid of [['latency'], ['net', 'net'], ['cpu'], ['location.country'], 'platform']) {
		await assert.rejects(saveSetting(proxy.env, 'probe', categories, invalid, 0), TypeError);
	}
	assert.ok(await saveSetting(proxy.env, 'probe', categories, ['platform'], revisions[categories]));
	const fields = ['location.country', 'location.city', 'edge.rtt_ms'];
	assert.ok(await saveSetting(proxy.env, 'probe', 'summary_fields', fields, revisions.summary_fields));
	try {
		assert.equal(await commitReport(db, id, 1, report(), hints, session), 'stored');
		assert.deepEqual(JSON.parse((await latest(id)).summary), { ...session.peer.peer, 'edge.rtt_ms': 8 });
		assert.ok(await saveSetting(proxy.env, 'probe', key, fields.slice(1), revisions[key]));
		const previous = settings.raw;
		session.pending = connection(id, hints, 10, (start + 60) * 1000).pending;
		assert.equal(await commitReport(db, id, 1, report(60), hints, session), 'stored');
		assert.notEqual(settings.raw, previous);
		const row = await latest(id);
		assert.deepEqual(JSON.parse(row.platform), { 'location.country': 'JP' });
		assert.equal(row.summary, row.platform);
		assert.equal(row.edge_source, null);
		assert.equal(row.latency, null);
		const points = await history(id);
		assert.deepEqual(JSON.parse(points[0].latency), { e: 8 });
		assert.equal(points[1].latency, null);

		// 仅关闭大类也须使连接持有的旧配置失效。
		assert.ok(await saveSetting(proxy.env, 'probe', categories, [], revisions[categories] + 1));
		assert.equal(await commitReport(db, id, 1, report(120), hints, session), 'stored');
		const last = await latest(id);
		assert.equal(last.platform, null);
		assert.equal(last.summary, '{}');
	} finally {
		await saveSetting(proxy.env, 'probe', key, values[key], revisions[key] + 1);
		await saveSetting(proxy.env, 'probe', 'summary_fields', values.summary_fields, revisions.summary_fields + 1);
	}
});

test('三种延迟独立于采集大类，黑名单逐项排除且保留业务校验和正常 Agent 字段', async () => {
	const id = await device();
	const hints = await deviceHints(id);
	const key = 'collection_blacklist';
	const { values, revisions } = await readCategoryFresh(db, 'probe');
	const delays = { 'response_ms': 3, 'agent.heartbeat_rtt_ms': 4 };
	const send = offset => commitReport(db, id, 1, report(offset, { ...delays, 'net.rx_bytes_per_s': 5 }), hints);
	hints.postEdge = { at: start * 1000, source: 'post', rtt: 0 };
	assert.equal(await send(0), 'stored');
	assert.deepEqual(JSON.parse((await latest(id)).latency), { ...delays, 'edge.rtt_ms': 0 });
	assert.ok(await saveSetting(proxy.env, 'probe', key, ['response_ms'], revisions[key]));
	try {
		await assert.rejects(commitReport(db, id, 1, report(60, { response_ms: '-1' }), hints), InvalidReport);
		assert.equal(await send(60), 'stored');
		assert.deepEqual(JSON.parse((await latest(id)).latency), { 'agent.heartbeat_rtt_ms': 4, 'edge.rtt_ms': 0 });
		assert.ok(await saveSetting(proxy.env, 'probe', key, [...Object.keys(delays), 'edge.rtt_ms'], revisions[key] + 1));
		assert.equal(await send(120), 'stored');
		const last = await latest(id);
		assert.equal(last.latency, null);
		assert.deepEqual(JSON.parse(last.net), { 'net.rx_bytes_per_s': 5 });
		const points = await history(id);
		assert.deepEqual(JSON.parse(points[1].latency), { h: 4 });
		assert.equal(points[2].latency, null);
	} finally {
		await saveSetting(proxy.env, 'probe', key, values[key], revisions[key] + 2);
	}
});

test('主密钥拒绝非规范 Base64 填充位', async () => {
	const { masterKey } = await import('../src/lib/server/storage/devices.ts');
	const canonical = Buffer.alloc(32).toString('base64');
	assert.equal(masterKey({ PSK_MASTER_KEY_V1: canonical }, 1).length, 32);
	assert.throws(() => masterKey({ PSK_MASTER_KEY_V1: canonical.slice(0, -2) + 'B=' }, 1));
});

test('WSS 握手复用 probe 缓存，身份仍复核，过期策略暂存的观测不能绕过入库校验', async () => {
	const psk = randomKey();
	const id = await device(psk);
	const { binding, calls } = traceDatabase();
	const origin = 'https://board.test';
	const { ctx, flush, entries } = memoryCache(origin);
	const env = { DB: binding, PSK_MASTER_KEY_V1: Buffer.from(master.bytes).toString('base64') };
	const input = handshake(new Headers(client(id, psk).headers()), Date.now());
	async function connect() {
		const auth = await authenticate(env, ctx, input, 'upgrade', origin);
		const settings = await readProbeSettings(binding, auth.settings);
		await flush();
		return { auth, settings };
	}
	const { settings } = await connect();
	assert.deepEqual(calls.splice(0), ['state', 'settings']);
	assert.ok(entries.has(settingsKey));
	const key = 'collection_blacklist';
	const revision = settings.revisions[key];
	assert.ok(await saveSetting(proxy.env, 'probe', key, ['edge.rtt_ms'], revision));
	try {
		const stale = await connect();
		assert.deepEqual(calls.splice(0), ['state']);
		assert.equal(stale.settings.revisions[key], revision);
		const session = connection(id, stale.auth, 7);
		const hints = await authenticate(env, ctx, input, 'report', origin);
		assert.equal(await commitReport(binding, id, 1, report(), hints, session), 'stored');
		await flush();
		assert.deepEqual(calls.splice(0), ['state', 'batch', 'state', 'settings', 'batch']);
		assert.equal((await latest(id)).edge_at_ms, null);
		assert.equal((await history(id))[0].latency, null);
		assert.equal((await connect()).settings.revisions[key], revision + 1);
		assert.deepEqual(calls.splice(0), ['state']);
		entries.set(settingsKey, '{');
		await connect();
		assert.deepEqual(calls, ['state', 'settings']);
	} finally {
		await saveSetting(proxy.env, 'probe', key, settings.values[key], revision + 1);
	}
});
