import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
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

const proxy = await getPlatformProxy({ persist: { path: '.local-debug/state/v3' }, remoteBindings: false });
const { DB, PSK_MASTER_KEY_V1 } = proxy.env;
try {
	await registerDevice(DB, uuid, psk, { version: 1, bytes: Buffer.from(PSK_MASTER_KEY_V1, 'base64') });
	try {
		await check();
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
