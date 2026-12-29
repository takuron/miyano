import type { D1Database } from '@cloudflare/workers-types';
import { inspectDevices, type InspectionInput } from './rolling.ts';
import type { Declaration } from './plan.ts';

type Module = {
	declare: () => Declaration[];
	run: (db: D1Database, task: Declaration, input: InspectionInput) => Promise<{
		more: boolean;
		inspection?: Awaited<ReturnType<typeof inspectDevices>>;
	}>;
};

/** 唯一的任务来源。HTTP 探测和通知派发预留，未实现前不注册、不占预算。 */
export const modules = new Map<string, Module>([
	['device.inspection', {
		declare: () => [{
			id: 'system:device-inspection', type: 'device.inspection', version: 2,
			interval: 1, priority: 12, cost: 40
		}],
		async run(db, _task, input) {
			const inspection = await inspectDevices(db, input);
			return { more: inspection.more, inspection };
		}
	}]
]);
