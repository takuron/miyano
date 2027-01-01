/** 可从 DO 私有时钟页恢复的绝对轮次相位。period 和 phase 均以轮为单位。 */
export type HttpClock = {
	id: string; host: string; revision: number; activated: number; period: number; phase: number;
};

/** 将期望间隔（秒）舍入为最接近的整数轮，半轮向上，至少一轮。tick 为毫秒。 */
export function httpPeriod(seconds: number, tick: number) {
	return Math.max(1, Math.round(seconds * 1000 / tick));
}

/** 合并上次巡查后至当前轮的所有命中。重建时省略 previous，仅检查本轮。next 为 UTC 毫秒。 */
export function dueRound({ period, phase }: HttpClock, round: number, tick: number, previous = round - 1) {
	const latest = round - ((round % period - phase + period) % period);
	const next = (latest + period) * tick;
	if (!Number.isSafeInteger(next)) throw new RangeError('HTTP 排期期限溢出');
	return { due: latest > previous, next };
}

type Load = { count: number; hosts: Map<string, number> };
type Group = {
	loads: Map<number, Load>; buckets: Map<number, Set<number>>; minimum: number; free: number;
};

// 用稳定的 UUID 散列分散长周期任务。重启和四小时检查都不引入随机数或新的时间原点。
function seed(id: string) {
	let hash = 2166136261;
	for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
	return hash >>> 0;
}

/** 仅在分配一批目标时建立稀疏负载表。移除旧目标后用未变更的时钟初始化。 */
export class HttpPhases {
	private groups = new Map<number, Group>();

	constructor(clocks: Iterable<HttpClock>) {
		for (const clock of clocks) this.add(clock);
	}

	private group(period: number) {
		let group = this.groups.get(period);
		if (!group) {
			group = { loads: new Map(), buckets: new Map(), minimum: 0, free: 0 };
			this.groups.set(period, group);
		}
		return group;
	}

	private add({ period, phase, host }: HttpClock) {
		const group = this.group(period);
		const load = group.loads.get(phase) ?? { count: 0, hosts: new Map<string, number>() };
		group.buckets.get(load.count)?.delete(phase);
		load.count++;
		load.hosts.set(host, (load.hosts.get(host) ?? 0) + 1);
		group.loads.set(phase, load);
		const bucket = group.buckets.get(load.count) ?? new Set<number>();
		bucket.add(phase);
		group.buckets.set(load.count, bucket);
		// 游标只向前越过已占用的位置。所有相位都有任务后，从最低负载桶取候选。
		while (group.loads.has(group.free)) group.free++;
		if (group.free === period) {
			while (!group.buckets.get(group.minimum)?.size) group.minimum++;
		}
	}

	/** 选择并登记相位。anchor 为稳定的参考轮，avoid 为近期执行时应避开的本轮相位。 */
	assign(clock: HttpClock, anchor: number, avoid?: number) {
		const { period, host } = clock;
		const group = this.group(period);
		const candidates = new Set<number>();
		const start = seed(clock.id) % period;
		if (group.free < period) {
			for (let i = 0; i < Math.min(period, 8); i++) {
				const phase = (start + i) % period;
				if (!group.loads.has(phase) && phase !== avoid) candidates.add(phase);
			}
			if (!candidates.size && group.free !== avoid) candidates.add(group.free);
		} else {
			for (const phase of group.buckets.get(group.minimum)!) {
				if (phase !== avoid) candidates.add(phase);
				if (candidates.size === 8) break;
			}
		}
		// 最低负载的唯一位置被避让时，允许局部次优。单相位仍由发起间隔保护。
		if (!candidates.size) {
			for (let i = 0; i < Math.min(period, 9) && candidates.size < 8; i++) {
				const phase = (start + i) % period;
				if (phase !== avoid || period === 1) candidates.add(phase);
			}
		}

		let bestCount = Infinity, bestHost = Infinity, bestCross = Infinity;
		for (const phase of candidates) {
			const load = group.loads.get(phase);
			const count = load?.count ?? 0, same = load?.hosts.get(host) ?? 0;
			if (count > bestCount || (count === bestCount && same > bestHost)) continue;
			// 比较参考轮之后的首个命中，最多抽取八个其他周期组，避免随组数平方增长。
			const hit = anchor + (phase - anchor % period + period) % period;
			let cross = 0, sampled = 0;
			for (const [other, occupied] of this.groups) {
				if (other === period) continue;
				const at = occupied.loads.get(hit % other);
				if (at) cross += at.count + (at.hosts.get(host) ?? 0);
				if (++sampled === 8) break;
			}
			if (count === bestCount && same === bestHost && cross >= bestCross) continue;
			clock.phase = phase;
			bestCount = count;
			bestHost = same;
			bestCross = cross;
			if (!count && !cross) break;
		}
		this.add(clock);
	}
}

/** 对新增时钟进行稳定排期，再单独挪动近期执行且会立即命中的目标，避免其他目标随重启漂移。 */
export function allocatePhases(clocks: Map<string, HttpClock>, added: HttpClock[], recent: Set<string>,
	round: number, tick: number) {
	if (!added.length) return;
	const phases = new HttpPhases(clocks.values());
	const conflicts: HttpClock[] = [];
	for (const clock of added) {
		phases.assign(clock, Math.floor(clock.activated / tick) + 1);
		if (clock.period > 1 && recent.has(clock.id) && clock.phase === round % clock.period) {
			conflicts.push(clock);
		} else clocks.set(clock.id, clock);
	}
	if (conflicts.length) {
		const adjusted = new HttpPhases(clocks.values());
		for (const clock of conflicts) {
			adjusted.assign(clock, round, round % clock.period);
			clocks.set(clock.id, clock);
		}
	}
}
