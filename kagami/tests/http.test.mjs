import { observePeer } from '../src/lib/server/ingest/observations.ts';
import { memoryCache } from './edge-cache.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { migrate } from './migrate.mjs';
import { getPlatformProxy } from 'wrangler';
import { client } from '../scripts/client.mjs';
import { probeRequest } from '../src/lib/server/protocol/router.ts';
import { receiveReport } from '../src/lib/server/protocol/report.ts';
import { registerDevice, rotateCredential, saveSetting, resetSetting } from '../src/lib/server/storage/index.ts';

let proxy, db;
const master = { version: 1, bytes: randomBytes(32) };
const media = 'application/octet-stream';
const now = () => Math.floor(Date.now() / 1000);
const json = (reported_at, data = []) => JSON.stringify({ version: 1, reported_at, status: 8, data });

before(async () => {
	proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: false, remoteBindings: false });
	db = proxy.env.DB;
	await migrate(db);
});
after(async () => proxy?.dispose());

async function setup() {
	const uuid = randomUUID();
	const psk = randomBytes(32);
	await registerDevice(db, uuid, psk, master);
	const { entries: cache, ctx, flush } = memoryCache('https://localhost');
	const env = {
		DB: db, PROBE_PATH: '/test/' + randomUUID(), PSK_MASTER_KEY_V1: master.bytes.toString('base64')
	};
	const url = 'https://localhost' + env.PROBE_PATH + '/report';
	function post(body, { headers, target = url, method = 'POST', rtt, cf } = {}) {
		const req = new Request(target, {
			method, body, duplex: 'half', headers: { 'Content-Type': media, ...headers }
		});
		Object.defineProperty(req, 'cf', { value: { clientTcpRtt: rtt, ...cf } });
		return probeRequest(req, env, ctx);
	}
	const session = {};
	async function wss(bytes) {
		const result = await receiveReport(env, ctx, Uint8Array.from(bytes).buffer, Date.now(), { uuid, session, origin: new URL(url).origin });
		await flush();
		return result;
	}
	const latest = () => db.prepare('SELECT * FROM probe_latest WHERE device_uuid=?').bind(uuid).first();
	return { ...client(uuid, psk), uuid, post, wss, session, latest, url, env, cache, ctx };
}

async function rejected(response, code, reason = null) {
	assert.equal(response.status, code);
	assert.equal(response.headers.get('cache-control'), 'no-store');
	assert.equal(response.headers.get('x-probe-error'), reason);
	assert.equal(response.headers.get('retry-after'), reason ? '60' : null);
	assert.equal((await response.arrayBuffer()).byteLength, 0);
}

async function ackBytes(response) {
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-type'), media);
	assert.equal(response.headers.get('cache-control'), 'no-store');
	return Buffer.from(await response.arrayBuffer());
}

test('POST 精确匹配 HTTPS 子路径，拒绝错误方法、编码、异常长度和分块溢出', async () => {
	const { url, post, latest } = await setup();
	for (const target of [url + '?v=1', url + '/', url + '/x', url.replace('https:', 'http:')]) {
		await rejected(await post(null, { target }), 404);
	}
	assert.equal(post(null, { target: 'https://localhost/' }), null);
	await rejected(await post(null, { method: 'GET' }), 405);
	for (const [headers, code] of [
		[{ Upgrade: 'websocket' }, 400], [{ 'Content-Type': 'application/json' }, 415],
		[{ 'Content-Type': media + '; charset=utf-8' }, 415],
		[{ 'Content-Encoding': 'gzip' }, 415], [{ 'Content-Length': 'invalid' }, 400],
		[{ 'Content-Length': '65537' }, 413], [{ 'Content-Length': '61' }, 400],
		[{ 'Content-Length': '59' }, 400]
	]) await rejected(await post(Buffer.alloc(60), { headers }), code);
	await rejected(await post(null), 400);
	await rejected(await post(Buffer.alloc(59)), 400);
	let cancelled = false;
	const stream = new ReadableStream({
		start(c) { c.enqueue(Buffer.alloc(65536)); c.enqueue(Buffer.alloc(1)); },
		cancel() { cancelled = true; }
	});
	await rejected(await post(stream), 413);
	assert.equal(cancelled, true);
	assert.equal((await latest()).t1, null);
});

