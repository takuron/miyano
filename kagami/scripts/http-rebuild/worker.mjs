import { scheduleTargets } from '../../src/lib/server/storage/http-checks.ts';
import { cases, expected, page, query, rebuild } from './cases.mjs';

// 只在临时 Miniflare 实例内执行。每次测试创建新的 Map，排除生成夹具和真实网络请求。
export class Recovery {
	constructor(state, env) {
		this.storage = state.storage;
		this.db = env.DB;
	}

	async fetch(request) {
		const [index, mode] = new URL(request.url).pathname.slice(1).split('/');
		const c = cases[Number(index)];
		if (mode === 'noop') return Response.json({ read: 0 });
		if (mode === 'phase') {
			// 仅这一项使用预载行，重复摊薄分派成本。每次都重新构造相位、时钟和待办。
			const repeats = Math.ceil(10000 / c.n);
			let result;
			for (let i = 0; i < repeats; i++) result = rebuild(this.rows, c.seconds);
			return Response.json({ read: 0, result, repeats });
		}

		const last = new Map();
		if (mode === 'last') {
			const meta = await this.storage.get('http:meta');
			for (let i = 0; i < meta.pages; i++) {
				for (const [, id, ms] of JSON.parse(await this.storage.get('http:page:' + i))) last.set(id, ms);
			}
		}

		let read = 0;
		const tracked = { prepare: sql => ({ bind: (...params) => ({ all: async () => {
			const result = await this.db.prepare(sql).bind(...params).all();
			read += result.meta.rows_read;
			return result;
		} }) }) };
		const rows = [];
		if (mode === 'recent') {
			rows.push(...await scheduleTargets(tracked, c.seconds * 1000, 60000));
		} else {
			const sql = query(c, mode === 'init' ? 'ring' : mode);
			for (let after = 0; after < c.n; after += page) {
				rows.push(...(await tracked.prepare(sql).bind(after).all()).results);
			}
		}
		if (mode === 'recent') {
			if (rows.length !== c.n || rows.some(r => r.recent !== Number(expected(c, r.id) >= c.seconds - 120))) {
				throw Error('最近两轮执行标记不符');
			}
			this.rows = rows;
		} else if (mode !== 'last' && (rows.length !== c.n || rows.some(r => r.last_s !== expected(c, r.id, mode)))) {
			throw Error('恢复时间不符');
		}
		if (mode === 'init') {
			this.rows = rows;
			const entries = rows.filter(r => r.last_s !== null).map(r => ['last', r.public_id, r.last_s * 1000]);
			for (let i = 0; i < entries.length; i += 128) {
				await this.storage.put('http:page:' + i / 128, JSON.stringify(entries.slice(i, i + 128)));
			}
			await this.storage.put('http:meta', { pages: Math.ceil(entries.length / 128) });
		}
		const result = rebuild(rows, c.seconds, mode === 'last' ? last : undefined);
		return Response.json({ read, result });
	}
}

export default {
	fetch(request, env) {
		return env.RECOVERY.getByName('bench').fetch(request);
	}
};
