import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import WebSocket from 'ws';

export function localClient() {
	const { base_url, device_uuid, psk_base64 } = JSON.parse(readFileSync('.local-debug/agent.json', 'utf8'));
	const url = new URL('ws', base_url);
	if (url.origin !== 'https://127.0.0.1:8787') throw Error('仅允许本机调试');
	url.protocol = 'wss:';
	const ca = readFileSync('.local-debug/cert.pem');
	return client(device_uuid, Buffer.from(psk_base64, 'base64'), url, ca);
}

export function client(uuid, psk, url, ca) {
	const id = Buffer.from(uuid.replaceAll('-', ''), 'hex');
	const now = () => Math.floor(Date.now() / 1000);
	function identity(seconds) {
		const data = Buffer.alloc(24);
		id.copy(data);
		data.writeBigUInt64BE(BigInt(seconds), 16);
		return data;
	}
	function tag(context, data) {
		return createHmac('sha256', psk).update('probe/v1/' + context).update(data).digest();
	}
	function headers(seconds = now()) {
		return {
			'X-Agent-UUID': uuid, 'X-Timestamp': String(seconds),
			'X-Signature': tag('ws-upgrade', identity(seconds)).toString('base64url')
		};
	}
	function connect(path = url, auth = headers()) {
		return new WebSocket(path, { headers: auth, ca, perMessageDeflate: false, handshakeTimeout: 5000 });
	}
	// 使用与 WSS 相同的本地证书，禁止自动重定向和无界响应。
	function post(bytes) {
		const target = new URL('report', url);
		target.protocol = 'https:';
		return new Promise((resolve, reject) => {
			const req = request(target, {
				method: 'POST', ca, signal: AbortSignal.timeout(15000),
				headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length }
			}, res => {
				const chunks = [];
				let length = 0;
				res.on('data', chunk => {
					length += chunk.length;
					if (length > 65536) res.destroy(Error('响应过长'));
					else chunks.push(chunk);
				});
				res.on('error', reject);
				res.on('end', () => {
					const { statusCode: status, headers } = res;
					if (headers['cache-control'] !== 'no-store' || headers['content-encoding'] ||
						(status === 200 ? headers['content-type'] !== 'application/octet-stream' : length !== 0)) {
						return reject(Error('无效的 POST 响应'));
					}
					resolve({ status, headers, body: Buffer.concat(chunks) });
				});
			});
			req.on('error', reject);
			req.end(bytes);
		});
	}
	function packet(payload, seconds = now()) {
		const bytes = Buffer.concat([Buffer.from([1, 1]), identity(seconds), Buffer.from(payload)]);
		return Buffer.concat([bytes, tag('agent-report', bytes)]);
	}
	function ack(bytes, reportedAt, time = now()) {
		const signed = bytes.subarray(0, -32);
		if (bytes.length < 60 || bytes.length > 65536 || signed.readUInt16BE(0) !== 0x181 ||
			!id.equals(signed.subarray(2, 18)) ||
			!timingSafeEqual(tag('board-ack', signed), bytes.subarray(-32))) throw Error('ACK 验签失败');
		const seconds = Number(signed.readBigUInt64BE(18));
		const value = JSON.parse(signed.subarray(26).toString());
		if (seconds < time - 30 || seconds > time + 5 || value.reported_at !== reportedAt ||
			!['stored', 'ignored'].includes(value.status)) throw Error('ACK 不匹配');
		return value.status;
	}
	return { connect, headers, packet, post, ack, url };
}
