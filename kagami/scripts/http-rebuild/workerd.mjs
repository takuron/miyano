import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { cases, mixed, populate, setMix, slowCase, targets } from './cases.mjs';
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
const recent = process.argv.includes('--recent');
const mf = new Miniflare(convertV4MiniflareOptions({
	script, modules: true, cf: false, host: '127.0.0.1', compatibilityDate: '2026-12-01',
	d1Databases: ['DB'], durableObjects: { RECOVERY: { className: 'Recovery', useSQLite: true } }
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
	await DB.prepare(targets()).run();
	for (const [index, c] of cases.entries()) {
		if (recent && c.n !== cases[index - 1]?.n) {
			await DB.prepare('DELETE FROM http_checks WHERE id>?').bind(c.n).run();
			if (c.n > cases[index - 1]?.n) {
				await DB.prepare(targets(c.n)).run();
			}
		}
		if (c.name === 'hourly' && (recent || c.n === 10)) {
			const first = c.n === 10 ? 1 : cases[index - 1].n + 1;
			for (let i = first; i <= (recent ? c.n : 1000); i += 50) await DB.prepare(populate(false, i, i + 49)).run();
		}
		if (c.name === 'mixed') {
			await DB.prepare('DELETE FROM http_check_logs WHERE check_id<=120').run();
			await DB.prepare(setMix).run();
			for (let i = 1; i <= 120; i += 30) await DB.prepare(mixed(i, i + 29)).run();
		}
		if (c.name === 'dense') {
			await DB.prepare('UPDATE http_checks SET interval_s=60 WHERE id<=100').run();
			for (let i = 1; i <= 100; i++) await DB.prepare(populate(true, i, i)).run();
		}
		const run = async mode => {
			const response = await mf.dispatchFetch('https://local.test/' + index + '/' + mode);
			if (!response.ok) throw Error((await response.text()).slice(0, 500));
			return response.json();
		};
		const reference = (await run(recent ? 'recent' : 'init')).result;
		const report = { ...c, reference };
		const modes = recent ? ['noop', 'phase', 'recent'] : ['noop', 'phase', 'last', 'window', 'ring', 'max'];
		for (const mode of modes) {
			const slow = slowCase(c, mode);
			const count = slow ? 5 : 41;
			const cpu = [], wall = [];
			for (let i = -(slow ? 1 : 5); i < count; i++) {
				const before = sample(pid), start = performance.now();
				const { read, result, repeats = 1 } = await run(mode);
				const elapsed = performance.now() - start;
				const ms = difference(before, sample(pid));
				if (mode !== 'noop') assert.deepEqual(result, reference);
				if (i < 0) continue;
				cpu.push(ms / repeats);
				wall.push(elapsed / repeats);
				report[mode] = { read, repeats };
			}
			const stats = values => {
				values.sort((a, b) => a - b);
				return [values[Math.floor(count / 2)], slow ? null : values[Math.ceil(count * .95) - 1]];
			};
			Object.assign(report[mode], { cpu: stats(cpu), wall: stats(wall) });
		}
		console.log(JSON.stringify(report, (_, v) => typeof v === 'number' ? +v.toFixed(4) : v));
	}
} finally {
	await mf.dispose();
}
