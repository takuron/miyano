import type { D1Database, DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';
import { checkTargets, recordChecks, scheduleTargets } from '../storage/http-checks.ts';
import { allocatePhases, httpPeriod, dueRound, type HttpClock } from './http-phases.ts';
import { httpCheckPolicy, probeHttp, type Observation } from './http-probe.ts';
import type { QueueSnapshot } from './plan.ts';
import { ClockPages } from './clock-pages.ts';
import type { ExecutionContext, InspectionInput } from './modules.ts';
import { readCategoryFresh } from '../storage/settings.ts';

type Pending = { id: string; host: string; revision: number; at: number };
type Completed = Pending & { result: Observation };
type RecordEntry = ['pending', Pending] | ['last' | 'guard' | 'cool', string, number];
type ClockIndex = {
	version: number; checked: number; tick: number; policy: string; count: number; stamps: string[];
};
type Meta = { pages: number; token: string; clocks?: ClockIndex };
const clockSize = 128;

function validClock(c: HttpClock) {
	return !!c && typeof c.id === 'string' && typeof c.host === 'string' &&
		Number.isSafeInteger(c.revision) && Number.isSafeInteger(c.activated) &&
		Number.isSafeInteger(c.period) && Number.isSafeInteger(c.phase) && c.phase >= 0 && c.phase < c.period;
}

// 许可变更必须重新筛选目标。只缓存许可摘要，不将完整目标地址写入时钟页。
async function policyKey(allowed: Set<string>) {
	const bytes = new TextEncoder().encode(JSON.stringify([...allowed].sort()));
	return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
}

async function readClocks(storage: DurableObjectStorage, pages: ClockPages<HttpClock>, index: ClockIndex) {
	if (!Number.isSafeInteger(index.count) || index.count < 0 || !Array.isArray(index.stamps) ||
		index.stamps.length !== Math.ceil(index.count / clockSize)) return;
	const clocks = new Map<string, HttpClock>();
	for (const [i, stamp] of index.stamps.entries()) {
		const page = await pages.read(storage, i, stamp);
		if (!page) return;
		for (const clock of page) clocks.set(clock.id, clock);
	}
	if (clocks.size === index.count) return clocks;
}

const metaKey = 'http:meta', journalKey = 'http:results';
const pageKey = (i: number) => 'http:page:' + i;

// 队列、冷却和待写结果独立于可重建时钟。消费者提交时沿用生产阶段的时钟索引。
async function restore(storage: DurableObjectStorage, now: number) {
	const meta = await storage.get<Meta>(metaKey);
	const journal = await storage.get<Completed[]>(journalKey) ?? [];
	const pending = new Map<string, Pending>();
	const guard = new Map<string, number>(), cool = new Map<string, number>();
	const pages: string[] = [];
	for (let i = 0; i < (meta?.pages ?? 0); i++) {
		const page = await storage.get<string>(pageKey(i));
		if (!page) throw new Error('HTTP 待办页缺失');
		pages.push(page);
		for (const entry of JSON.parse(page) as RecordEntry[]) {
			if (entry[0] === 'pending') pending.set(entry[1].id, entry[1]);
			else {
				// 旧版 last 是发起时刻，仅迁移仍有效的 60 秒保护，下一次提交清除长期记录。
				const until = entry[0] === 'last' ? entry[2] + 60000 : entry[2];
				if (until > now) (entry[0] === 'cool' ? cool : guard).set(entry[1], until);
			}
		}
	}
	function remember({ id, host, result }: Completed) {
		if (result.started + 60000 > now) guard.set(id, Math.max(guard.get(id) ?? 0, result.started + 60000));
		if (result.until > now) cool.set(host, Math.max(cool.get(host) ?? 0, result.until));
	}
	for (const completed of journal) remember(completed);

	function save(token: string, remaining = journal, clocks = meta?.clocks) {
		const entries: RecordEntry[] = [];
		for (const [id, until] of guard) entries.push(['guard', id, until]);
		for (const [host, until] of cool) entries.push(['cool', host, until]);
		for (const job of pending.values()) entries.push(['pending', job]);
		const next: string[] = [];
		for (let i = 0; i < entries.length; i += 128) next.push(JSON.stringify(entries.slice(i, i + 128)));
		return async (tx: DurableObjectTransaction) => {
			for (let i = 0; i < next.length; i++) if (pages[i] !== next[i]) await tx.put(pageKey(i), next[i]);
			for (let i = next.length; i < pages.length; i++) await tx.delete(pageKey(i));
			// 消费只改队列正文时，页数、时钟索引和提交令牌都可沿用。
			if (meta?.pages !== next.length || meta.token !== token || meta.clocks !== clocks) {
				await tx.put(metaKey, { pages: next.length, token, clocks });
			}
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
		const releasing = new Set<string>();
		for (const job of [...pending.values()].sort((a, b) => a.at - b.at)) {
			const until = Math.max(cool.get(job.host) ?? 0, guard.get(job.id) ?? 0);
			if (until > now) {
				const release = Math.ceil(until / tick) * tick;
				if (release < next) {
					next = release;
					releasing.clear();
				}
				if (release === next && releasing.size < 3) releasing.add(job.host);
			} else if (!hosts.has(job.host) && batch.length < 3) {
				hosts.add(job.host);
				batch.push(job);
			}
		}
		// 有待写结果时优先重放写入，绝不为同一待办再次发送 GET。
		const ready = results.length ? results : batch;
		const count = pending.size + results.filter(job => pending.get(job.id)?.revision !== job.revision).length;
		return { batch, queue: { pending: count, ready: ready.length, oldestReadyAt: ready[0]?.at ?? null,
			nextReadyAt: Number.isSafeInteger(next) ? next : null,
			nextReadyCount: releasing.size ? results.length || Math.min(3, new Set([...hosts, ...releasing]).size) : 0 } };
	}
	return { pending, cool, guard, journal, remember, index: meta?.clocks, token: meta?.token ?? '', save, select };
}

/** 创建仅属于本 DO 实例的 HTTP 排期器和消费器，共用全局时钟和预算。 */
export function httpModules(raw: string) {
	const allowed = httpCheckPolicy(raw);
	const pages = new ClockPages<HttpClock>('http:clock:page:', clockSize, validClock);
	let policy: string | undefined;
	let clocks = new Map<string, HttpClock>();
	let epoch: { round: number; token: string } | undefined;

	async function run(db: D1Database, input: InspectionInput) {
		const { now, round, tick, dirty, checked, storage } = input;
		const state = await restore(storage, now);
		policy ??= allowed.mode === 'public' ? 'public' : await policyKey(allowed.urls);
		const index = state.index;
		const valid = index?.version === 1 && index.policy === policy && index.tick === tick &&
			index.checked === checked && dirty !== null;
		const hot = valid && epoch?.token === state.token;
		const prior = hot ? clocks : valid ? await readClocks(storage, pages, index) : undefined;
		const full = !prior;
		const rows = allowed.mode !== 'disabled' ? await scheduleTargets(db, now, tick, full ? undefined : dirty ?? []) : [];
		const active = new Map(rows.filter(row => allowed.allows(row.url)).map(row => [row.public_id, row]));
		const next = new Map<string, HttpClock>(prior);
		const added: HttpClock[] = [];
		const recent = new Set<string>();
		// 先释放本批变更的相位。完整复核从空表开始，已有待办保留原等待起点。
		for (const id of full ? state.pending.keys() : dirty ?? []) {
			if (!active.has(id)) {
				next.delete(id);
				state.pending.delete(id);
			}
		}
		for (const [id, row] of active) {
			const old = next.get(id);
			const host = new URL(row.url).hostname;
			const period = httpPeriod(row.interval_s, tick);
			if (!old || old.host !== host || old.period !== period || old.activated !== row.activated_ms) {
				next.delete(id);
				added.push({ id, host, period, activated: row.activated_ms, revision: row.revision, phase: 0 });
				if (row.recent) recent.add(id);
			} else if (old.revision !== row.revision) next.set(id, { ...old, revision: row.revision });
			const job = state.pending.get(id);
			if (job) state.pending.set(id, { ...job, host, revision: row.revision });
		}
		allocatePhases(next, added, recent, round, tick);
		const fresh = new Set(added);
		let required = Infinity;
		for (const [id, clock] of next) {
			// 仅连续运行且相位未变的任务合并漏轮。新建和重建均不追溯旧轮次。
			const previous = hot && !fresh.has(clock) ? epoch?.round : undefined;
			const { due, next: deadline } = dueRound(clock, round, tick, previous);
			if (due && !state.pending.has(id)) {
				state.pending.set(id, { id, host: clock.host, revision: clock.revision, at: now });
			}
			required = Math.min(required, deadline);
		}
		const { queue } = state.select(tick);
		required = Math.min(required, queue.nextReadyAt ?? Infinity);
		// 上次已提交轮号用于合并漏轮，本轮提交前不能覆盖。
		const token = crypto.randomUUID();
		const refresh = full || !!dirty?.length;
		const signature = policy;
		return { queue, expired: 0, overflow: 0, nextRequiredAt: Number.isFinite(required) ? required : null,
			async save(tx: DurableObjectTransaction) {
				const staged = pages.stage(tx);
				let cached = index;
				if (refresh) {
					const stamps: string[] = [];
					const before = prior ? [...prior.values()] : [];
					const after = [...next.values()];
					for (let offset = 0; offset < after.length; offset += clockSize) {
						const page = after.slice(offset, offset + clockSize);
						const i = stamps.length;
						const unchanged = index && Math.min(clockSize, before.length - offset) === page.length &&
							page.every((clock, j) => before[offset + j] === clock);
						stamps.push(unchanged ? index.stamps[i] : await staged.write(i, page));
					}
					const oldSize = Array.isArray(index?.stamps) ? index.stamps.length : 0;
					for (let i = stamps.length; i < oldSize; i++) await staged.remove(i);
					cached = { version: 1, tick, checked, policy: signature, count: after.length, stamps };
				}
				await state.save(token, state.journal, cached)(tx);
				return () => {
					staged.afterCommit();
					clocks = next;
					epoch = { round, token };
				};
			}
		};
	}

	async function consume(db: D1Database, storage: DurableObjectStorage, now: number, _pending: number,
		count: number, tick: number, execution: ExecutionContext) {
		const state = await restore(storage, now);
		let completed = state.journal;
		let deferred = 0, leaseDeferred = 0;
		if (!completed.length) {
			const jobs = state.select(tick).batch.slice(0, count);
			// 每批共用同一对阈值。重放已判定结果时不再读取配置或重新计时。
			const [rows, { values: thresholds }] = await Promise.all([
				checkTargets(db, jobs.map(job => job.id)), readCategoryFresh(db, 'http_check')
			]);
			const tasks: Promise<Completed>[] = [];
			for (const job of jobs) {
				const row = rows.find(row => row.public_id === job.id);
				if (!row || row.revision !== job.revision || !allowed.allows(row.url) || new URL(row.url).hostname !== job.host) {
					state.pending.delete(job.id);
					continue;
				}
				const time = Date.now();
				if (time + thresholds.timeout_ms + 2000 >= execution.until) {
					leaseDeferred++;
					deferred++;
					continue;
				}
				if (Math.floor(time / tick) !== Math.floor(now / tick) ||
					time < (state.cool.get(job.host) ?? 0) || time < (state.guard.get(job.id) ?? 0)) {
					deferred++;
					continue;
				}
				tasks.push(probeHttp(row.url, row.style, thresholds).then(result => ({ ...job, result })));
			}
			completed = await Promise.all(tasks);
			if (completed.length) await execution.checkpoint(tx => tx.put(journalKey, completed));
		}
		const replay = completed.slice(0, count);
		let events = false;
		const written = await recordChecks(db, replay, () => { events = true; });
		for (const item of replay) {
			state.remember(item);
			// 重放旧版本结果不得确认配置变更后产生的新待办。
			if (state.pending.get(item.id)?.revision === item.revision) state.pending.delete(item.id);
		}
		const remaining = completed.length ? completed.slice(count) : state.journal;
		return { queue: state.select(tick, remaining).queue, written, events, processed: replay.length, deferred, leaseDeferred,
			expired: 0, save: state.save(state.token, remaining) };
	}

	return {
		periodic: [{ declaration: { id: 'http.schedule', version: 3, interval: 1, cost: 3 },
			queueId: 'http.check', header: 'X-Inspection-Http-Check', run }],
		consumers: [{
			id: 'http.check', priority: 3, cost: (n: number) => n * 8, consume,
			// 消费中新产生的主机冷却可能早于下次排期结束，按该格可用的不同主机数放行。
			release: (q: QueueSnapshot) => ({ ...q, ready: Math.min(q.pending, Math.max(q.nextReadyCount ?? 1, q.ready)),
				oldestReadyAt: q.oldestReadyAt ?? q.nextReadyAt, nextReadyAt: null, nextReadyCount: 0 })
		}]
	};
}
