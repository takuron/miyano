import type { DurableObjectState, DurableObjectTransaction } from '@cloudflare/workers-types';
import { readSettingFresh } from '../storage/settings.ts';
import { matchEvents, sendSnapshot } from '../notification/queue.ts';
import { createModules, sendId, type Commit, type ExecutionContext } from './modules.ts';
import { advance, allocate, budget, QueueRecovery, reconcile, select, type QueueSnapshot, type Task } from './plan.ts';

const key = 'schedule';
const fourHours = 4 * 3600000;
const version = 6;
type Retry = { retryAt: number; failures: number };
type Plan = {
	version: number; tasks: Task[]; tick: number; revision: number; checked: number;
	nextRound: number; refreshAt: number | null; retry: boolean;
	queues: Record<string, QueueSnapshot & Retry>; used: number; overloaded: boolean;
	dirty: Record<string, { ids: string[] | null; generation: number }>;
	globalRefresh?: boolean;
	eventsAt?: number; eventGeneration?: number;
	refreshGeneration: number; lease?: { id: string; until: number };
};
type Sample = {
	at: number; completed: number; failed: number; deferred: number; leaseDeferred: number; delay: number; used: number;
	processed: number; written: number; expired: number; overflow: number;
};
const leaseMs = 45000;

function backoff(state: Retry, now: number, tick: number) {
	state.retryAt = now + tick * 2 ** Math.min(state.failures++, 4);
}

function expected(plan: Plan) {
	if (plan.lease) return plan.lease.until;
	if (plan.version !== version) return plan.refreshAt;
	let wake = plan.refreshAt ?? Infinity;
	if (plan.eventsAt !== undefined) wake = Math.min(wake, Math.max(plan.eventsAt, plan.nextRound));
	for (const t of plan.tasks) {
		if (t.due !== null) wake = Math.min(wake, Math.max(t.due, t.retryAt, plan.nextRound));
	}
	for (const q of Object.values(plan.queues)) {
		const due = q.ready ? q.oldestReadyAt : q.nextReadyAt;
		if (due !== null) wake = Math.min(wake, Math.max(due, q.retryAt, plan.nextRound));
	}
	return Number.isFinite(wake) ? wake : null;
}

// 状态和唯一的唤醒时间一起提交。执行期间保留恢复点，避免异常退出后失去时钟。
async function save(tx: DurableObjectTransaction, plan: Plan, now: number) {
	await tx.put(key, plan);
	const wake = expected(plan);
	const target = wake === null ? null : Math.max(now + 1, wake);
	// 领取和生产提交共用租约恢复点。仍核对实际 Alarm，以便 Cron 修复缺失的唤醒。
	if (await tx.getAlarm() === target) return;
	if (target === null) await tx.deleteAlarm();
	else await tx.setAlarm(target);
}

const seconds = (ms: number | null) => ms === null ? null : Math.floor(ms / 1000);

/** 每个 Board 环境的唯一调度对象。仅接受绑定内的固定检查、配置提醒和健康读取。 */
export class InspectionScheduler {
	private readonly state: DurableObjectState;
	private readonly env: App.WorkerEnv;
	private readonly modules: ReturnType<typeof createModules>;
	private samples: Sample[] = [];

	/** 构造时不写计划，避免健康查询唤醒对象时产生副作用。 */
	constructor(state: DurableObjectState, env: App.WorkerEnv) {
		this.state = state;
		this.env = env;
		this.modules = createModules(env);
	}

