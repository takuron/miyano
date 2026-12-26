import { test } from 'node:test';
import assert from 'node:assert/strict';
import { client } from '../scripts/client.mjs';
import { handshake, envelope, decodeReport, signAck, Rejected } from '../src/lib/server/protocol/packet.ts';
import { InvalidReport } from '../src/lib/server/ingest/fields.ts';

// 传输规范第 9 节的公开测试向量。仅使用测试密钥。
const uuid = '00112233-4455-4677-8899-aabbccddeeff';
const psk = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const agent = client(uuid, psk);
const seconds = 1700000000;
const json = '{"version":1,"status":8,"reported_at":1700000000,"data":[]}';
const key = await crypto.subtle.importKey('raw', psk, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const verify = input => crypto.subtle.verify('HMAC', key, input.tag, input.signed);
const packet = (payload = json, time = seconds) => Uint8Array.from(agent.packet(payload, time)).buffer;

test('v1 握手、两次 Report 和两种 ACK 匹配传输向量', async () => {
	const headers = new Headers(agent.headers(seconds));
	assert.equal(headers.get('X-Signature'), 'yKKRlc_537eMWaY4lRuDFQdRo9C2ExciFsIe3Wz1WgA');
	assert.ok(await verify(handshake(headers, seconds * 1000)));
	for (const [time, status, length, reportTag, ackTag] of [
		[seconds, 'stored', 102, '76a1f5e9b709ebc4254f6385db2d85bd087cee89650bb3b82e0c922453f2fab8',
			'4b4a6bc865dec27dcd1d781464adfcede1565c2a96bf5f5c2aa6bd2fd09785d6'],
		[seconds + 30, 'ignored', 103, '610b180e9d6a70d98afcb036dc734b3b93f3163530d991426ade116766e67fa3',
			'32457d01eca76fe8729a90848833da4d746fc2e9e26ba8fca08ab4045dd532ea']
	]) {
		const raw = packet(json, time);
		assert.equal(raw.byteLength, 117);
		const message = envelope(raw, uuid, time * 1000);
		assert.equal(Buffer.from(message.tag).toString('hex'), reportTag);
		assert.ok(await verify(message));
		assert.equal(decodeReport(message).reported_at, seconds);
		const ack = Buffer.from(await signAck(key, uuid, seconds, status, time));
		assert.equal(ack.length, length);
		assert.equal(ack.subarray(-32).toString('hex'), ackTag);
		assert.equal(agent.ack(ack, seconds, time), status);
	}
});

test('时间窗含两端，拒绝合并头、跨设备、方向、超长和篡改', async () => {
	for (const delta of [-31, -30, 5, 6]) {
		const operations = [
			() => handshake(new Headers(agent.headers(seconds + delta)), seconds * 1000),
			() => envelope(packet(json, seconds + delta), uuid, seconds * 1000)
		];
		for (const operation of operations) {
			if (delta === -31 || delta === 6) assert.throws(operation, { code: 1008 });
			else assert.ok(await verify(operation()));
		}
	}
	const headers = new Headers(agent.headers(seconds));
	headers.append('X-Timestamp', String(seconds));
	assert.throws(() => handshake(headers, seconds * 1000), Rejected);
	const raw = packet();
	const read = () => envelope(raw, uuid, seconds * 1000);
	const bytes = new Uint8Array(raw);
	bytes[30] ^= 1;
	assert.equal(await verify(read()), false);
	bytes[2] ^= 1;
	assert.throws(read, { code: 1008 });
	bytes[1] = 0x81;
	assert.throws(read, { code: 1002 });
	assert.throws(() => envelope(new ArrayBuffer(65537), uuid, 0), { code: 1009 });
});

test('严格解析 UTF-8、重复成员、整数和时间边界，允许值内的引号与冒号', () => {
	const parse = data => decodeReport(envelope(packet(data), uuid, seconds * 1000));
	for (const raw of [
		'\ufeff' + json, Buffer.from([0xc3, 0x28]), json + json, json.replace('1700000000', '1700000001'),
		json.replace('1,', '1.0,'), json.replace('1700000000', '17e8'), json.replace('8', '8E0'),
		json.replace('8', '8.0000000000000001'), json.replace('{', '{"st\\u0061tus":4,'),
		json.replace('[]', '[{"k":"x","v":"1","\\u0076":"2"}]'),
		json.replace('[]', '[{"k":"x","v":"\\udfff"}]'), json.replace('[]', 'null')
	]) assert.throws(() => parse(raw), InvalidReport);
	const data = [{ k: 'message', v: '说明 "a:b" {}' }];
	assert.deepEqual(parse(JSON.stringify({ ...JSON.parse(json), data })).data, data);
});

test('满长报告中的连续转义、冒号及指数文本不干扰封装检查', () => {
	const data = [{ k: 'unknown', v: '\\":.eE\\'.repeat(6500) }];
	const raw = JSON.stringify({ ...JSON.parse(json), data }).padEnd(65536 - 58);
	const bytes = packet(raw);
	assert.equal(bytes.byteLength, 65536);
	assert.deepEqual(decodeReport(envelope(bytes, uuid, seconds * 1000)).data, data);
});
