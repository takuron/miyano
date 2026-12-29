import type { DurableObjectState, DurableObjectTransaction } from '@cloudflare/workers-types';
import { readSettingFresh } from '../storage/settings.ts';
import type { InspectionIndex, inspectDevices } from './rolling.ts';
import { modules } from './modules.ts';
import { budget, forecast, reconcile, select, type Task } from './plan.ts';

const key = 'schedule';
const fourHours = 4 * 3600000;
const version = 2;
type Plan = {
	version: number; tasks: Task[]; tick: number; revision: number; checked: number;
	nextRound: number; refreshAt: number | null; retry: boolean;
	inspection?: InspectionIndex; dirty?: string[] | null;
	refreshGeneration: number; lease?: { id: string; until: number };
};
type Sample = {
	at: number; completed: number; failed: number; deferred: number; delay: number; used: number;
};

function expected(plan: Plan) {
	if (plan.lease) return plan.lease.until;
	const due = plan.version !== version ? Infinity : Math.min(...plan.tasks.map(t => Math.max(t.due, t.retryAt, plan.nextRound)));
	const wake = Math.min(due, plan.refreshAt ?? Infinity);
	return Number.isFinite(wake) ? wake : null;
}

// 状态和唯一的唤醒时间一起提交。执行期间保留恢复点，避免异常退出后失去时钟。
async function save(tx: DurableObjectTransaction, plan: Plan, now: number) {
	await tx.put(key, plan);
	const wake = expected(plan);
	if (wake === null) await tx.deleteAlarm();
	else await tx.setAlarm(Math.max(now + 1, wake));
}

const seconds = (ms: number | null) => ms === null ? null : Math.floor(ms / 1000);

/** 每个 Board 环境的唯一调度对象。仅接受绑定内的固定检查、配置提醒和健康读取。 */
export class InspectionScheduler {
	private readonly state: DurableObjectState;
	private readonly env: App.WorkerEnv;
	private samples: Sample[] = [];

	/** 构造时不写计划，避免健康查询唤醒对象时产生副作用。 */
	constructor(state: DurableObjectState, env: App.WorkerEnv) {
		this.state = state;
		this.env = env;
	}