	/** 仅由 Worker 后端访问。重复 Cron 仍检查 Alarm，但同一窗口只申请一次完整校验。 */
	async fetch(request: Request) {
		const path = new URL(request.url).pathname;
		if (path === '/health' && request.method === 'GET') return Response.json(await this.health());
		if (request.method !== 'POST' || (path !== '/check' && path !== '/refresh' && path !== '/events')) return new Response(null, { status: 404 });
		const targets = this.modules.periodic.filter(m => m.header && request.headers.has(m.header));
		const target = targets[0];
		const uuid = target && request.headers.get(target.header!);
		if (targets.length > 1 || (target && (path !== '/refresh' || !uuid ||
			!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(uuid)))) {
			return new Response(null, { status: 400 });
		}
		const raw = await request.text();
		const time = Number(raw);
		if (!/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(time)) return new Response(null, { status: 400 });
		const window = Math.floor(time / fourHours);
		// 在修复缺失的唤醒前记录健康判定，保底检查本身不保留历史。
		if (path === '/check') {
			const snapshot = await this.health();
			if (snapshot.status === 'stalled' || snapshot.status === 'degraded') {
				console.warn('巡查调度异常', snapshot.reasons);
			}
		}
		const now = Date.now();
		await this.state.storage.transaction(async tx => {
			const plan: Plan = await tx.get<Plan>(key) ?? {
				version: 0, tasks: [], dirty: {}, queues: {}, used: 0, overloaded: false, tick: 60000, revision: -1, checked: -1, nextRound: 0, refreshAt: null, retry: false, refreshGeneration: 0
			};
			if (plan.lease && plan.lease.until <= now) delete plan.lease;
			if (path === '/events' && plan.version === version) {
				plan.eventGeneration = (plan.eventGeneration ?? 0) + 1;
				plan.eventsAt = now;
			} else if (path === '/refresh' || window > plan.checked || plan.version !== version) {
				if (target && uuid && plan.version === version) {
					const change = plan.dirty[target.declaration.id] ??= { ids: [], generation: 0 };
					change.generation++;
					if (change.ids) {
						const ids = new Set(change.ids);
						ids.add(uuid);
						change.ids = ids.size > 128 ? null : [...ids];
					}
				} else plan.globalRefresh = true;
				plan.refreshGeneration++;
				// 定向提醒直接预约下一格，重复提醒保留最早期限。全局更新仍需立即读取 T。
				const next = Math.max(plan.nextRound, (Math.floor(now / plan.tick) + 1) * plan.tick);
				plan.refreshAt = plan.globalRefresh ? now : Math.min(plan.refreshAt ?? Infinity, next);
				if (path === '/check') plan.checked = Math.max(plan.checked, window);
			}
			await save(tx, plan, now);
		});
		return Response.json({ ok: true });
	}

	// 校验读取在事务外进行。若期间又有提醒，保留更新的请求并由下一次 Alarm 复核。
	private async claim(now: number) {
		const storage = this.state.storage;
		const snapshot = await storage.get<Plan>(key);
		if (!snapshot) return;
		const refresh = snapshot.refreshAt !== null && snapshot.refreshAt <= now;
		let setting: { value: number; revision: number } | undefined;
		if ((refresh && snapshot.globalRefresh) || snapshot.version !== version) {
			try {
				setting = await readSettingFresh(this.env.DB, 'scheduler', 'tick_s');
			} catch {
				// 保留已验证的周期，事务中安排配置重试。
			}
		}
		const id = crypto.randomUUID();
		return storage.transaction(async tx => {
			const p = await tx.get<Plan>(key);
			if (!p) return;
			if (p.lease && p.lease.until > now) {
				await tx.setAlarm(p.lease.until);
				return;
			}
			delete p.lease;
			if ((refresh || p.version !== version) && snapshot.refreshGeneration === p.refreshGeneration) {
				if (!p.globalRefresh && p.version === version) {
					// 目标变更只唤醒对应的固定任务，不查询全局设置。
					const next = Math.ceil(p.refreshAt! / p.tick) * p.tick;
					for (const task of p.tasks) {
						const change = p.dirty[task.id];
						if (change && change.ids?.length !== 0) task.due = Math.min(task.due ?? Infinity, next);
					}
					p.refreshAt = null;
				} else if (setting && setting.revision >= p.revision) {
					const tick = setting.value * 1000;
					// 第 4、5 版队列格式兼容。只移除已注销的消费者，保留其余待办和退避。
					const reset = p.version !== version && p.version !== 4 && p.version !== 5;
					if (reset) {
						p.dirty = {};
						p.queues = {};
					}
					p.globalRefresh = false;
					if (this.env.NOTIFICATION_MASTER_KEY_V1) p.eventsAt = now;
					p.tasks = reconcile(reset ? [] : p.tasks, this.modules.periodic.map(m => m.declaration), tick, now, true);
					for (const id of Object.keys(p.queues)) {
						if (!this.modules.consumers.some(m => m.id === id)) delete p.queues[id];
					}
					for (const m of this.modules.consumers) {
						p.queues[m.id] ??= { pending: 0, ready: 0, oldestReadyAt: null, nextReadyAt: null, failures: 0, retryAt: 0 };
					}
					if (p.tick !== tick) p.nextRound = Math.min(p.nextRound, (Math.floor(now / tick) + 1) * tick);
					p.tick = tick;
					p.revision = setting.revision;
					p.version = version;
					p.refreshAt = null;
					p.retry = false;
				} else {
					p.refreshAt = now + 60000;
					p.retry = true;
				}
			}
			if (p.version !== version || now < p.nextRound) {
				await save(tx, p, now);
				return;
			}
			const selection = select(p.tasks, now);
			for (const m of this.modules.consumers) {
				const q = p.queues[m.id];
				if (m.release && q.nextReadyAt !== null && q.nextReadyAt <= now) Object.assign(q, m.release(q, now));
			}
			if (!selection.chosen.length && (p.eventsAt ?? Infinity) > now && !Object.values(p.queues).some(q => q.ready && q.retryAt <= now)) {
				await save(tx, p, now);
				return;
			}
			// 在任何外部操作之前锁定整个时间格，异常恢复不能再次领取本轮预算。
			p.lease = { id, until: now + leaseMs };
			p.nextRound = (Math.floor(now / p.tick) + 1) * p.tick;
			p.used = selection.used;
			p.overloaded = selection.deferred > 0;
			await save(tx, p, now);
			return { plan: p, selection };
		});
	}