test('POST 先验包头与签名再校验载荷，握手头不能代替签名，拒绝不占名额', async () => {
	const { post, packet, headers, latest, env } = await setup();
	const payload = json(now());
	const badMac = packet('invalid');
	badMac[badMac.length - 1] ^= 1;
	const wrongType = packet(payload);
	wrongType[1] = 0x81;
	await rejected(await post(payload.padEnd(70), { headers: headers() }), 400);
	await rejected(await post(wrongType), 400);
	await rejected(await post(badMac, { headers: headers() }), 401);
	await rejected(await post(packet(payload, now() - 31)), 401);
	await rejected(await post(packet(payload, now() + 60)), 401);
	await rejected(await post(packet('{"version":1}')), 400);
	await rejected(await post(packet(json(now(), [{ k: 'message', v: '<>' }]))), 400);
	assert.equal((await latest()).t1, null);
	env.DB = { prepare() { throw Error('模拟 D1 不可用'); } };
	await rejected(await post(packet(payload)), 503);
});

test('首次分块 POST 无需握手，可收满 65536 字节，只有 stored 能更新接入观测', async () => {
	const { post, packet, latest, ack, uuid } = await setup();
	const s = now() - 120;
	const payload = json(s, [{ k: 'edge.rtt_ms', v: '99' }]).padEnd(65536 - 58);
	const bytes = packet(payload, s + 110);
	const stream = new ReadableStream({
		start(c) { c.enqueue(bytes.subarray(0, 13)); c.enqueue(bytes.subarray(13)); c.close(); }
	});
	const first = await post(stream, { rtt: 0, headers: { 'X-Agent-UUID': randomUUID(), 'X-Timestamp': '1' } });
	assert.equal(ack(await ackBytes(first), s), 'stored');
	const row = await latest();
	assert.equal(row.edge_source, 'post');
	assert.ok(row.edge_at_ms <= row.received_ms);
	assert.deepEqual(JSON.parse(row.latency), { 'edge.rtt_ms': 0 });
	const point = await db.prepare('SELECT latency FROM probe_history WHERE device_uuid=?').bind(uuid).first();
	const sameSlot = Math.floor(row.edge_at_ms / 60000) === Math.floor(s / 60);
	assert.deepEqual(JSON.parse(point.latency), sameSlot ? { e: 0 } : null);
	assert.equal(ack(await ackBytes(await post(packet(payload), { rtt: 7 })), s), 'ignored');
	await rejected(await post(packet(json(s + 59)), { rtt: 8 }), 429, 'interval');
	await rejected(await post(packet(json(s + 60)), { rtt: 9 }), 429, 'rate');
	const after = await latest();
	assert.equal(after.edge_at_ms, row.edge_at_ms);
	assert.equal(after.latency, row.latency);
	assert.equal(after.revision, row.revision + 2);
});

test('同包跨通道并发只累计一次，WSS 触发满额后 POST 使用同一数据中心缓存 直接拒绝', async () => {
	const { wss, post, packet, latest, ack, env, uuid, cache } = await setup();
	const s = now() - 120;
	const bytes = packet(json(s, [
		{ k: 'net.window_start', v: String(s - 60) }, { k: 'net.tx_bytes', v: '100' }
	]));
	const [ws, response] = await Promise.all([wss(bytes), post(bytes)]);
	assert.deepEqual([ack(Buffer.from(ws), s), ack(await ackBytes(response), s)].sort(), ['ignored', 'stored']);
	assert.equal(Number((await latest()).tx_total_bytes), 100);
	assert.equal(ack(Buffer.from(await wss(bytes)), s), 'ignored');
	assert.ok(cache.has('probe:v1:rate:' + uuid));
	let reads = 0;
	env.DB = { prepare() { reads++; throw Error('不应访问 D1'); } };
	await rejected(await post(bytes), 429, 'rate');
	await rejected(await post(packet('{}')), 400);
	assert.equal(reads, 0);
});

