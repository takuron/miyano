import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { getPlatformProxy } from 'wrangler';
import { migrate } from './migrate.mjs';
import { inspectDevices } from '../src/lib/server/storage/inspection.ts';
import { commitReport, registerDevice, setDeviceEnabled } from '../src/lib/server/storage/index.ts';

let proxy, db;
const id = crypto.randomUUID();
const start = Math.floor(Date.now() / 60000) * 60000 - 3600000;
const minute = 60000;
const run = n => inspectDevices(db, start + n * minute);
const report = (n, received = n) => commitReport(db, id, 1, {
	status: 8, reported_at: (start + n * minute) / 1000, received_ms: start + received * minute,
	data: [{ k: 'cpu.used_pct', v: '20' }]
});
const rows = () => db.prepare('SELECT (reported_at-?)/60,status FROM probe_history ORDER BY reported_at')
	.bind(start / 1000).raw();

before(async () => {
	proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: false, remoteBindings: false });
	db = proxy.env.DB;
	await migrate(db);
});
after(async () => proxy?.dispose());
beforeEach(async () => {
	await db.prepare('DELETE FROM probe_devices').run();
	await registerDevice(db, id, crypto.getRandomValues(new Uint8Array(32)), { version: 1, bytes: crypto.getRandomValues(new Uint8Array(32)) });
});

test('宽限期整秒边界，漏跑恢复只补至倒数第二期，既不续期也不改变快照', async () => {
	assert.equal((await run(12)).written, 0);
	assert.equal(await report(0), 'stored');
	const latest = () => db.prepare('SELECT * FROM probe_latest').first();
	const old = await latest();
	assert.equal((await inspectDevices(db, start + 10 * minute - 1)).written, 0);
	assert.equal((await run(10)).written, 1);
	assert.equal((await run(18)).written, 1);
	assert.equal((await run(18)).written, 0);
	assert.deepEqual(await rows(), [[0, 8], [5, 4], [10, 4]]);
	assert.deepEqual(await latest(), old);
	assert.equal(await report(18), 'stored');
	await run(25);
	assert.deepEqual(await rows(), [[0, 8], [5, 4], [10, 4], [18, 8]]);
});

test('离线历史值按期号判定，同分钟后到的报告替换纯状态点', async () => {
	await report(0);
	await run(20);
	assert.deepEqual(await rows(), [[0, 8], [5, 4], [10, 4], [15, 0]]);
	assert.equal(await report(15, 21), 'stored');
	assert.deepEqual(await rows(), [[0, 8], [5, 4], [10, 4], [15, 8]]);
	assert.ok(await db.prepare('SELECT cpu FROM probe_history WHERE reported_at=?').bind(start / 1000 + 900).first('cpu'));
});

test('每轮最多三十点，恢复后保留已过宽限期的欠项，重复执行不覆盖', async () => {
	await report(0);
	assert.equal((await run(165)).written, 30);
	await report(168);
	assert.equal((await run(170)).written, 2);
	assert.equal((await run(170)).written, 0);
	assert.deepEqual((await rows()).slice(-2), [[160, 0], [168, 8]]);
});

test('停收、重启与配置切换前的时段不回填', async () => {
	await report(0);
	await setDeviceEnabled(db, id, false);
	await run(20);
	await setDeviceEnabled(db, id, true);
	await run(25);
	assert.deepEqual(await rows(), [[0, 8]]);
});

