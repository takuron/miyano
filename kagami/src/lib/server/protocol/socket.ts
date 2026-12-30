import { observePeer } from '../ingest/observations.ts';
import type * as CF from '@cloudflare/workers-types';
import { authenticate } from './auth.ts';
import { handshake, Rejected } from './packet.ts';
import { receiveReport } from './report.ts';
import { readProbeSettings } from '../storage/settings.ts';
import type { ReportSession } from '../storage/index.ts';

declare const WebSocketPair: typeof CF.WebSocketPair;
declare const Response: typeof CF.Response;

function reject(status: number) {
	return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
}

function listen(
	socket: CF.WebSocket, uuid: string, session: ReportSession, origin: string, env: App.WorkerEnv, ctx: CF.ExecutionContext
) {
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
			const result = await receiveReport(env, ctx, data, receivedMs, { uuid, session, origin });
			if (socket.readyState !== 1) return;
			if (result instanceof Uint8Array) socket.send(result);
			else if (result === 'unauthorized') socket.close(1008);
			else if (result === 'protocol') socket.close(1002);
			else if (result === 'oversize') socket.close(1009);
			else if (result === 'invalid') socket.close(1007);
			else socket.close(1013, result);
		} catch {
			if (socket.readyState === 1) socket.close(1013, 'busy');
		} finally {
			pending = false;
		}
	});
}

/** 校验握手和设备凭证，为每条通过认证的连接独立创建会话。 */
export async function upgrade(request: CF.Request, env: App.WorkerEnv, ctx: CF.ExecutionContext) {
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
		const origin = new URL(request.url).origin;
		const key = await authenticate(env, ctx, input, 'upgrade', origin);
		const session: ReportSession = {};
		// 握手按本地缓存暂存属性。缓存可能滞后，提交时必须按 D1 当前版本再次过滤。
		const settings = await readProbeSettings(env.DB, key.settings);
		const { peer, rtt } = observePeer(request, settings.values);
		session.peer = { uuid: input.uuid, nonce: key.nonce, peer };
		if (rtt !== undefined) {
			session.pending = {
				uuid: input.uuid, revision: key.revision, nonce: key.nonce,
				edge: { at: receivedMs, source: 'upgrade', rtt }
			};
		}
		const pair = new WebSocketPair();
		listen(pair[1], input.uuid, session, origin, env, ctx);
		return new Response(null, { status: 101, webSocket: pair[0] });
	} catch (error) {
		return reject(error instanceof Rejected ? 401 : 503);
	}
}
