import type { D1Database, DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';
import { readTargets, writePoints, type InspectionTarget, type PendingPoint } from '../storage/inspection.ts';

const pageSize = 256;
const batchSize = 30;
const capacity = 512;
const queueKey = 'inspection:queue';
const pageKey = (index: number) => 'inspection:page:' + index;

type Clock = InspectionTarget & { due: number; through: number };

/** 随计划保存的分块最早到期时间、队列长度与最近一次全量校验窗口。 */
export type InspectionIndex = { deadlines: number[]; pending: number; checked: number };

/** 本轮只读输入。设备提醒按 UUID 合并，null 表示需要重建全部时钟。 */
export type InspectionInput = {
	storage: DurableObjectStorage; now: number; checked: number;
	index?: InspectionIndex; dirty: string[] | null;
};

function same(clock: InspectionTarget, row: InspectionTarget) {
	return clock.r === row.r && clock.start === row.start && clock.p === row.p && clock.x === row.x;
}

// 首次收报前每 P 复查。正常设备最早在 R+2P 有点可补，缺报时只等下一期。
function schedule(row: InspectionTarget, previous: Clock | undefined, now: number, queue: PendingPoint[]): Clock {
	const { uuid, r, start, p, x } = row;
	if (r === null) return { ...row, due: now + p, through: 0 };
	const m = Math.floor((now - r) / p);
	const through = previous && same(previous, row) ? previous.through : 0;
	for (let k = Math.max(1, m - 2, through + 1); k < m; k++) {
		if (r + k * p >= start) queue.push([uuid, r, start, p, x, k]);
	}
	return { ...row, due: r + Math.max(2, m + 1) * p, through: Math.max(through, m - 1) };
}

/**
 * 只读取到期的时钟页，批量复查 D1 并按先入先出顺序处理滚动窗口。
 * @returns 调度器须在租约核对成功的事务中提交新索引与变化页。失败重放由 D1 分钟槽去重。
 */
export async function inspectDevices(db: D1Database, input: InspectionInput) {
	const { storage, now, checked, index, dirty } = input;
	if (!Number.isSafeInteger(now) || now < 0) throw new RangeError('无效的巡查时间');
	const deadlines = index?.deadlines.slice() ?? [];
	let full = !index || checked !== index.checked || dirty === null;
	const original = index?.pending ? await storage.get<PendingPoint[]>(queueKey) : [];
	const lostQueue = !original || original.length !== (index?.pending ?? 0);
	if (lostQueue) full = true;
	const pages = new Map<number, Clock[]>();
	const due = new Set(dirty);
	const clocks = new Map<string, Clock>();
	// DO 的事务存储自带内存缓存。计划内仅存每页最早期限，未到期的普通轮次不读取页面。
	for (let i = 0; i < deadlines.length; i++) {
		if (!full && !dirty?.length && deadlines[i] > now) continue;
		const page = await storage.get<Clock[]>(pageKey(i));
		if (!page) {
			full = true;
			continue;
		}
		pages.set(i, page);
		for (const clock of page) {
			clocks.set(clock.uuid, lostQueue ? { ...clock, through: 0 } : clock);
			if (clock.due <= now) due.add(clock.uuid);
		}
	}
	const rows = await readTargets(db, full ? undefined : [...due]);
	const current = new Map(rows.map(row => [row.uuid, row]));
	// 先清理过窗、恢复、停收及规则变更的待办。未复查的旧任务在 D1 提交时再次过滤。
	const queue = (original ?? []).filter(([uuid, r, start, p, x, k]) => {
		if (now >= r + (k + 3) * p) return false;
		if (!full && !due.has(uuid)) return true;
		const row = current.get(uuid);
		return row && same({ uuid, r, start, p, x }, row);
	});
	const changes = new Map<number, Clock[]>();
	const update = (i: number, page: Clock[]) => {
		changes.set(i, page);
		deadlines[i] = Math.min(Number.MAX_SAFE_INTEGER, ...page.map(clock => clock.due));
	};
	if (full || dirty?.length) {
		// 成员变更时重新分块，未到期且未变更的设备仍使用原时钟。
		for (const uuid of full ? clocks.keys() : due) {
			if (!current.has(uuid)) clocks.delete(uuid);
		}
		for (const row of rows) clocks.set(row.uuid, schedule(row, clocks.get(row.uuid), now, queue));
		const all = [...clocks.values()];
		deadlines.length = 0;
		for (let i = 0; i < all.length; i += pageSize) update(i / pageSize, all.slice(i, i + pageSize));
	} else {
		for (const [i, page] of pages) {
			const next: Clock[] = [];
			for (const clock of page) {
				const row = current.get(clock.uuid);
				if (row) next.push(schedule(row, clock, now, queue));
				else if (!due.has(clock.uuid)) next.push(clock);
			}
			update(i, next);
		}
	}

	// 按设备与分钟去重。队列满时保留先到任务，下一轮仍只发现最近两期。
	const seen = new Set<string>();
	const unique = queue.filter(([uuid, r, , p, , k]) => {
		const key = uuid + '/' + Math.floor(Math.ceil((r + k * p) / 1000) / 60);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	const written = await writePoints(db, unique.slice(0, batchSize), now);
	const pending = unique.slice(batchSize, batchSize + capacity);
	const next = { deadlines, pending: pending.length, checked };
	return {
		written, more: pending.length > 0, index: next,
		async save(tx: DurableObjectTransaction) {
			for (const [i, page] of changes) await tx.put(pageKey(i), page);
			for (let i = deadlines.length; i < (index?.deadlines.length ?? 0); i++) await tx.delete(pageKey(i));
			if (pending.length) await tx.put(queueKey, pending);
			else if (index?.pending) await tx.delete(queueKey);
		}
	};
}
