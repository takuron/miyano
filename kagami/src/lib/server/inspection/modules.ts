import { dispatchNotifications, sendSnapshot } from '../notification/queue.ts';
import type { D1Database, DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';
import { consumePoints, createDeviceInspection } from './rolling.ts';
import type { Consumer, Declaration, QueueSnapshot } from './plan.ts';
import { httpModules } from './http-checks.ts';

/** 模块本轮的时间与队列信息。tick 为毫秒，dirty 仅含本模块变更，null 要求完整复核。 */
export type InspectionInput = {
	storage: DurableObjectStorage; now: number; tick: number; round: number;
	checked: number; pending: number; dirty: string[] | null;
};

/** 租约内保存可重放的消费进度，写入函数仅执行 DO 事务操作。 */
export type ExecutionContext = {
	until: number;
	checkpoint: (write: (tx: DurableObjectTransaction) => Promise<void>) => Promise<void>;
};

/** 事务保存函数可返回一个仅在提交后同步执行的内存更新。 */
export type Commit = (tx: DurableObjectTransaction) => Promise<void | (() => void)>;

type Result = {
	queue: QueueSnapshot; expired: number; save: Commit;
};
type PeriodicModule = {
	declaration: Declaration; queueId: string; header?: string;
	run: (db: D1Database, input: InspectionInput) => Promise<Result & {
		nextRequiredAt?: number | null; overflow: number;
	}>;
};
type QueueModule = Consumer & {
	release?: (snapshot: QueueSnapshot, now: number) => QueueSnapshot;
	consume: (db: D1Database, storage: DurableObjectStorage, now: number, pending: number, count: number, tick: number, execution: ExecutionContext) =>
		Promise<Result & { written: number; events?: boolean; processed?: number; deferred?: number; leaseDeferred?: number }>;
};

/** 通知队列与两类探测共用调度预算。 */
export const sendId = 'notification.send';

function notificationModule(env: App.WorkerEnv): QueueModule {
	return {
		id: sendId, priority: 2, cost: n => 8 * n,
		release: q => ({ ...q, ready: 1, oldestReadyAt: q.nextReadyAt, nextReadyAt: null }),
		async consume(db, _storage, _now, _pending, count, _tick, execution) {
			if (!env.NOTIFICATION_MASTER_KEY_V1) return {
				queue: { pending: 0, ready: 0, oldestReadyAt: null, nextReadyAt: null },
				written: 0, processed: 0, expired: 0, save: async () => {}
			};
			const processed = await dispatchNotifications(env, count, execution.until);
			return { queue: await sendSnapshot(db, Date.now()), written: processed, processed,
				expired: 0, save: async () => {} };
		}
	};
}

const backfill = 'device.backfill';

/** 固定巡查每次扣 5 点，只发现待办，消费失败不影响下一期限。 */
function deviceModule(): PeriodicModule {
	return {
		declaration: { id: 'device.inspection', version: 2, interval: 1, cost: 5 },
		queueId: backfill, header: 'X-Inspection-Device', run: createDeviceInspection()
	};
}

/** 补点启动 3 点，每开始 10 项再扣 2 点。空队列不会调用消费者。 */
export const consumers: QueueModule[] = [{
	id: backfill, priority: 3, cost: n => 3 + 2 * Math.ceil(n / 10), consume: consumePoints
}];

/** 每个 DO 单独构建注册表，隔离设备和 HTTP 时钟页。 */
export function createModules(env: App.WorkerEnv): { periodic: PeriodicModule[]; consumers: QueueModule[] } {
	const http = httpModules(env.HTTP_CHECK_ALLOWED_URLS ?? '[]');
	return { periodic: [deviceModule(), ...http.periodic], consumers: [...consumers, ...http.consumers, notificationModule(env)] };
}