test('POST 使用 WSS 缓存的凭证，密钥轮换后拒绝旧签名并接受新签名', async () => {
	const { uuid, post, wss, packet, ack, env, latest } = await setup();
	const s = now() - 120;
	assert.equal(ack(Buffer.from(await wss(packet(json(s)))), s), 'stored');
	let prepared = 0, batched = 0, batches = 0;
	env.DB = {
		prepare(sql) {
			prepared++;
			return db.prepare(sql);
		},
		batch(items) { batches++; batched += items.length; return db.batch(items); }
	};
	const stored = await post(packet(json(s + 60)), { rtt: 5 });
	assert.equal(ack(await ackBytes(stored), s + 60), 'stored');
	assert.equal(prepared - batched, 1);
	assert.equal(batches, 1);
	env.DB = db;
	const points = await db.prepare('SELECT reported_at FROM probe_history WHERE device_uuid=? ORDER BY reported_at')
		.bind(uuid).all();
	assert.deepEqual(points.results.map(row => row.reported_at), [s, s + 60]);
	const key = randomBytes(32);
	await rotateCredential(db, uuid, 1, key, master);
	await rejected(await post(packet(json(s + 120))), 401);
	const fresh = client(uuid, key);
	assert.equal(fresh.ack(await ackBytes(await post(fresh.packet(json(s + 120)))), s + 120), 'stored');
	assert.equal(JSON.parse((await latest()).latency)['edge.rtt_ms'], 5);
});

test('慢 POST 用收齐时间验签，存储时保留请求期间更新的握手观测', async t => {
	const { post, uuid, latest, packet, ack, wss, session } = await setup();
	let body;
	const stream = new ReadableStream({ start(c) { body = c; } });
	// 模拟提前 40 秒开始的请求。用请求开始时刻验签会错误地拒绝包头时间。
	const started = Date.now() - 40000;
	const clock = t.mock.method(Date, 'now', () => started);
	const pending = post(stream, { rtt: 100 });
	clock.mock.restore();
	const at = Date.now();
	const nonce = await db.prepare('SELECT nonce FROM probe_credentials WHERE device_uuid=?').bind(uuid).first('nonce');
	session.pending = { uuid, nonce: new Uint8Array(nonce), revision: 1, edge: { source: 'upgrade', at, rtt: 4 } };
	const s = now();
	assert.equal(ack(Buffer.from(await wss(packet(json(s - 60)))), s - 60), 'stored');
	body.enqueue(packet(json(s)));
	body.close();
	assert.equal(ack(await ackBytes(await pending), s), 'stored');
	const row = await latest();
	assert.ok(row.received_ms >= at);
	assert.equal(row.edge_source, 'upgrade');
	assert.equal(row.edge_at_ms, at);
	assert.deepEqual(JSON.parse(row.latency), { 'edge.rtt_ms': 4 });
});

test('精确匹配 Worker 可见的原始路径，拒绝转义、点段、空查询和大小写别名', async () => {
	const { env, url, ctx } = await setup();
	// 直接传入原文，避免 Node Request 构造时已折叠点段和反斜杠。
	const base = url.slice(0, -6);
	for (const suffix of [
		'%77%73', '%72%65%70%6f%72%74', '%2fws', '%5Creport', 'WS', 'Report', '/ws',
		'%2e/ws', 'a/%2E%2e/report', './report', 'a/../ws', '../report', 'a\\..\\ws', 'report?', 'ws#'
	]) {
		const headers = new Headers(suffix.endsWith('ws') ? { Upgrade: 'websocket' } : {});
		await rejected(await probeRequest({ url: base + suffix, headers }, env, ctx), 404);
	}
});

test('非法父路径关闭探针入口，告警不回显配置，普通页面仍可访问', async t => {
	const { env, url, ctx } = await setup();
	const warn = t.mock.method(console, 'warn', () => {});
	for (const suffix of ['.v1', '~', '/%2e', '//bad', '/x%2Fy']) {
		const config = { ...env, PROBE_PATH: env.PROBE_PATH + suffix };
		await rejected(probeRequest(new Request(url, { headers: { Upgrade: 'websocket' } }), config, ctx), 404);
		assert.equal(probeRequest(new Request('https://localhost/'), config, ctx), null);
	}
	assert.equal(warn.mock.callCount(), 1);
	assert.ok(!warn.mock.calls[0].arguments.join('').includes(env.PROBE_PATH));
});

