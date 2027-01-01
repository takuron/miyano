/** 可重建的目标时钟。相位、理想间隔均以毫秒表示，through 是最后已发现的期号。 */
export type HttpClock = {
	id: string; host: string; revision: number; activated: number; period: number; origin: number; through: number;
};

type Load = { count: number; hosts: Set<string> };
type Group = { cursor: number; phases: Map<number, Load> };

// 当前轮右端点不属于本轮。跳过任意多轮只需推导最后一个期号。
function latest(origin: number, period: number, right: number) {
	return Math.max(-1, Math.floor((right - 1 - origin) / period));
}

/** 将截至本轮尚未处理的多期合成一次，返回下次有工作轮的起点。 */
export function dueRound(clock: HttpClock, round: number, tick: number) {
	const k = latest(clock.origin, clock.period, (round + 1) * tick);
	const due = k > clock.through;
	clock.through = Math.max(clock.through, k);
	const next = clock.origin + (clock.through + 1) * clock.period;
	if (!Number.isSafeInteger(next)) throw new RangeError('HTTP 排期期限溢出');
	return { due, next: Math.floor(next / tick) * tick };
}

/** 按已占用相位分配首轮，仅在目标变化或重建时使用。 */
export class HttpPhases {
	private groups = new Map<number, Group>();
	private clocks: HttpClock[] = [];
	private tick: number;

	constructor(tick: number, clocks: Iterable<HttpClock>) {
		this.tick = tick;
		for (const clock of clocks) this.add(clock);
	}

	private group(m: number) {
		let group = this.groups.get(m);
		if (!group) this.groups.set(m, group = { cursor: 0, phases: new Map() });
		return group;
	}

	/** 纳入已有时钟，内存占用与目标数成正比。 */
	add(clock: HttpClock) {
		this.clocks.push(clock);
		const m = clock.period / this.tick;
		if (!Number.isInteger(m)) return;
		const group = this.group(m);
		const phase = (clock.origin / this.tick) % m;
		const load = group.phases.get(phase) ?? { count: 0, hosts: new Set<string>() };
		load.count++;
		load.hosts.add(clock.host);
		group.phases.set(phase, load);
	}

	/** 锚定首次启用轮。已有发起记录时从上次实际时间加 Q 恢复。 */
	choose(host: string, activated: number, period: number, last?: number) {
		const tick = this.tick;
		if (last !== undefined && last >= activated) return Math.floor((last + period) / tick) * tick;
		const start = Math.floor(activated / tick) + 1;
		const m = period / tick;
		let best = 0, score = Infinity;
		if (Number.isInteger(m)) {
			const group = this.group(m);
			for (let i = 0; i < m; i++) {
				const offset = (group.cursor + i) % m;
				const load = group.phases.get((start + offset) % m);
				const cost = load ? 2 * load.count + Number(load.hosts.has(host)) : 0;
				if (cost < score) { best = offset; score = cost; }
				if (!cost) break;
			}
			group.cursor = (best + 1) % m;
		} else {
			// 非整倍数按本轮和邻轮估算，最多比较八个候选，不展开远期任务。
			const size = Math.ceil(m), samples = Math.min(8, size);
			for (let i = 0; i < samples; i++) {
				const offset = Math.floor(i * size / samples);
				let cost = 0;
				for (const clock of this.clocks) {
					for (let j = -1; j <= 1; j++) {
						const left = (start + offset + j) * tick;
						if (latest(clock.origin, clock.period, left + tick) > latest(clock.origin, clock.period, left)) {
							cost += j ? 1 : host === clock.host ? 16 : 4;
						}
					}
				}
				if (cost < score) { best = offset; score = cost; }
			}
		}
		return (start + best) * tick;
	}
}
