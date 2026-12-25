import type * as CF from '@cloudflare/workers-types';
import { authenticate } from './auth.ts';
import { decodeReport, envelope, handshake, Rejected, signAck } from './packet.ts';
import { commitReport, InvalidReport, recordEdge, type ReportSession } from '../storage/index.ts';

declare const WebSocketPair: typeof CF.WebSocketPair;
declare const Response: typeof CF.Response;

function reject(status: number) {
	return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
}

function listen(socket: CF.WebSocket, uuid: string, env: App.Platform['env'], ctx: CF.ExecutionContext) {
	const session: ReportSession = {};
	let pending = false;
	socket.binaryType = 'arraybuffer';
	socket.accept();
	socket.addEventListener('message', async ({ data }) => {
		const receivedMs = Date.now();
		if (socket.readyState !== 1) return;
		if (pending) return socket.close(1013, 'rate');
		if (!(data instanceof ArrayBuffer)) return socket.close(1003);
		pending = true;
		try {
			const packet = envelope(data, uuid, receivedMs);
			let auth = await authenticate(env, ctx, packet, 'report');
			const report = decodeReport(packet);
			let decision = await commitReport(env.DB, uuid, auth.revision, report, auth, session);
			// 可能仅重新封装了相同 PSK，绕过旧缓存重新验签一次。未获授权的尝试未扣配额。
			if (decision === 'unauthorized') {
				auth = await authenticate(env, ctx, packet, 'refresh');
				decision = await commitReport(env.DB, uuid, auth.revision, report, auth, session);
			}
			if (socket.readyState !== 1) return;
			if (decision === 'unauthorized') return socket.close(1008);
			if (decision !== 'stored' && decision !== 'ignored') return socket.close(1013, decision);
			const ack = await signAck(auth.hmac, uuid, report.reported_at, decision);
			if (socket.readyState === 1) socket.send(ack);
		} catch (error) {
			if (socket.readyState !== 1) return;
			if (error instanceof InvalidReport) socket.close(1007);
			else if (error instanceof Rejected) socket.close(error.code);
			else socket.close(1013, 'busy');
		} finally {
			pending = false;
		}
	});
}

async function upgrade(request: CF.Request, env: App.Platform['env'], ctx: CF.ExecutionContext) {
	const receivedMs = Date.now();
	const headers = request.headers;
	if (request.method !== 'GET') return reject(405);
	if (headers.get('Upgrade')?.toLowerCase() !== 'websocket') return reject(426);
	if (!headers.get('Connection')?.split(',').some(s => s.trim().toLowerCase() === 'upgrade') ||
		headers.get('Sec-WebSocket-Version') !== '13' || !/^[A-Za-z0-9+/]{21}[AQgw]==$/.test(headers.get('Sec-WebSocket-Key') ?? '')) return reject(426);
	if (request.body || headers.has('Sec-WebSocket-Protocol') || headers.has('Sec-WebSocket-Extensions')) {
		return reject(400);
	}
	try {
		const input = handshake(headers, receivedMs);
		const key = await authenticate(env, ctx, input, 'upgrade');
		const rtt = request.cf?.clientTcpRtt;
		if (typeof rtt === 'number' && Number.isFinite(rtt) && rtt >= 0) {
			await recordEdge(env.DB, input.uuid, key.revision, { at: receivedMs, source: 'upgrade', rtt });
		}
		const pair = new WebSocketPair();
		listen(pair[1], input.uuid, env, ctx);
		return new Response(null, { status: 101, webSocket: pair[0] });
	} catch (error) {
		return reject(error instanceof Rejected ? 401 : 503);
	}
}

/** 只接受精确的 TLS 探针路径。返回 null 时由现有 SvelteKit 应用处理普通请求。 */
export function probeRequest(request: CF.Request, env: App.Platform['env'], ctx: CF.ExecutionContext) {
	const url = new URL(request.url);
	const path = env.PROBE_PATH;
	const base = path && /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(path)
		? path.replace(/\/?$/, '/') : null;
	if (base && url.pathname === base + 'ws' && url.protocol === 'https:' &&
		!request.url.includes('?') && !request.url.includes('#')) return upgrade(request, env, ctx);
	if (request.headers.has('Upgrade') || (base && url.pathname.startsWith(base))) return reject(404);
	return null;
}
