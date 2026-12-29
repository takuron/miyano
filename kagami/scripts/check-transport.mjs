import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { masterKey } from '../src/lib/server/storage/devices.ts';
import { registerDevice, deleteDevice } from '../src/lib/server/storage/index.ts';
import { localClient, client as createClient } from './client.mjs';

const uuid = randomUUID();
const psk = randomBytes(32);
const client = createClient(uuid, psk, localClient().url, readFileSync('.local-debug/cert.pem'));
const timeout = () => ({ signal: AbortSignal.timeout(6000) });

async function rejectUpgrade(path, headers, expected) {
	const ws = client.connect(path, headers);
	const [, res] = await once(ws, 'unexpected-response', timeout());
	res.resume();
	ws.on('error', () => {});
	ws.terminate();
	assert.equal(res.statusCode, expected);
}

async function rejectMessage(data, code, reason = '') {
	const ws = client.connect();
	await once(ws, 'open', timeout());
	ws.send(data);
	const [actual, message] = await once(ws, 'close', timeout());
	assert.equal(actual, code);
	assert.equal(message.toString(), reason);
}

// 为每次联调使用独立设备，避免占用调试设备的配额。
async function check() {
	await rejectUpgrade(new URL('/ws', client.url), client.headers(), 404);
	await rejectUpgrade(client.url.href + '?a=1', client.headers(), 404);
	await rejectUpgrade(client.url.href + '/', client.headers(), 404);
	for (const suffix of ['%77%73', '%2Fws', '%5cws', 'WS', './/ws']) {
		await rejectUpgrade(new URL(suffix, client.url), client.headers(), 404);
	}
	await rejectUpgrade(client.url, client.headers(1), 401);
	await rejectUpgrade(client.url, {}, 401);
	await rejectUpgrade(client.url, { ...client.headers(), 'X-Signature': 'A'.repeat(43) }, 401);
	await rejectMessage('text', 1003);
	await rejectMessage(Buffer.alloc(59), 1002);
	await rejectMessage(Buffer.alloc(65537), 1009);
	const reported_at = Math.floor(Date.now() / 1000) - 120;
	const report = { version: 1, reported_at, status: 8, data: [] };
	const json = JSON.stringify(report);
	const changed = client.packet(json);
	changed[30] ^= 1;
	await rejectMessage(changed, 1008);
	const wrongDevice = client.packet(json);
	wrongDevice[2] ^= 1;
	await rejectMessage(wrongDevice, 1008);
	await rejectMessage(client.packet(json.replace('{', '{"status":4,')), 1007);
	await rejectMessage(client.packet(JSON.stringify({ ...report, data: [{ k: 'message', v: '<>' }] })), 1007);
	const ws = client.connect();
	await once(ws, 'open', timeout());
	// 建连和此前被拒绝的消息都不能提交接入观测或增加设备版本。
	const latest = await DB.prepare('SELECT revision, edge_at_ms FROM probe_latest WHERE device_uuid=?')
		.bind(uuid).first();
	assert.equal(latest.revision, 0);
	assert.equal(latest.edge_at_ms, null);
	const ping = Buffer.from('0000000000000001', 'hex');
	ws.ping(ping);
	assert.deepEqual((await once(ws, 'pong', timeout()))[0], ping);
	for (const status of ['stored', 'ignored']) {
		ws.send(client.packet(json));
		const [data, binary] = await once(ws, 'message', timeout());
		assert.equal(binary, true);
		assert.equal(client.ack(data, reported_at), status);
	}
	ws.close();
	await rejectMessage(client.packet(JSON.stringify({ ...report, reported_at: reported_at + 59 })), 1013, 'interval');
	await rejectMessage(client.packet(json), 1013, 'rate');
	console.log('本地 WSS 握手、Ping/Pong、验签、载荷拒绝、两种 ACK、跨连接限流均通过。');
}

async function checkChannels(first, master) {
	const id = randomUUID();
	const key = randomBytes(32);
	const agent = createClient(id, key, client.url, readFileSync('.local-debug/cert.pem'));
	const reported_at = Math.floor(Date.now() / 1000) - 120;
	const report = { version: 1, reported_at, status: 8, data: [] };
	const json = JSON.stringify(report);
	const postAck = async (signedAt) => {
		const res = await agent.post(agent.packet(json, signedAt));
		assert.equal(res.status, 200);
		return agent.ack(res.body, reported_at);
	};
	await registerDevice(DB, id, key, master);
	let ws;
	try {
		if (first === 'post') {
			const bad = agent.packet(json);
			bad[30] ^= 1;
			assert.equal((await agent.post(bad)).status, 401);
			assert.equal((await agent.post(Buffer.alloc(65537))).status, 413);
			assert.equal((await agent.post(agent.packet('{}'))).status, 400);
			assert.equal(await postAck(reported_at + 110), 'stored');
		}
		ws = agent.connect();
		await once(ws, 'open', timeout());
		const wsAck = async () => {
			ws.send(agent.packet(json, first === 'ws' ? reported_at + 110 : undefined));
			const [data, binary] = await once(ws, 'message', timeout());
			assert.equal(binary, true);
			return agent.ack(data, reported_at);
		};
		if (first === 'both') {
			const results = await Promise.all([wsAck(), postAck()]);
			assert.deepEqual(results.sort(), ['ignored', 'stored']);
		} else if (first === 'ws') {
			assert.equal(await wsAck(), 'stored');
			assert.equal(await postAck(), 'ignored');
		} else assert.equal(await wsAck(), 'ignored');
		for (const reason of ['interval', 'rate']) {
			const seconds = reported_at + (reason === 'interval' ? 59 : 60);
			const res = await agent.post(agent.packet(JSON.stringify({ ...report, reported_at: seconds })));
			assert.equal(res.status, 429);
			assert.equal(res.headers['retry-after'], '60');
			assert.equal(res.headers['x-probe-error'], reason);
		}
	} finally {
		ws?.terminate();
		await deleteDevice(DB, id);
	}
}

const proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: { path: '.local-debug/state/v3' }, remoteBindings: false });
const { DB, PSK_MASTER_KEY_V1 } = proxy.env;
try {
	const master = { version: 1, bytes: masterKey({ PSK_MASTER_KEY_V1 }, 1) };
	await registerDevice(DB, uuid, psk, master);
	try {
		await check();
		for (const first of ['post', 'ws', 'both']) await checkChannels(first, master);
		console.log('本地 HTTPS POST 首报、拒绝、双向重传、并发去重和跨通道限流均通过。');
	} finally {
		await deleteDevice(DB, uuid);
	}
} catch (error) {
	console.error('本地联调失败', error.code ?? error.name, error.actual, error.expected);
	process.exitCode = 1;
} finally {
	await proxy.dispose();
}
if (process.exitCode) process.exit(process.exitCode);
