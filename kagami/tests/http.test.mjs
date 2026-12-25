import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { getPlatformProxy } from 'wrangler';
import { client } from '../scripts/client.mjs';
import { probeRequest } from '../src/lib/server/protocol/router.ts';
import { receiveReport } from '../src/lib/server/protocol/report.ts';
import { recordEdge, registerDevice, rotateCredential } from '../src/lib/server/storage/index.ts';

let proxy, db;
const master = { version: 1, bytes: randomBytes(32) };
const ctx = { waitUntil() {} };
const media = 'application/octet-stream';
const now = () => Math.floor(Date.now() / 1000);
const json = (reported_at, data = []) => JSON.stringify({ version: 1, reported_at, status: 8, data });

before(async () => {
	proxy = await getPlatformProxy({ persist: false, remoteBindings: false });
	db = proxy.env.DB;
	const sql = await readFile(new URL('../migrations/0001_board.sql', import.meta.url), 'utf8');
	await db.batch(sql.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
});
after(async () => proxy?.dispose());

async function setup() {
	const uuid = randomUUID();
	const psk = randomBytes(32);
	await registerDevice(db, uuid, psk, master);
	const cache = new Map();
	const env = {
		DB: db, PROBE_PATH: '/test/' + randomUUID(), PSK_MASTER_KEY_V1: master.bytes.toString('base64'),
		CACHE: {
			async get(keys) { return new Map(keys.map(k => [k, cache.get(k) ?? null])); },
			async put(k, v) { cache.set(k, v); }
		}
	};
	const url = 'https://localhost' + env.PROBE_PATH + '/report';
	function post(body, { headers, target = url, method = 'POST', rtt } = {}) {
		const req = new Request(target, {
			method, body, duplex: 'half', headers: { 'Content-Type': media, ...headers }
		});
		Object.defineProperty(req, 'cf', { value: { clientTcpRtt: rtt } });
		return probeRequest(req, env, ctx);
	}
	const session = {};
	function wss(bytes) {
		return receiveReport(env, ctx, Uint8Array.from(bytes).buffer, Date.now(), { uuid, session });
	}
	const latest = () => db.prepare('SELECT * FROM probe_latest WHERE device_uuid=?').bind(uuid).first();
	return { ...client(uuid, psk), uuid, post, wss, latest, url, env, cache };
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
	const sameSlot = Math.floor(row.edge_at_ms / 300000) === Math.floor(s / 300);
	assert.deepEqual(JSON.parse(point.latency), sameSlot ? { e: 0 } : null);
	assert.equal(ack(await ackBytes(await post(packet(payload), { rtt: 7 })), s), 'ignored');
	await rejected(await post(packet(json(s + 59)), { rtt: 8 }), 429, 'interval');
	await rejected(await post(packet(json(s + 60)), { rtt: 9 }), 429, 'rate');
	const after = await latest();
	assert.equal(after.edge_at_ms, row.edge_at_ms);
	assert.equal(after.latency, row.latency);
	assert.equal(after.revision, row.revision + 2);
});

test('同包跨通道并发只累计一次，WSS 触发满额后 POST 使用同一 KV 直接拒绝', async () => {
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
	const key = randomBytes(32);
	await rotateCredential(db, uuid, 1, key, master);
	await rejected(await post(packet(json(s + 120))), 401);
	const fresh = client(uuid, key);
	assert.equal(fresh.ack(await ackBytes(await post(fresh.packet(json(s + 120)))), s + 120), 'stored');
	assert.equal(JSON.parse((await latest()).latency)['edge.rtt_ms'], 5);
});

test('慢 POST 用收齐时间验签，存储时保留请求期间更新的握手观测', async t => {
	const { post, uuid, latest, packet, ack } = await setup();
	let body;
	const stream = new ReadableStream({ start(c) { body = c; } });
	// 模拟提前 40 秒开始的请求。用请求开始时刻验签会错误地拒绝包头时间。
	const started = Date.now() - 40000;
	const clock = t.mock.method(Date, 'now', () => started);
	const pending = post(stream, { rtt: 100 });
	clock.mock.restore();
	const at = Date.now();
	assert.equal(await recordEdge(db, uuid, 1, { source: 'upgrade', at, rtt: 4 }), true);
	const s = now();
	body.enqueue(packet(json(s)));
	body.close();
	assert.equal(ack(await ackBytes(await pending), s), 'stored');
	const row = await latest();
	assert.ok(row.received_ms >= at);
	assert.equal(row.edge_source, 'upgrade');
	assert.equal(row.edge_at_ms, at);
	assert.deepEqual(JSON.parse(row.latency), { 'edge.rtt_ms': 4 });
});
