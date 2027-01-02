import type { InspectionInput } from './modules.ts';
import type { D1Database, DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';
import { occupiedPoints, pointKey, pointMinute, readTargets, writePoints, type InspectionTarget, type PendingPoint } from '../storage/inspection.ts';
import { ClockPages } from './clock-pages.ts';
import { QueueRecovery } from './plan.ts';

const pageSize = 256;
const batchSize = 30;
// 先提交发现进度，队列还须容纳同轮将消费的首批。
const capacity = 512 + batchSize;
const indexKey = 'inspection:index';
const queueKey = 'inspection:queue';

type Clock = InspectionTarget & { due: number; through: number; deferred?: boolean };
type Index = { version: number; deadlines: (number | null)[]; stamps: string[]; checked: number; cursor?: string };
type Entry = { point: PendingPoint; at: number };

function validTarget(row: InspectionTarget) {
	return !!row && typeof row.uuid === 'string' && (row.r === null || Number.isSafeInteger(row.r)) &&
		Number.isSafeInteger(row.start) && Number.isSafeInteger(row.p) && row.p >= 60000 &&
		Number.isSafeInteger(row.x) && row.x >= 3;
}

function validEntry(entry: Entry) {
	if (!entry || !Array.isArray(entry.point) || entry.point.length !== 6 || !Number.isSafeInteger(entry.at)) return false;
	const [uuid, r, start, p, x, k] = entry.point;
	return r !== null && validTarget({ uuid, r, start, p, x }) && Number.isSafeInteger(k) && k >= 1;
}

function snapshot(queue: Entry[]) {
	return {
		pending: queue.length, ready: Math.min(queue.length, batchSize),
		oldestReadyAt: queue[0]?.at ?? null, nextReadyAt: null
	};
}

async function saveQueue(tx: DurableObjectTransaction, queue: Entry[]) {
	if (queue.length) await tx.put(queueKey, queue);
	else await tx.delete(queueKey);
}

function expired({ point: [, r, , p, , k] }: Entry, now: number) {
	return now >= r + (k + 3) * p;
}

function same(clock: InspectionTarget, row: InspectionTarget) {
	return clock.r === row.r && clock.start === row.start && clock.p === row.p && clock.x === row.x;
}

// 首次收报前每 P 复查。重建时完全依赖 D1 的 R、P 和规则起点，不从旧 through 推断已落库。
function schedule(row: InspectionTarget, previous: Clock | undefined, now: number, candidates: PendingPoint[]): Clock {
	const { uuid, r, start, p, x } = row;
	if (r === null) return { ...row, due: now + p, through: 0 };
	const m = Math.floor((now - r) / p);
	const through = previous && same(previous, row) ? previous.through : 0;
	for (let k = Math.max(1, m - 2, through + 1); k < m; k++) {
		const at = r + k * p;
		if (at >= start && pointMinute(at) > Math.floor(now / 60000) - 43200) {
			candidates.push([uuid, r, start, p, x, k]);
		}
	}
	// 暂记本次扫描上界。被容量截断的设备在提交前退回到第一个未入队期号之前。
	return { ...row, due: r + Math.max(2, m + 1) * p, through: Math.max(through, m - 1) };
}

// 保留已入队任务的先后顺序。拥堵时按 UUID 轮转，每台设备先拿一个位置，再分配第二个。
function admit(queue: Entry[], points: PendingPoint[], clocks: Map<string, Clock>, now: number, cursor?: string) {
	const overflow = Math.max(0, points.length + queue.length - capacity);
	if (overflow) {
		const second: PendingPoint[] = [], first: PendingPoint[] = [];
		const seen = new Set<string>();
		for (const point of points) {
			(seen.has(point[0]) ? second : first).push(point);
			seen.add(point[0]);
		}
		const after = cursor ?? '';
		const compare = ([a]: PendingPoint, [b]: PendingPoint) =>
			Number(a <= after) - Number(b <= after) || (a < b ? -1 : a > b ? 1 : 0);
		points = first.sort(compare).concat(second.sort(compare));
	}
	for (const point of points) {
		const [uuid, , , , , k] = point;
		if (queue.length < capacity) {
			queue.push({ point, at: now });
			cursor = uuid;
		} else {
			const clock = clocks.get(uuid)!;
			clock.through = Math.min(clock.through, k - 1);
			clock.due = now;
			clock.deferred = true;
		}
	}
	return { overflow, cursor: overflow ? cursor : undefined };
}

function devicePages() {
	return new ClockPages<Clock>('inspection:page:', pageSize, c => validTarget(c) &&
		Number.isSafeInteger(c.due) && Number.isSafeInteger(c.through) && c.through >= 0);
}

/** 为单个调度 DO 保留热时钟页，不跨实例共享可变状态。 */
export function createDeviceInspection() {
	const pages = devicePages();
	return (db: D1Database, input: InspectionInput) => inspectDevices(db, input, pages);
}

/**
 * 只复查到期的设备。重大重建时从 D1 恢复有效窗口并排除已有历史。
 * @returns 调度器须在租约核对成功的事务中提交页、索引和队列，失败重放由 D1 分钟槽去重。
 */
export async function inspectDevices(db: D1Database, input: InspectionInput, cache = devicePages()) {
	const { storage, now, checked, pending, dirty } = input;
	if (!Number.isSafeInteger(now) || now < 0) throw new RangeError('无效的巡查时间');
	const [index, stored] = await Promise.all([storage.get<Index>(indexKey), storage.get<Entry[]>(queueKey)]);
	const original = Array.isArray(stored) ? stored.filter(validEntry) : [];
	const deadlines = Array.isArray(index?.deadlines) ? index.deadlines.slice() : [];
	const stamps = Array.isArray(index?.stamps) ? index.stamps.slice() : [];
	const oldSize = Math.max(deadlines.length, stamps.length);
	let full = index?.version !== 2 || checked !== index.checked || dirty === null ||
		!Array.isArray(index.deadlines) || !Array.isArray(index.stamps) || stamps.length !== deadlines.length ||
		deadlines.some((d, i) => d === null ? stamps[i] !== '' : !Number.isSafeInteger(d) || !stamps[i]) ||
		original.length !== pending || (stored !== undefined && (!Array.isArray(stored) || stored.length !== original.length));
	const pages = new Map<number, Clock[]>();
	const due = new Set(dirty);
	const clocks = new Map<string, Clock>();

	// 时间索引允许跳过未到期的整页。缺页时丢弃已读部分，绝不混用两次重建的进度。
	for (let i = 0; !full && i < deadlines.length; i++) {
		const deadline = deadlines[i];
		if (deadline === null || (!dirty?.length && deadline > now)) continue;
		const page = await cache.read(storage, i, stamps[i]);
		if (!page || Math.min(...page.map(c => c.due)) !== deadline) {
			full = true;
			break;
		}
		pages.set(i, page);
		for (const clock of page) {
			clocks.set(clock.uuid, clock);
			if (clock.due <= now) due.add(clock.uuid);
		}
	}
	if (full) clocks.clear();
	const rows = await readTargets(db, full ? undefined : [...due]);
	const current = new Map(rows.map(row => [row.uuid, row]));
	if (!full) for (const uuid of due) if (!current.has(uuid)) clocks.delete(uuid);
	const candidates: PendingPoint[] = [];
	const verify: PendingPoint[] = [];
	for (const row of rows) {
		const prior = clocks.get(row.uuid);
		const offset = candidates.length;
		clocks.set(row.uuid, schedule(row, prior, now, candidates));
		if (full || prior?.deferred) verify.push(...candidates.slice(offset));
	}
	const occupied = await occupiedPoints(db, verify);
	let discarded = 0;
	const seen = new Set<string>();
	const queue = original.filter(entry => {
		const [uuid, r, start, p, x] = entry.point;
		if (expired(entry, now)) {
			discarded++;
			return false;
		}
		if (full || due.has(uuid)) {
			const row = current.get(uuid);
			if (!row || !same({ uuid, r, start, p, x }, row)) return false;
		}
		const key = pointKey(entry.point);
		if (seen.has(key) || occupied.has(key)) return false;
		seen.add(key);
		return true;
	});
	const missing = candidates.filter(point => {
		const key = pointKey(point);
		return !occupied.has(key) && !seen.has(key);
	});
	const { cursor, overflow } = admit(queue, missing, clocks, now, index?.cursor);

	// 空页没有期限。删除最后一个设备后返回 null，避免把极大哨兵值传给全局调度器。
	const changes = new Map<number, Clock[]>();
	const update = (i: number, page: Clock[]) => {
		changes.set(i, page);
		deadlines[i] = page.length ? Math.min(...page.map(c => c.due)) : null;
	};
	if (full || dirty?.length) {
		const all = [...clocks.values()];
		deadlines.length = 0;
		for (let i = 0; i < all.length; i += pageSize) update(i / pageSize, all.slice(i, i + pageSize));
	} else {
		for (const [i, page] of pages) update(i, page.flatMap(c => clocks.get(c.uuid) ?? []));
		while (deadlines.length && deadlines.at(-1) === null) deadlines.pop();
	}
	const active = deadlines.filter(d => d !== null);
	return {
		nextRequiredAt: active.length ? Math.min(...active) : null,
		queue: snapshot(queue), expired: discarded, overflow,
		async save(tx: DurableObjectTransaction) {
			const staged = cache.stage(tx);
			const versions = stamps.slice(0, deadlines.length);
			for (const [i, page] of changes) {
				if (i >= deadlines.length) continue;
				if (!page.length) {
					await staged.remove(i);
					versions[i] = '';
				} else {
					const old = pages.get(i);
					if (!full && old?.length === page.length && page.every((c, j) => c === old[j])) continue;
					versions[i] = await staged.write(i, page);
				}
			}
			for (let i = deadlines.length; i < oldSize; i++) await staged.remove(i);
			if (full || changes.size || deadlines.length !== oldSize || cursor !== index?.cursor) {
				await tx.put(indexKey, { version: 2, deadlines, stamps: versions, checked, cursor });
			}
			const unchanged = Array.isArray(stored) && stored.length === queue.length &&
				stored.every((entry, i) => entry === queue[i]);
			if (!unchanged && (stored !== undefined || queue.length)) await saveQueue(tx, queue);
			return staged.afterCommit;
		}
	};
}

/** 仅取已获预算的队首，D1 提交失败时保留原队列。 */
export async function consumePoints(db: D1Database, storage: DurableObjectStorage, now: number, pending: number, count: number) {
	if (!Number.isSafeInteger(count) || count < 1 || count > Math.min(pending, batchSize))
		throw new RangeError('无效的补点批量');
	const queue = await storage.get<Entry[]>(queueKey);
	if (!Array.isArray(queue) || queue.length !== pending || !queue.every(validEntry)) {
		throw new QueueRecovery('补点队列与摘要不符');
	}
	const points = queue.slice(0, count).filter(entry => !expired(entry, now));
	const { written, events } = await writePoints(db, points.map(entry => entry.point), now);
	const rest = queue.slice(count);
	return {
		queue: snapshot(rest), written, events, expired: count - points.length,
		save: (tx: DurableObjectTransaction) => saveQueue(tx, rest)
	};
}