test('POST 默认只补入延迟，启用大类后按字段排除，忽略伪造值并清空缺项', async () => {
	const { post, packet, ack, latest, env } = await setup();
	const s = now() - 120;
	const cf = { country: 'JP', region: 'Tokyo', city: 'Chiyoda', asn: 64500, asOrganization: 'Example', clientQuicRtt: 0 };
	const headers = { 'CF-Connecting-IP': '1.1.1.1', 'X-Forwarded-For': '192.0.2.2' };
	const data = ['location.country', 'network.asn', 'network.ipv4', 'network.ipv6'].map(k => ({ k, v: '<伪造>' }));
	const send = async (at, options) => assert.equal(ack(await ackBytes(await post(packet(json(at, data)), options)), at), 'stored');
	await send(s, { cf, headers });
	const first = await latest();
	assert.equal(first.platform, null);
	assert.deepEqual(JSON.parse(first.latency), { 'edge.rtt_ms': 0 });
	assert.equal(first.net, null);
	const key = 'collection_blacklist';
	assert.ok(await saveSetting(env, 'probe', key, ['location.city', 'network.asn', 'edge.rtt_ms'], 0));
	try {
		assert.ok(await saveSetting(env, 'probe', 'collection_categories', ['platform', 'net'], 0));
		await send(s + 60, { cf, headers, rtt: 7 });
		const second = await latest();
		assert.deepEqual(JSON.parse(second.net), { 'network.ipv4': '1.1.1.1' });
		assert.deepEqual(JSON.parse(second.platform), {
			'location.country': 'JP', 'location.region': 'Tokyo', 'network.as_name': 'Example'
		});
		assert.equal(second.latency, null);
		assert.equal(second.edge_at_ms, null);
		await send(s + 120, { cf: { country: 'XX', region: '<bad>', asOrganization: 'a\nb' },
			headers: { 'CF-Connecting-IP': '2606:4700:4700::1111' } });
		const last = await latest();
		assert.equal(last.platform, null);
		assert.deepEqual(JSON.parse(last.net), { 'network.ipv6': '2606:4700:4700::1111' });
	} finally {
		assert.ok(await resetSetting(env, 'probe', 'collection_categories', 1));
		assert.ok(await resetSetting(env, 'probe', key, 1));
	}
});

test('未启用的大类不读取请求属性，字段黑名单优先于已启用的大类', () => {
	const req = {
		cf: { clientTcpRtt: 2, country: 'JP', region: 'Tokyo', city: 'Chiyoda', asn: 64500, asOrganization: 'Example' },
		headers: { get() { assert.fail('未授权读取地址'); } }
	};
	const observe = (collection_categories, collection_blacklist = []) =>
		observePeer(req, { collection_categories, collection_blacklist });
	assert.deepEqual(observe(['platform']), { rtt: 2, peer: {
		'location.country': 'JP', 'location.region': 'Tokyo', 'location.city': 'Chiyoda',
		'network.asn': 64500, 'network.as_name': 'Example'
	} });
	Object.defineProperty(req.cf, 'city', { get() { assert.fail('未授权读取城市'); } });
	assert.equal(observe(['platform'], ['location.city']).peer['location.city'], undefined);
	assert.deepEqual(observe([]), { rtt: 2, peer: {} });
	req.headers.get = () => '1.1.1.1';
	assert.deepEqual(observe(['net']), { rtt: 2, peer: { 'network.ipv4': '1.1.1.1' } });
	assert.deepEqual(observe(['net'], ['network.ipv4', 'edge.rtt_ms']), { rtt: undefined, peer: {} });
});

test('公网观测排除文档、测试和协议保留地址', () => {
	const observe = ip => observePeer({ cf: {}, headers: { get: () => ip } },
		{ collection_categories: ['net'], collection_blacklist: [] }).peer;
	for (const ip of ['192.0.0.1', '192.0.2.1', '198.18.0.0', '198.19.255.255', '198.51.100.1',
		'203.0.113.1', '2001:db8::1', '2001:0DB8:0::1', '2001:2::1', '3fff::1', '3fff:fff::1']) {
		assert.deepEqual(observe(ip), {});
	}
	for (const ip of ['192.0.0.9', '192.0.0.10', '198.20.0.1', '3fff:1000::1', '2001:2:1::1']) {
		assert.deepEqual(Object.values(observe(ip)), [ip]);
	}
});
