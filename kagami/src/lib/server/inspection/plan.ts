/** 队列正文与摘要不一致，要求调度器提前唤醒所属生产者修复。 */
export class QueueRecovery extends Error {}

/** 固定任务的周期以 T 为单位，成本为每次执行的资源点。 */
export type Declaration = { id: string; interval: number; cost: number; version: number };

/** 下一次必要执行的 UTC 毫秒时间。null 表示等待外部提醒。 */
export type Task = Declaration & { due: number | null; retryAt: number; failures: number };

/** 只暴露队列摘要。时间为 UTC 毫秒，未放行的待办不参与本轮分配。 */
export type QueueSnapshot = {
	pending: number; ready: number; oldestReadyAt: number | null; nextReadyAt: number | null;
	/** 到达放行时刻时可参与分配的项数，兼容未提供此字段的旧摘要。 */
	nextReadyCount?: number;
};

/** 同一快照下成本单调不减，可选的反向换算须返回预算内最大可消费量。 */
export type Consumer = {
	id: string; priority: number; cost: (count: number) => number;
	capacity?: (credits: number, ready: number) => number;
};

/** 固定任务和消费者共享每个时间格的全部资源点。 */
export const budget = 100;

/** 同步固定声明，保留原期限和退避。重新配置或提醒可提前结束休眠。 */
export function reconcile(previous: Task[], declarations: Declaration[], tick: number, now: number, refresh = false) {
	const old = new Map(previous.map(t => [t.id, t]));
	const ids = new Set<string>();
	const first = (Math.floor(now / tick) + 1) * tick;
	return declarations.map(d => {
		if (ids.has(d.id) || !Number.isSafeInteger(d.interval) || d.interval < 1 ||
			!Number.isSafeInteger(now + tick * d.interval) || !Number.isSafeInteger(d.cost) ||
			d.cost < 1 || d.cost > budget) throw new Error('无效的固定任务声明');
		ids.add(d.id);
		const prior = old.get(d.id);
		if (!prior) return { ...d, due: first, failures: 0, retryAt: 0 };
		const changed = refresh || prior.version !== d.version || prior.interval !== d.interval;
		return { ...prior, ...d, due: changed ? Math.min(first, prior.due ?? Infinity) : prior.due };
	});
}

/** 沿原相位推进，跳过业务模块已确认无需执行的时间格。 */
export function advance(task: Task, now: number, tick: number, required?: number | null) {
	if (required === null || task.due === null) return null;
	const period = task.interval * tick;
	const rounds = Math.ceil((Math.max(now + 1, required ?? 0) - task.due) / period);
	const due = task.due + rounds * period;
	if (!Number.isSafeInteger(due)) throw new RangeError('无效的下次巡查期限');
	return due;
}

/** 按原到期时间先安排固定任务，未能安排的保留原期限。 */
export function select(tasks: Task[], now: number) {
	const ready = tasks.filter(t => t.due !== null && Math.max(t.due, t.retryAt) <= now)
		.sort((a, b) => a.due! - b.due! || a.id.localeCompare(b.id));
	let left = budget;
	const chosen = ready.filter(task => {
		if (task.cost > left) return false;
		left -= task.cost;
		return true;
	});
	return { chosen, deferred: ready.length - chosen.length, used: budget - left };
}

function charge(module: Consumer, n: number) {
	if (!n) return 0;
	const cost = module.cost(n);
	if (!Number.isSafeInteger(cost) || cost < 1) throw new RangeError('无效的消费成本');
	return cost;
}

/** 二分求预算内最大数量。未调用不收启动费，预算不足一项返回零。 */
export function capacity(module: Consumer, ready: number, credits: number) {
	if (!ready || !credits) return 0;
	if (module.capacity) {
		const n = module.capacity(credits, ready);
		if (!Number.isSafeInteger(n) || n < 0 || n > ready || charge(module, n) > credits)
			throw new RangeError('无效的消费数量');
		return n;
	}
	let lo = 0, hi = ready;
	while (lo < hi) {
		const mid = lo + Math.ceil((hi - lo) / 2);
		if (charge(module, mid) <= credits) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

/** 预算足够直接清空就绪项。过载时先分一项，再按增量成本扩大各批次。 */
export function allocate(queues: (Consumer & QueueSnapshot)[], credits: number, now: number, tick: number) {
	const batches = queues.filter(q => q.ready > 0).map(q => ({
		queue: q, count: q.ready, cost: charge(q, q.ready)
	}));
	const total = batches.reduce((sum, b) => sum + b.cost, 0);
	if (total <= credits) return { batches, used: total, deferred: 0 };

	const rank = (q: Consumer & QueueSnapshot) => q.priority + Math.floor((now - q.oldestReadyAt!) / tick);
	batches.sort(({ queue: a }, { queue: b }) =>
		rank(b) - rank(a) || a.oldestReadyAt! - b.oldestReadyAt! || a.id.localeCompare(b.id));
	let left = credits;
	for (const b of batches) {
		const first = charge(b.queue, 1);
		b.count = first <= left ? 1 : 0;
		b.cost = b.count * first;
		left -= b.cost;
	}
	let deferred = 0;
	for (const b of batches) {
		// 即使余额为零，已付费的阶梯批次仍可能有空位。
		const count = capacity(b.queue, b.queue.ready, left + b.cost);
		if (count < b.count) throw new RangeError('反向换算低于已分配数量');
		const cost = charge(b.queue, count);
		left -= cost - b.cost;
		b.count = count;
		b.cost = cost;
		if (count < b.queue.ready) deferred++;
	}
	return { batches: batches.filter(b => b.count), used: credits - left, deferred };
}