	// 消费者只提交可恢复结果，不能访问调度器的租约或改变本轮预算。
	private execution(lease: NonNullable<Plan['lease']>): ExecutionContext {
		return {
			until: lease.until,
			checkpoint: write => this.state.storage.transaction(async tx => {
				const current = await tx.get<Plan>(key);
				if (current?.lease?.id !== lease.id || Date.now() >= lease.until) {
					throw new Error('消费租约已失效');
				}
				await write(tx);
			})
		};
	}

	// 阶段结果与计划一起提交。只合并并发提醒，避免已结束的执行者覆盖新一轮。
	private async commit(plan: Plan, changes: Commit[], finish: boolean) {
		const callbacks = await this.state.storage.transaction(async tx => {
			const current = await tx.get<Plan>(key);
			if (!current?.lease || current.lease.id !== plan.lease?.id || Date.now() >= current.lease.until) return;
			const next = { ...plan };
			// 并发到达的事件提醒不能被旧一轮的空摘要覆盖。
			if (current.eventGeneration !== plan.eventGeneration) {
				next.eventGeneration = current.eventGeneration;
				next.eventsAt = current.eventsAt;
			}
			if (current.refreshGeneration !== plan.refreshGeneration) {
				next.refreshGeneration = current.refreshGeneration;
				next.refreshAt = current.refreshAt;
				next.checked = current.checked;
				next.globalRefresh = current.globalRefresh;
				next.dirty = { ...plan.dirty };
				for (const [id, change] of Object.entries(current.dirty)) {
					if (change.generation !== plan.dirty[id]?.generation) next.dirty[id] = change;
				}
			}
			const publish: (() => void)[] = [];
			for (const apply of changes) {
				const afterCommit = await apply(tx);
				if (afterCommit) publish.push(afterCommit);
			}
			if (finish) delete next.lease;
			await save(tx, next, Date.now());
			return publish;
		});
		if (!callbacks) return false;
		for (const publish of callbacks) publish();
		return true;
	}

