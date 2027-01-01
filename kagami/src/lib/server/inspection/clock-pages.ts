import type { DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';

type Page<T> = { stamp: string; count: number; rows: T[] };

/**
 * 每个 DO 实例独享的时钟页缓存。只按已提交索引中的版本读取，事务中断后未提交页不能命中。
 * 页面是只读快照，变更时必须创建新行。正文缺失或格式不符时交给模块从 D1 重算。
 */
export class ClockPages<T> {
	private memory = new Map<number, Page<T>>();
	private prefix: string;
	private size: number;
	private valid: (row: T) => boolean;

	constructor(prefix: string, size: number, valid: (row: T) => boolean) {
		this.prefix = prefix;
		this.size = size;
		this.valid = valid;
	}

	/** 先匹配内存页，再读取 DO 自带 SQLite 的 KV 页。 */
	async read(storage: DurableObjectStorage, i: number, stamp: string) {
		if (!stamp || typeof stamp !== 'string') return;
		const cached = this.memory.get(i);
		if (cached?.stamp === stamp) return cached.rows;
		const page = await storage.get<Page<T>>(this.prefix + i);
		if (page?.stamp !== stamp || !Array.isArray(page.rows) || !page.rows.length ||
			page.rows.length !== page.count || page.rows.length > this.size || !page.rows.every(this.valid)) return;
		this.memory.set(i, page);
		return page.rows;
	}

	/** 每次事务尝试独立暂存变更，只有成功提交的那次才发布到实例内存。 */
	stage(tx: DurableObjectTransaction) {
		const changes = new Map<number, Page<T> | null>();
		return {
			write: async (i: number, rows: T[]) => {
				const page = { stamp: crypto.randomUUID(), count: rows.length, rows };
				await tx.put(this.prefix + i, page);
				changes.set(i, page);
				return page.stamp;
			},
			remove: async (i: number) => {
				await tx.delete(this.prefix + i);
				changes.set(i, null);
			},
			afterCommit: () => {
				for (const [i, page] of changes) {
					if (page) this.memory.set(i, page);
					else this.memory.delete(i);
				}
			}
		};
	}
}
