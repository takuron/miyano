/** 代码注册的任务声明。周期单位为 T，成本和基础分只由模块给出。 */
export type Declaration = {
	id: string; type: string; interval: number; priority: number; cost: number; version: number;
};

/** 计划时间使用 UTC 毫秒。延期时保留原始期限来计算等待优先级。 */
export type Task = Declaration & { due: number; retryAt: number; failures: number };

/** 每个时间格的资源点数，其中 10 点留给调度与声明校验。 */
export const budget = 100;
const available = budget - 10;
const horizon = 60;

function project(load: number[], task: Task, tick: number, now: number) {
	const first = Math.max(0, Math.ceil((task.due - now) / tick));
	for (let i = first; i < load.length; i += task.interval) load[i] += task.cost;
}

/** 从代码声明同步计划，保持未变化任务的相位、重试及等待历史。 */
export function reconcile(previous: Task[], declarations: Declaration[], tick: number, now: number, resize = false) {
	const old = new Map(previous.map(t => [t.id, t]));
	const tasks: Task[] = [];
	const pending: Declaration[] = [];
	const grid = Math.floor(now / tick) * tick;
	const load = Array<number>(horizon + 1).fill(0);
	const ids = new Set<string>();
	for (const d of declarations) {
		if (ids.has(d.id) || !Number.isSafeInteger(d.interval) || d.interval < 1 ||
			!Number.isSafeInteger(now + tick * d.interval) || !Number.isSafeInteger(d.cost) ||
			d.cost < 1 || d.cost > available) throw new Error('无效的任务声明');
		ids.add(d.id);
		const prior = old.get(d.id);
		if (prior && prior.type === d.type && prior.version === d.version && prior.interval === d.interval && !resize) {
			const task = { ...prior, ...d };
			tasks.push(task);
			project(load, task, tick, grid);
		} else pending.push(d);
	}
	for (const d of pending.sort((a, b) => a.interval - b.interval || b.cost - a.cost || a.id.localeCompare(b.id))) {
		const prior = old.get(d.id);
		let best = 1;
		let score = [Infinity, Infinity, Infinity];
		// 对每个候选相位累计超额、峰值和平方和，优先减少跨轮积压。
		for (let phase = 1; phase <= Math.min(d.interval, horizon); phase++) {
			let excess = 0, peak = 0, squares = 0;
			for (let i = phase; i <= horizon; i += d.interval) {
				const value = load[i] + d.cost;
				excess += Math.max(0, value - available) - Math.max(0, load[i] - available);
				peak = Math.max(peak, value);
				squares += value ** 2 - load[i] ** 2;
			}
			if (excess < score[0] || (excess === score[0] &&
				(peak < score[1] || (peak === score[1] && squares < score[2])))) {
				score = [excess, peak, squares];
				best = phase;
			}
		}
		const due = Math.min(prior?.due ?? Infinity, grid + best * tick);
		const task = { retryAt: 0, failures: 0, ...prior, ...d, due };
		tasks.push(task);
		project(load, task, tick, grid);
	}
	return tasks;
}

/** 先保障设备巡查，再按等待加分和原始期限选取装得下的任务。 */
export function select(tasks: Task[], now: number, tick: number) {
	const rank = (t: Task) => t.priority + Math.floor((now - t.due) / tick);
	const ready = tasks.filter(t => Math.max(t.due, t.retryAt) <= now).sort((a, b) =>
		Number(b.type === 'device.inspection') - Number(a.type === 'device.inspection') ||
		rank(b) - rank(a) || a.due - b.due || a.id.localeCompare(b.id));
	let left = available;
	const chosen = ready.filter(task => {
		if (task.cost > left) return false;
		left -= task.cost;
		return true;
	});
	return { chosen, deferred: ready.length - chosen.length, used: budget - left };
}

/** 计算已保存计划的平均与未来 60 格峰值，不执行重新规划。 */
export function forecast(tasks: Task[], tick: number, now: number) {
	const load = Array<number>(horizon).fill(0);
	let mean = 0;
	for (const task of tasks) {
		mean += task.cost / task.interval;
		project(load, task, tick, now);
	}
	return { credits_per_tick: budget, mean_planned: mean, peak_planned: Math.max(...load) };
}