	/** 先持久化到期巡查的进度和新待办，再按余额消费。两个阶段独立退避。 */
	async alarm() {
		const now = Date.now();
		const claim = await this.claim(now);
		if (!claim) return;
		const { plan, selection } = claim;
		const sample: Sample = {
			at: now, completed: 0, failed: 0, leaseDeferred: 0, deferred: selection.deferred, delay: 0, used: plan.used,
			processed: 0, written: 0, expired: 0, overflow: 0
		};
		const produced: Commit[] = [];
		for (const task of selection.chosen) {
			sample.delay = Math.max(sample.delay, now - Math.max(task.due!, task.retryAt));
			try {
				const module = this.modules.periodic.find(m => m.declaration.id === task.id);
				if (!module) throw new Error('任务类型未注册');
				const queue = plan.queues[module.queueId];
				const change = plan.dirty[task.id];
				const result = await module.run(this.env.DB, {
					storage: this.state.storage, now, checked: plan.checked,
					tick: plan.tick, round: Math.floor(now / plan.tick),
					pending: queue.pending, dirty: change ? change.ids : []
				});
				task.due = advance(task, now, plan.tick, result.nextRequiredAt);
				task.failures = task.retryAt = 0;
				Object.assign(queue, result.queue);
				if (!queue.pending) queue.failures = queue.retryAt = 0;
				produced.push(result.save);
				if (change) change.ids = [];
				sample.expired += result.expired;
				sample.overflow += result.overflow;
				sample.completed++;
			} catch {
				backoff(task, now, plan.tick);
				sample.failed++;
			}
		}

		// 只在提醒或保底恢复时增量匹配。该页和发送消费分别计费。
		if ((plan.eventsAt ?? Infinity) <= now) {
			delete plan.eventsAt;
			if (this.env.NOTIFICATION_MASTER_KEY_V1) {
				if (plan.used + 3 > budget) plan.eventsAt = plan.nextRound;
				else {
					plan.used += 3;
					try {
						if (await matchEvents(this.env.DB, now)) plan.eventsAt = plan.nextRound;
						Object.assign(plan.queues[sendId], await sendSnapshot(this.env.DB, now));
					} catch {
						sample.failed++;
						plan.eventsAt = plan.nextRound;
					}
				}
			}
		}

		const ready = this.modules.consumers.flatMap(m => {
			const queue = plan.queues[m.id];
			return queue.retryAt <= now && queue.ready ? [{ ...m, ...queue }] : [];
		});
		// 先给 HTTP 保留至多三个名额，仅缩减本轮副本，未获批的消息仍留在队列。
		const send = ready.find(q => q.id === sendId);
		const probes = ready.find(q => q.id === 'http.check')?.ready ?? 0;
		if (send) send.ready = Math.min(send.ready, 3, 4 - Math.min(probes, 3));
		const allocation = allocate(ready, budget - plan.used, now, plan.tick);
		plan.used += allocation.used;
		plan.overloaded ||= allocation.deferred > 0 || sample.overflow > 0;
		sample.used = plan.used;
		sample.deferred += allocation.deferred;
		const done = !allocation.batches.length;
		if (!await this.commit(plan, produced, done)) return;

		const consumed: Commit[] = [];
		const execution = this.execution(plan.lease!);
		for (const { queue, count } of allocation.batches) {
			const state = plan.queues[queue.id];
			try {
				const module = this.modules.consumers.find(m => m.id === queue.id)!;
				const result = await module.consume(this.env.DB, this.state.storage, now, state.pending, count, plan.tick, execution);
				consumed.push(result.save);
				if (result.events && this.env.NOTIFICATION_MASTER_KEY_V1) plan.eventsAt = plan.nextRound;
				Object.assign(state, result.queue);
				state.retryAt = state.failures = 0;
				sample.processed += result.processed ?? count;
				sample.leaseDeferred += result.leaseDeferred ?? 0;
				sample.written += result.written;
				sample.expired += result.expired;
				if (result.deferred || (state.ready && count === queue.ready)) sample.deferred++;
				if (!result.deferred || result.processed) sample.completed++;
			} catch (error) {
				// 摘要失配时改由生产者在下一格重建。普通 D1 写入故障仍只退避消费者。
				const owner = error instanceof QueueRecovery && this.modules.periodic.find(m => m.queueId === queue.id);
				const task = owner && plan.tasks.find(t => t.id === owner.declaration.id);
				if (task) {
					task.due = Math.min(task.due ?? Infinity, plan.nextRound);
					state.ready = 0;
					state.oldestReadyAt = null;
					state.retryAt = state.failures = 0;
				} else backoff(state, now, plan.tick);
				sample.failed++;
			}
		}
		if (!done && !await this.commit(plan, consumed, true)) return;
		this.samples.push(sample);
		this.samples = this.samples.slice(-60);
	}

