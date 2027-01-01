import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { cases, expected, mixed, page, populate, query, rebuild, setMix, slowCase, targets } from './cases.mjs';

const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('../../migrations/0001_board.sql', import.meta.url), 'utf8'));
db.exec(targets());

function cpu() {
	const { user, system } = process.threadCpuUsage();
	return (user + system) / 1000;
}

// 短操作合并多次计时，输出每次平均耗时的中位数和 P95，单位毫秒。
function measure(fn, slow = false) {
	for (let i = 0; i < (slow ? 1 : 8); i++) fn();
	const series = [];
	for (let i = 0; i < (slow ? 5 : 41); i++) {
		const start = cpu();
		let count = 0, elapsed;
		do {
			fn();
			count++;
			elapsed = cpu() - start;
		} while (elapsed < 15);
		series.push(elapsed / count);
	}
	series.sort((a, b) => a - b);
	return [series[Math.floor(series.length / 2)], slow ? null : series[Math.ceil(series.length * .95) - 1]];
}

console.log('SQLite', db.prepare('SELECT sqlite_version() v').get().v);
for (const c of cases) {
	if (c.name === 'hourly' && c.n === 10) db.exec(populate(false, 1, 1000));
	if (c.name === 'mixed') {
		db.exec('DELETE FROM http_check_logs WHERE check_id<=120');
		db.exec(setMix);
		db.exec(mixed(1, 120));
	}
	if (c.name === 'dense') {
		db.exec('UPDATE http_checks SET interval_s=60 WHERE id<=100');
		db.exec(populate(true, 1, 100));
	}
	const report = { ...c };
	const queries = {};
	for (const mode of ['ring', 'window', 'max', 'config']) {
		const statement = db.prepare(query(c, mode));
		queries[mode] = () => {
			const rows = [];
			for (let i = 0; i < c.n; i += page) rows.push(...statement.all(i));
			return rows;
		};
		const rows = queries[mode]();
		assert.equal(rows.length, c.n);
		if (mode !== 'config') for (const row of rows) assert.equal(row.last_s, expected(c, row.id, mode));
	}
	const rows = queries.ring();
	const result = rebuild(rows, c.seconds);
	report.phase = measure(() => rebuild(rows, c.seconds));
	for (const [key, fn] of Object.entries(queries)) {
		const slow = slowCase(c, key);
		report[key] = measure(fn, slow);
		if (key === 'ring' || key === 'window') {
			assert.deepEqual(rebuild(fn(), c.seconds), result);
			report[key + 'Total'] = measure(() => rebuild(fn(), c.seconds), slow);
		}
	}
	console.log(JSON.stringify(report, (_, v) => typeof v === 'number' ? +v.toFixed(4) : v));
}
db.close();
