import type { D1Database, DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';
import { consumePoints, inspectDevices, type InspectionInput } from './rolling.ts';
import type { Consumer, Declaration, QueueSnapshot } from './plan.ts';

type Result = {
	queue: QueueSnapshot; expired: number; save: (tx: DurableObjectTransaction) => Promise<void>;
};
type PeriodicModule = {
	declaration: Declaration; queueId: string;
	run: (db: D1Database, input: InspectionInput) => Promise<Result & {
		nextRequiredAt?: number | null; overflow: number;
	}>;
};
type QueueModule = Consumer & {
	release?: (snapshot: QueueSnapshot, now: number) => QueueSnapshot;
	consume: (db: D1Database, storage: DurableObjectStorage, now: number, pending: number, count: number) =>
		Promise<Result & { written: number }>;
};

const backfill = 'device.backfill';

/** 固定巡查每次扣 5 点，只发现待办，消费失败不影响下一期限。 */
export const periodic: PeriodicModule[] = [{
	declaration: { id: 'device.inspection', version: 1, interval: 1, cost: 5 },
	queueId: backfill, run: inspectDevices
}];

/** 补点启动 3 点，每开始 10 项再扣 2 点。空队列不会调用消费者。 */
export const consumers: QueueModule[] = [{
	id: backfill, priority: 3, cost: n => 3 + 2 * Math.ceil(n / 10), consume: consumePoints
}];
