import type { D1Database, DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';
import { consumePoints, inspectDevices } from './rolling.ts';
import type { Consumer, Declaration, QueueSnapshot } from './plan.ts';
import { httpModules } from './http-checks.ts';

/** 模块本轮的时间与队列信息。tick 为毫秒，dirty 仅含本模块变更，null 要求完整复核。 */
export type InspectionInput = {
	storage: DurableObjectStorage; now: number; tick: number; round: number;
	checked: number; pending: number; dirty: string[] | null;
};

type Result = {
	queue: QueueSnapshot; expired: number; save: (tx: DurableObjectTransaction) => Promise<void>;
};
type PeriodicModule = {
	declaration: Declaration; queueId: string; header?: string;
	run: (db: D1Database, input: InspectionInput) => Promise<Result & {
		nextRequiredAt?: number | null; overflow: number;
	}>;
};
type QueueModule = Consumer & {
	release?: (snapshot: QueueSnapshot, now: number) => QueueSnapshot;
	consume: (db: D1Database, storage: DurableObjectStorage, now: number, pending: number, count: number, tick: number, leaseUntil: number) =>
		Promise<Result & { written: number }>;
};

const backfill = 'device.backfill';

/** 固定巡查每次扣 5 点，只发现待办，消费失败不影响下一期限。 */
export const periodic: PeriodicModule[] = [{
	declaration: { id: 'device.inspection', version: 1, interval: 1, cost: 5 },
	queueId: backfill, header: 'X-Inspection-Device', run: inspectDevices
}];

/** 补点启动 3 点，每开始 10 项再扣 2 点。空队列不会调用消费者。 */
export const consumers: QueueModule[] = [{
	id: backfill, priority: 3, cost: n => 3 + 2 * Math.ceil(n / 10), consume: consumePoints
}];

/** 每个 DO 单独构建注册表，避免共享 HTTP 目标的相位和队列。 */
export function createModules(env: App.WorkerEnv): { periodic: PeriodicModule[]; consumers: QueueModule[] } {
	const http = httpModules(env.HTTP_CHECK_ALLOWED_URLS ?? '[]');
	return { periodic: [...periodic, ...http.periodic], consumers: [...consumers, ...http.consumers] };
}