test('31 台同时超时分两轮处理，配置 X=4 的第 3 个缺口仍为降级', async () => {
	await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<31)
		INSERT INTO probe_devices(device_uuid,offline_after_periods)
		SELECT printf('00000000-0000-4000-8000-%012d',i),4 FROM n`).run();
	await db.prepare(`INSERT INTO probe_latest(device_uuid,reported_at,received_ms,status)
		SELECT device_uuid,?1/1000,?1,8 FROM probe_devices WHERE device_uuid<>?2`).bind(start, id).run();
	assert.deepEqual(await run(10), { changed: 30, written: 30, more: true });
	assert.deepEqual(await run(10), { changed: 1, written: 1, more: false });
	assert.equal((await run(20)).written, 30);
	assert.equal((await run(20)).written, 30);
	assert.equal((await run(20)).written, 2);
	assert.equal((await run(20)).written, 0);
	assert.equal(await db.prepare('SELECT count(*) AS n FROM probe_history WHERE status=4').first('n'), 93);
	await run(25);
	await run(25);
	assert.equal(await db.prepare('SELECT count(*) AS n FROM probe_history WHERE status=0').first('n'), 31);
});

test('循环槽清除旧指标，同分钟已有历史则跳过，非整秒起点向上取整', async () => {
	const r = start + 123;
	await db.prepare('UPDATE probe_latest SET status=8,reported_at=?,received_ms=?').bind(start / 1000, r).run();
	for (const seconds of [start / 1000 + 301 - 2592000, start / 1000 + 620]) {
		await db.prepare(`INSERT INTO probe_history(device_uuid,slot,reported_at,status,cpu)
			VALUES(?,?,?,8,'{"c":25}')`).bind(id, Math.floor(seconds / 60) % 43200, seconds).run();
	}
	assert.equal((await inspectDevices(db, r + 15 * minute)).written, 1);
	const points = await db.prepare('SELECT reported_at,status,cpu FROM probe_history ORDER BY reported_at').raw();
	assert.deepEqual(points, [[start / 1000 + 301, 4, null], [start / 1000 + 620, 8, '{"c":25}']]);
});

test('首次巡查前已恢复也冻结截止时间，收包不写补点，忽略的包不续期', async () => {
	await report(0);
	assert.equal(await report(0, 11), 'ignored');
	await report(18);
	assert.deepEqual(await rows(), [[0, 8], [18, 8]]);
	assert.equal((await run(25)).written, 2);
	assert.deepEqual(await rows(), [[0, 8], [5, 4], [10, 4], [18, 8]]);
});

test('恰好满批时无积压，历史进度不重写，删除设备级联回收', async () => {
	await report(0);
	assert.deepEqual(await run(155), { changed: 1, written: 30, more: false });
	assert.equal((await run(155)).written, 0);
	await db.prepare('DELETE FROM probe_devices').run();
	assert.equal(await db.prepare('SELECT count(*) AS n FROM probe_inspections').first('n'), 0);
});

test('规则变化后先恢复再巡查，同一接收起点仅按新周期补写变更后的缺口', async () => {
	await report(0);
	await run(10);
	await db.prepare('UPDATE probe_devices SET inspection_from_ms=?,expected_report_interval_s=120')
		.bind(start + 11 * minute).run();
	await report(18);
	await run(19);
	assert.deepEqual(await rows(), [[0, 8], [5, 4], [12, 0], [14, 0], [16, 0], [18, 8]]);
});

test('旧规则清理恰好满批不误报，超过一批持续提示且不更新残留旧行', async () => {
	for (const count of [29, 30, 31, 61]) {
		await db.prepare('DELETE FROM probe_inspections').run();
		await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
			INSERT INTO probe_inspections(device_uuid,received_ms,from_ms,period_ms,offline_after,status,next_k)
			SELECT ?,?+i,1,300000,3,4,1 FROM n`).bind(count, id, start).run();
		await db.prepare('UPDATE probe_latest SET received_ms=?,reported_at=?,status=8').bind(start + count, start / 1000).run();
		await db.prepare('UPDATE probe_devices SET inspection_from_ms=?').bind(start + 20 * minute).run();
		assert.deepEqual(await run(20), { changed: count <= 30 ? 1 : 0, written: 0, more: count > 30 });
		assert.equal(await db.prepare('SELECT count(*) AS n FROM probe_inspections WHERE from_ms=1 AND status=0').first('n'), 0);
		if (count > 30) assert.equal((await run(20)).more, count > 60);
		if (count > 60) assert.equal((await run(20)).more, false);
	}
});
