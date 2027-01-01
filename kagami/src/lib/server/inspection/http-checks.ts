import type { D1Database, DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';
import { checkTargets, recordCheck, type CheckRow } from '../storage/http-checks.ts';
import { HttpPhases, dueRound, type HttpClock } from './http-phases.ts';
import { allowedUrls, probeHttp, type Observation } from './http-probe.ts';
import type { QueueSnapshot } from './plan.ts';
import type { InspectionInput } from './modules.ts';
import { readCategoryFresh } from '../storage/settings.ts';

type Pending = { id: string; host: string; revision: number; at: number };
type Completed = Pending & { result: Observation };
type RecordEntry = ['pending', Pending] | ['last' | 'cool', string, number];
type Meta = { pages: number; token: string };
const metaKey = 'http:meta', journalKey = 'http:results';
const pageKey = (i: number) => 'http:page:' + i;

// 持久化实际发生的事实，单页控制在 DO 单值上限内。相位只存在调度对象实例中。
async function restore(storage: DurableObjectStorage, now: number) {
	const meta = await storage.get<Meta>(metaKey);
	const journal = await storage.get<Completed[]>(journalKey) ?? [];
	const pending = new Map<string, Pending>();
	const last = new Map<string, number>(), cool = new Map<string, number>();
	const pages: string[] = [];
	for (let i = 0; i < (meta?.pages ?? 0); i++) {
		const page = await storage.get<string>(pageKey(i));
		if (!page) throw new Error('HTTP 待办页缺失');
		pages.push(page);
		for (const entry of JSON.parse(page) as RecordEntry[]) {
			if (entry[0] === 'pending') pending.set(entry[1].id, entry[1]);
			else if (entry[0] === 'last') last.set(entry[1], entry[2]);
			else if (entry[2] > now) cool.set(entry[1], entry[2]);
		}
	}
	function remember({ id, host, result }: Completed) {
		last.set(id, Math.max(last.get(id) ?? 0, result.started));
		if (result.until > now) cool.set(host, Math.max(cool.get(host) ?? 0, result.until));
	}
	for (const completed of journal) remember(completed);

	function save(token: string, remaining = journal) {
		const entries: RecordEntry[] = [];
		for (const [id, at] of last) entries.push(['last', id, at]);
		for (const [host, until] of cool) entries.push(['cool', host, until]);
		for (const job of pending.values()) entries.push(['pending', job]);
		const next: string[] = [];
		for (let i = 0; i < entries.length; i += 128) next.push(JSON.stringify(entries.slice(i, i + 128)));
		return async (tx: DurableObjectTransaction) => {
			for (let i = 0; i < next.length; i++) if (pages[i] !== next[i]) await tx.put(pageKey(i), next[i]);
			for (let i = next.length; i < pages.length; i++) await tx.delete(pageKey(i));
			await tx.put(metaKey, { pages: next.length, token });
			if (remaining !== journal) {
				if (remaining.length) await tx.put(journalKey, remaining);
				else await tx.delete(journalKey);
			}
		};
	}

	function select(tick: number, results = journal) {
		const hosts = new Set<string>();
		const batch: Pending[] = [];
		let next = Infinity;
		for (const job of [...pending.values()].sort((a, b) => a.at - b.at)) {
			const until = Math.max(cool.get(job.host) ?? 0, (last.get(job.id) ?? -60000) + 60000);
			if (until > now) {
				next = Math.min(next, Math.ceil(until / tick) * tick);
			} else if (!hosts.has(job.host) && batch.length < 3) {
				hosts.add(job.host);
				batch.push(job);
			}
		}
		// 有待写结果时优先重放写入，绝不为同一待办再次发送 GET。
		const ready = results.length ? results : batch;
		const count = pending.size + results.filter(job => !pending.has(job.id)).length;
		return { batch, queue: { pending: count, ready: ready.length, oldestReadyAt: ready[0]?.at ?? null,
			nextReadyAt: Number.isSafeInteger(next) ? next : null } };
	}
	return { pending, cool, last, journal, remember, token: meta?.token ?? '', save, select };
}

/** 创建仅属于本 DO 实例的 HTTP 排期器和消费器，共用全局时钟和预算。 */
export function httpModules(raw: string) {
	const allowed = allowedUrls(raw);
	let clocks = new Map<string, HttpClock>();
	let epoch: { checked: number; tick: number; token: string } | undefined;

	async function run(db: D1Database, input: InspectionInput) {
		const { now, round, tick, dirty, checked, storage } = input;
		const state = await restore(storage, now);
		const rebuild = !epoch || epoch.tick !== tick || epoch.token !== state.token;
		const full = rebuild || epoch?.checked !== checked || dirty === null;
		const rows = allowed.size ? await checkTargets(db, full ? undefined : dirty ?? []) : [];
		const active = new Map(rows.filter(row => allowed.has(row.url)).map(row => [row.public_id, row]));
		const next = rebuild ? new Map<string, HttpClock>() : new Map(clocks);
		const added: CheckRow[] = [];
		// 完整扫描成功后才替换时钟。先释放变更目标的占用，使本批新增目标能填空。
		for (const id of full ? new Set([...next.keys(), ...state.pending.keys()]) : dirty ?? []) {
			if (!active.has(id)) {
				next.delete(id);
				state.pending.delete(id);
			}
		}
		for (const [id, row] of active) {
			const old = next.get(id);
			const host = new URL(row.url).hostname;
			const period = Math.max(tick, row.interval_s * 1000);
			if (!old || old.host !== host || old.period !== period || old.activated !== row.activated_ms) {
				next.delete(id);
				added.push(row);
			} else next.set(id, { ...old, revision: row.revision });
			const job = state.pending.get(id);
			if (job) state.pending.set(id, { ...job, host, revision: row.revision });
		}
		if (added.length) {
			const phases = new HttpPhases(tick, next.values());
			for (const row of added) {
				const id = row.public_id, host = new URL(row.url).hostname;
				const period = Math.max(tick, row.interval_s * 1000);
				const origin = phases.choose(host, row.activated_ms, period, state.last.get(id));
				const clock = { id, host, period, origin, activated: row.activated_ms, revision: row.revision, through: -1 };
				phases.add(clock);
				next.set(id, clock);
			}
		}
		for (const [id, at] of state.last) if (!next.has(id) && at + 60000 <= now) state.last.delete(id);
		let required = Infinity;
		for (const [id, clock] of next) {
			const copy = { ...clock };
			const { due, next: deadline } = dueRound(copy, round, tick);
			if (due) {
				next.set(id, copy);
				if (!state.pending.has(id)) state.pending.set(id, { id, host: clock.host, revision: clock.revision, at: now });
			}
			required = Math.min(required, deadline);
		}
		const { queue } = state.select(tick);
		required = Math.min(required, queue.nextReadyAt ?? Infinity);
		// 令牌随生产事务提交。提交中断或代次失效后，下一轮从持久事实重建。
		const token = crypto.randomUUID();
		clocks = next;
		epoch = { checked, tick, token };
		return { queue, expired: 0, overflow: 0, nextRequiredAt: Number.isFinite(required) ? required : null,
			save: state.save(token) };
	}

	async function consume(db: D1Database, storage: DurableObjectStorage, now: number, _pending: number,
		count: number, tick: number, leaseUntil: number) {
		const state = await restore(storage, now);
		let completed = state.journal;
		if (!completed.length) {
			const jobs = state.select(tick).batch.slice(0, count);
			// 每批共用同一对阈值。重放已判定结果时不再读取配置或重新计时。
			const [rows, { values: thresholds }] = await Promise.all([
				checkTargets(db, jobs.map(job => job.id)), readCategoryFresh(db, 'http_check')
			]);
			const tasks: Promise<Completed>[] = [];
			for (const job of jobs) {
				const row = rows.find(row => row.public_id === job.id);
				if (!row || row.revision !== job.revision || !allowed.has(row.url) || new URL(row.url).hostname !== job.host) {
					state.pending.delete(job.id);
					continue;
				}
				const time = Date.now();
				if (time + thresholds.timeout_ms + 2000 >= leaseUntil || Math.floor(time / tick) !== Math.floor(now / tick) ||
					time < (state.cool.get(job.host) ?? 0) || time < (state.last.get(job.id) ?? -60000) + 60000) continue;
				tasks.push(probeHttp(row.url, row.style, thresholds).then(result => ({ ...job, result })));
			}
			completed = await Promise.all(tasks);
			if (Date.now() >= leaseUntil) throw new Error('HTTP 探测租约超时');
			if (completed.length) await storage.put(journalKey, completed);
		}
		let written = 0;
		for (const item of completed.slice(0, count)) {
			state.remember(item);
			if (await recordCheck(db, item.id, item.revision, item.result)) written++;
			state.pending.delete(item.id);
		}
		const remaining = completed.slice(count);
		return { queue: state.select(tick, remaining).queue, written, expired: 0, save: state.save(state.token, remaining) };
	}

	return {
		periodic: [{ declaration: { id: 'http.schedule', version: 1, interval: 1, cost: 3 },
			queueId: 'http.check', header: 'X-Inspection-Http-Check', run }],
		consumers: [{
			id: 'http.check', priority: 3, cost: (n: number) => n * 8, consume,
			// 消费中新产生的主机冷却可能早于下次排期结束，先放行一项供队列复核。
			release: (q: QueueSnapshot) => ({ ...q, ready: Math.max(1, q.ready),
				oldestReadyAt: q.oldestReadyAt ?? q.nextReadyAt, nextReadyAt: null })
		}]
	};
}