	private async health() {
		const now = Date.now();
		const storage = this.state.storage;
		const [plan, alarm] = await Promise.all([storage.get<Plan>(key), storage.getAlarm()]);
		const running = !!plan?.lease && plan.lease.until > now;
		if (!plan || plan.version !== version) return {
			observed_at: seconds(now), status: 'unknown', reasons: ['NOT_INITIALIZED'],
			tick_s: null, alarm_at: seconds(alarm), expected_wake_at: plan ? seconds(expected(plan)) : null,
			running, reconciling: !!plan, tasks: null, queues: null, budget: null, recent: null
		};
		const wake = expected(plan);
		const ready = plan.tasks.filter(t => t.due !== null && Math.max(t.due, t.retryAt) <= now);
		const lag = ready.map(t => now - t.due!);
		const carried = lag.filter(ms => ms >= plan.tick).length;
		const queues = Object.values(plan.queues);
		const waiting = queues.filter(q => q.ready && q.retryAt <= now);
		const oldest = Math.max(0, ...waiting.map(q => now - q.oldestReadyAt!));
		const reasons: string[] = [];
		if (!running && wake !== null) {
			if (alarm === null) reasons.push('ALARM_MISSING');
			else if (alarm - wake >= plan.tick) reasons.push('ALARM_LATE');
			if (now - wake >= plan.tick) reasons.push('WAKE_OVERDUE');
		}
		let status = reasons.length ? 'stalled' : wake === null ? 'idle' : 'ok';
		if (!reasons.length) {
			if (carried || oldest >= plan.tick) reasons.push('BACKLOG');
			if (plan.overloaded) reasons.push('OVER_CAPACITY');
			if ([...plan.tasks, ...queues].some(t => t.failures > 0)) reasons.push('TASK_RETRY');
			if (plan.retry) reasons.push('RECONCILE_RETRY');
			if (reasons.length) status = 'degraded';
		}
		const recent = this.samples.filter(s => now - s.at < 3600000);
		return {
			observed_at: seconds(now), status, reasons, tick_s: plan.tick / 1000, alarm_at: seconds(alarm),
			expected_wake_at: seconds(wake), running, reconciling: plan.refreshAt !== null,
			tasks: {
				declared: plan.tasks.length, ready: ready.length, carried,
				retrying: plan.tasks.filter(t => t.retryAt > now).length, oldest_wait_s: seconds(Math.max(0, ...lag))
			},
			queues: {
				pending: queues.reduce((n, q) => n + q.pending, 0),
				ready: waiting.reduce((n, q) => n + q.ready, 0),
				retrying: queues.filter(q => q.retryAt > now).length, oldest_wait_s: seconds(oldest)
			},
			budget: { credits_per_tick: budget, mean_planned: null, peak_planned: null },
			recent: recent.length ? {
				since: seconds(recent[0].at), rounds: recent.length,
				completed: recent.reduce((n, s) => n + s.completed, 0), failed: recent.reduce((n, s) => n + s.failed, 0),
				deferred: recent.reduce((n, s) => n + s.deferred, 0),
				lease_deferred: recent.reduce((n, s) => n + s.leaseDeferred, 0),
				processed: recent.reduce((n, s) => n + s.processed, 0), written: recent.reduce((n, s) => n + s.written, 0),
				expired: recent.reduce((n, s) => n + s.expired, 0), overflow: recent.reduce((n, s) => n + s.overflow, 0),
				max_start_delay_ms: Math.max(...recent.map(s => s.delay)),
				max_credits_used: Math.max(...recent.map(s => s.used))
			} : null
		};
	}
}