	/** 仅由 Worker 后端访问。重复 Cron 仍检查 Alarm，但同一窗口只申请一次完整校验。 */
	async fetch(request: Request) {
		const path = new URL(request.url).pathname;
		if (path === '/health' && request.method === 'GET') return Response.json(await this.health());
		if (request.method !== 'POST' || (path !== '/check' && path !== '/refresh')) return new Response(null, { status: 404 });
		const device = request.headers.get('X-Inspection-Device');
		if (device !== null && (path !== '/refresh' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(device))) {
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
				version: 0, tasks: [], tick: 60000, revision: -1, checked: -1, nextRound: 0, refreshAt: null, retry: false, refreshGeneration: 0
			};
			if (plan.lease && plan.lease.until <= now) delete plan.lease;
			if (path === '/refresh' || window > plan.checked || plan.version !== version) {
				if (device && plan.dirty !== null) {
					const dirty = new Set(plan.dirty);
					dirty.add(device);
					plan.dirty = dirty.size > 128 ? null : [...dirty];
				}
				plan.refreshGeneration++;
				plan.refreshAt = now;
				if (path === '/check') plan.checked = Math.max(plan.checked, window);
			}
			await save(tx, plan, now);
		});
		return Response.json({ ok: true });
	}

	/** 按绝对时间领取到期批次。外部读写在存储事务之外执行，旧执行者不得推进新计划。 */
	async alarm() {
		const now = Date.now();
		const id = crypto.randomUUID();
		const plan = await this.state.storage.transaction(async tx => {
			const p = await tx.get<Plan>(key);
			if (!p) return;
			if (p.lease && p.lease.until > now) {
				await tx.setAlarm(p.lease.until);
				return;
			}
			p.lease = { id, until: now + 30000 };
			await save(tx, p, now);
			return p;
		});
		if (!plan) return;
		if (plan.version !== version || (plan.refreshAt !== null && plan.refreshAt <= now)) {
			try {
				const setting = await readSettingFresh(this.env.DB, 'scheduler', 'tick_s');
				const tick = setting.value * 1000;
				if (setting.revision < plan.revision) throw new Error('调度配置版本回退');
				const declarations = [...modules.values()].flatMap(module => module.declare());
				plan.tasks = reconcile(plan.tasks, declarations, tick, now, plan.tick !== tick);
				if (plan.tick !== tick) plan.nextRound = Math.min(plan.nextRound, (Math.floor(now / tick) + 1) * tick);
				plan.tick = tick;
				plan.revision = setting.revision;
				plan.version = version;
				plan.refreshAt = null;
				plan.retry = false;
			} catch {
				plan.refreshAt = now + 60000;
				plan.retry = true;
			}
		}
		let inspection: Awaited<ReturnType<typeof inspectDevices>> | undefined;
		const selection = select(plan.tasks, now, plan.tick);
		const sample = { at: now, completed: 0, failed: 0, deferred: selection.deferred, delay: 0, used: selection.used };
		if (plan.version === version && now >= plan.nextRound && selection.chosen.length) {
			const next = (Math.floor(now / plan.tick) + 1) * plan.tick;
			plan.nextRound = next;
			for (const task of selection.chosen) {
				sample.delay = Math.max(sample.delay, now - Math.max(task.due, task.retryAt));
				try {
					const module = modules.get(task.type);
					if (!module) throw new Error('任务类型未注册');
					const result = await module.run(this.env.DB, task, {
						storage: this.state.storage, now, checked: plan.checked,
						index: plan.inspection, dirty: plan.dirty === undefined ? [] : plan.dirty
					});
					if (result.inspection) {
						inspection = result.inspection;
						plan.inspection = inspection.index;
						plan.dirty = [];
					}
					task.failures = task.retryAt = 0;
					if (result.more) sample.deferred++;
					else {
						const period = task.interval * plan.tick;
						task.due += (Math.floor((now - task.due) / period) + 1) * period;
					}
					sample.completed++;
				} catch {
					task.retryAt = now + plan.tick * 2 ** Math.min(task.failures++, 4);
					sample.failed++;
				}
			}
		}
		const committed = await this.state.storage.transaction(async tx => {
			const current = await tx.get<Plan>(key);
			if (current?.lease?.id !== id) return false;
			// 外部调用期间可能收到新的配置提醒，不得被旧校验结果清除。
			if (current.refreshGeneration !== plan.refreshGeneration) {
				plan.refreshGeneration = current.refreshGeneration;
				plan.refreshAt = current.refreshAt;
				plan.checked = current.checked;
				plan.dirty = current.dirty;
			}
			await inspection?.save(tx);
			delete plan.lease;
			await save(tx, plan, Date.now());
			return true;
		});
		if (committed && sample.completed + sample.failed > 0) {
			this.samples.push(sample);
			this.samples = this.samples.slice(-60);
		}
	}

	private async health() {
		const now = Date.now();
		const storage = this.state.storage;
		const [plan, alarm] = await Promise.all([storage.get<Plan>(key), storage.getAlarm()]);
		const running = !!plan?.lease && plan.lease.until > now;
		if (!plan || !plan.version) return {
			observed_at: seconds(now), status: 'unknown', reasons: ['NOT_INITIALIZED'],
			tick_s: null, alarm_at: seconds(alarm), expected_wake_at: plan ? seconds(expected(plan)) : null,
			running, reconciling: !!plan, tasks: null, budget: null, recent: null
		};
		const wake = expected(plan);
		const ready = plan.tasks.filter(t => Math.max(t.due, t.retryAt) <= now);
		const lag = ready.map(t => now - t.due);
		const carried = lag.filter(ms => ms >= plan.tick).length;
		const cost = forecast(plan.tasks, plan.tick, now);
		const reasons: string[] = [];
		if (!running && wake !== null) {
			if (alarm === null) reasons.push('ALARM_MISSING');
			else if (alarm - wake >= plan.tick) reasons.push('ALARM_LATE');
			if (now - wake >= plan.tick) reasons.push('WAKE_OVERDUE');
		}
		let status = reasons.length ? 'stalled' : wake === null ? 'idle' : 'ok';
		if (!reasons.length) {
			if (carried) reasons.push('BACKLOG');
			if (cost.peak_planned > budget - 10) reasons.push('OVER_CAPACITY');
			if (plan.tasks.some(t => t.failures > 0)) reasons.push('TASK_RETRY');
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
			budget: cost, recent: recent.length ? {
				since: seconds(recent[0].at), rounds: recent.length,
				completed: recent.reduce((n, s) => n + s.completed, 0), failed: recent.reduce((n, s) => n + s.failed, 0),
				deferred: recent.reduce((n, s) => n + s.deferred, 0),
				max_start_delay_ms: Math.max(...recent.map(s => s.delay)),
				max_credits_used: Math.max(...recent.map(s => s.used))
			} : null
		};
	}
}
