import { observePeer } from '../ingest/observations.ts';
import type * as CF from '@cloudflare/workers-types';
import { maxPacketBytes, minPacketBytes } from './packet.ts';
import { receiveReport } from './report.ts';

declare const Response: typeof CF.Response;

function reject(status: number, headers: Record<string, string> = {}) {
	return new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

// 无长度头的分块请求也受同一上限约束，超限时停止读取。
async function readPacket(request: CF.Request) {
	const length = request.headers.get('Content-Length');
	if (length !== null && !/^\d+$/.test(length)) return 400;
	const capacity = length === null ? maxPacketBytes : Number(length);
	if (capacity > maxPacketBytes) return 413;
	if (capacity < minPacketBytes || !request.body) return 400;
	const bytes = new Uint8Array(capacity);
	let used = 0;
	const reader = request.body.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			used += value.byteLength;
			if (used > capacity) {
				void reader.cancel().catch(() => {});
				return used > maxPacketBytes ? 413 : 400;
			}
			bytes.set(value, used - value.byteLength);
		}
	} catch {
		return 400;
	} finally {
		reader.releaseLock();
	}
	if (used < minPacketBytes || (length !== null && used !== capacity)) return 400;
	return used === capacity ? bytes.buffer : bytes.buffer.slice(0, used);
}

/** 接收单个 HTTPS Report，身份完全取自包内。只有已提交的结果才返回二进制 ACK。 */
export async function postReport(request: CF.Request, env: App.WorkerEnv, ctx: CF.ExecutionContext) {
	const at = Date.now();
	if (request.method !== 'POST') return reject(405, { Allow: 'POST' });
	if (request.headers.has('Upgrade')) return reject(400);
	if (request.headers.get('Content-Type')?.toLowerCase() !== 'application/octet-stream' ||
		(request.headers.get('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity') return reject(415);

	const packet = await readPacket(request);
	const receivedMs = Date.now();
	if (typeof packet === 'number') return reject(packet);
	const result = await receiveReport(env, ctx, packet, receivedMs, {
		origin: new URL(request.url).origin,
		observe: settings => {
			const { peer, rtt } = observePeer(request, settings);
			return { peer, edge: rtt !== undefined ? { at, rtt, source: 'post' } : undefined };
		}
	});
	if (result instanceof Uint8Array) {
		return new Response(result, {
			headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' },
			encodeBody: 'manual'
		});
	}
	switch (result) {
		case 'rate':
		case 'interval':
			return reject(429, { 'Retry-After': '60', 'X-Probe-Error': result });
		case 'unauthorized': return reject(401);
		case 'oversize': return reject(413);
		case 'busy': return reject(503);
		default: return reject(400);
	}
}
