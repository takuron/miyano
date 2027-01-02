import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { allocate, budget } from '../../src/lib/server/inspection/plan.ts';
import { migrate } from '../../tests/migrate.mjs';

// 使用项目锁定的 Wrangler 本地工具链。仅开启临时 D1 和 SQLite DO，无外部服务或持久化目录。
const require = createRequire(import.meta.resolve('wrangler'));
const { Miniflare, convertV4MiniflareOptions } = require('miniflare');
const { buildSync } = require('esbuild');
const script = buildSync({
	entryPoints: [fileURLToPath(new URL('./worker.mjs', import.meta.url))],
	bundle: true, write: false, format: 'esm', platform: 'neutral'
}).outputFiles[0].text;

const read = path => readFileSync(path, 'utf8').trim();
const children = () => read('/proc/thread-self/children').split(/\s+/).filter(Boolean);
const previous = new Set(children());
let requests = 0;
const mf = new Miniflare(convertV4MiniflareOptions({
	script, modules: true, cf: false, host: '127.0.0.1', compatibilityDate: '2026-12-01',
	d1Databases: ['DB'], durableObjects: { BENCH: { className: 'Bench', useSQLite: true } },
	// 拦截全部出站请求，包含真实 HTTP 消费者的 GET，不连接供应商。
	outboundService: async request => {
		requests++;
		if (request.method === 'GET') return new Response(null);
		assert.equal((await request.json()).text.length, 512);
		const path = new URL(request.url).pathname;
		if (path === '/retry') return Response.json({ retry_after: 60 }, { status: 429 });
		return Response.json(path === '/mail' ? { queued: ['to@example.com'] } : { ok: true });
	}
}));

// Linux 每线程累计在 CPU 上运行的纳秒。只统计新建 workerd 子进程，不含 Node 驱动或 I/O 等待。
function sample(pid) {
	const base = '/proc/' + pid + '/task/';
	const times = new Map();
	for (const id of readdirSync(base)) {
		try {
			times.set(id, Number(read(base + id + '/schedstat').split(' ')[0]));
		} catch (e) {
			if (e.code !== 'ENOENT') throw e;
		}
	}
	return times;
}
function difference(start, end) {
	let ns = 0;
	for (const [id, value] of end) ns += value - (start.get(id) ?? 0);
	return ns / 1e6;
}

try {
	await mf.ready;
	const pid = children().find(p => !previous.has(p) && read('/proc/' + p + '/comm') === 'workerd');
	assert.ok(pid, '无法定位基准 workerd 进程');
	const { DB } = await mf.getBindings();
	await migrate(DB);
	const run = async (mode, n = 0, probes = 0) => {
		const res = await mf.dispatchFetch(`https://local.test/${mode}/${n}/${probes}`);
		if (!res.ok) throw Error((await res.text()).slice(0, 400));
		return res.json();
	};
	await run('init');
	const cases = { noop: [0], scan: [1], http: [1, 2, 3], email: [1, 2, 3, 6], telegram: [1, 2, 3, 6], retry: [3] };
	const stats = values => {
		values.sort((a, b) => a - b);
		return [.5, .95].map(p => +values[Math.ceil(p * values.length) - 1].toFixed(3));
	};
	// 先验证预算换算和两类出站任务的单轮限制，再将超出限制的组合也纳入压测。
	const scenarios = Object.entries(cases).flatMap(([mode, sizes]) => sizes.map(n => [mode, n, mode === 'http' ? n : 0]));
	for (let probes = 0; probes <= 3; probes++) {
		const ready = Math.min(3, 4 - probes);
		const queue = { id: 'notification.send', priority: 2, cost: n => 8 * n, ready, pending: 6,
			oldestReadyAt: 0, nextReadyAt: null };
		for (let left = 0; left <= budget; left++) {
			const plan = allocate([queue], left, 0, 60000);
			assert.equal(plan.used, 8 * Math.min(ready, Math.floor(left / 8)));
		}
		if (probes) for (let n = 1; n <= 3; n++) scenarios.push(['mixed', n, probes]);
	}
	for (const [mode, n, probes] of scenarios) {
		const cpu = [], wall = [];
		let metrics;
		for (let i = -5; i < 41; i++) {
			await run('reset', n, probes);
			requests = 0;
			const before = sample(pid), start = performance.now();
			const result = await run(mode, n, probes);
			const elapsed = performance.now() - start, ms = difference(before, sample(pid));
			assert.equal(requests, mode === 'mixed' ? probes + n : n);
			if (result.read !== undefined && mode !== 'scan') {
				assert.ok(result.read <= 20 * n, '按消息 ID 领取时疑似扫描了积压队列');
				assert.ok(result.written >= 2 * n);
			}
			metrics ??= result;
			assert.deepEqual(result, metrics);
			if (i >= 0) {
				cpu.push(ms);
				wall.push(elapsed);
			}
		}
		console.log(JSON.stringify({ mode, n, probes, requests, ...metrics, cpu: stats(cpu), wall: stats(wall) }));
	}
} finally {
	await mf.dispose();
}
