import { schedulerRequest } from '../inspection/client.ts';
import type { ReportHints } from '../storage/reports.ts';
import type { ExecutionContext } from '@cloudflare/workers-types';
import { commitReport, InvalidReport, type ReportSession } from '../storage/index.ts';
import { authenticate } from './auth.ts';
import { decodeReport, envelope, Rejected, signAck } from './packet.ts';

type Channel =
	| { uuid: string; session: ReportSession; observe?: never }
	| { uuid?: never; session?: never; observe: ReportHints['observe'] };

/**
 * 两种通道共用原始字节验签、报告校验、原子裁决和 ACK 签发。
 * @param receivedMs 收齐完整二进制包的 Unix 毫秒，凭证回源时不得重取
 * @returns 已签名的 ACK 字节或可由通道映射的失败原因
 */
export async function receiveReport(
	env: App.WorkerEnv, ctx: ExecutionContext, data: ArrayBuffer, receivedMs: number, channel: Channel & { origin: string }
) {
	try {
		const packet = envelope(data, channel.uuid, receivedMs);
		let auth = await authenticate(env, ctx, packet, 'report', channel.origin);
		const report = decodeReport(packet);
		const submit = () => commitReport(env.DB, packet.uuid, auth.revision, report,
			{ ...auth, observe: channel.observe, onEvent: () => {
				if (env.SCHEDULER && env.NOTIFICATION_MASTER_KEY_V1) {
					ctx.waitUntil(schedulerRequest(env, 'events').catch(() => {}));
				}
			} }, channel.session);
		let decision = await submit();
		// 凭证可能仅重新封装。首次身份不匹配时未占配额，允许回源重验同一个包。
		if (decision === 'unauthorized') {
			auth = await authenticate(env, ctx, packet, 'refresh', channel.origin);
			decision = await submit();
		}
		if (decision !== 'stored' && decision !== 'ignored') return decision;
		return await signAck(auth.hmac, packet.uuid, report.reported_at, decision);
	} catch (error) {
		if (error instanceof InvalidReport) return 'invalid';
		if (error instanceof Rejected) {
			if (error.code === 1008) return 'unauthorized';
			if (error.code === 1009) return 'oversize';
			return 'protocol';
		}
		return 'busy';
	}
}
