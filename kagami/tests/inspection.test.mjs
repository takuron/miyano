import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { getPlatformProxy } from 'wrangler';
import { migrate } from './migrate.mjs';
import { inspectDevices, consumePoints, createDeviceInspection } from '../src/lib/server/inspection/rolling.ts';
import { commitReport, registerDevice, setDeviceEnabled } from '../src/lib/server/storage/index.ts';

let proxy, db;
const id = crypto.randomUUID();
const start = Math.floor(Date.now() / 60000) * 60000 - 3600000;
const minute = 60000;
let storage, pending;
async function run(n, dirty = [], checked = 0, database = db) {
	const now = start + n * minute;
	const result = await inspectDevices(database, { now, storage, pending, dirty, checked });
	(await result.save(storage))?.();
	pending = result.queue.pending;
	if (!pending) return { written: 0, more: false };
	const batch = await consumePoints(database, storage, now, pending, result.queue.ready);
	await batch.save(storage);
	pending = batch.queue.pending;
	return { written: batch.written, more: pending > 0 };
}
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
	const state = new Map();
	storage = {
		get: key => structuredClone(state.get(key)), put: (key, value) => state.set(key, structuredClone(value)),
		delete: key => state.delete(key)
	};
	pending = 0;
	await db.prepare('DELETE FROM probe_devices').run();
	await registerDevice(db, id, crypto.getRandomValues(new Uint8Array(32)), { version: 1, bytes: crypto.getRandomValues(new Uint8Array(32)) });
});

test('宽限期整秒边界，漏跑恢复只补至倒数第二期，既不续期也不改变快照', async () => {
	assert.equal((await run(0)).written, 0);
	assert.equal(await report(0), 'stored');
	const latest = async () => {
		const { last_logged_at, last_logged_status, ...snapshot } = await db.prepare('SELECT * FROM probe_latest').first();
		return snapshot;
	};
	const old = await latest();
	assert.equal((await run(10 - 1 / minute)).written, 0);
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
	await run(10);
	await run(20);
	assert.deepEqual(await rows(), [[0, 8], [5, 4], [10, 4], [15, 0]]);
	assert.equal(await report(15, 21), 'stored');
	assert.deepEqual(await rows(), [[0, 8], [5, 4], [10, 4], [15, 8]]);
	assert.ok(await db.prepare('SELECT cpu FROM probe_history WHERE reported_at=?').bind(start / 1000 + 900).first('cpu'));
});

test('长时间漏跑只考虑最近两个过宽限期的点，首次扫描后不重复写入', async () => {
	await report(0);
	assert.deepEqual(await run(165), { written: 2, more: false });
	assert.deepEqual(await rows(), [[0, 8], [155, 0], [160, 0]]);
	const revision = () => db.prepare('SELECT history_revision FROM probe_devices').first('history_revision');
	assert.equal(await revision(), 1);
	storage.delete('inspection:index');
	assert.equal((await run(165)).written, 0);
	assert.equal(await revision(), 1);
	await report(168);
	assert.equal((await run(170)).written, 0);
});

test('停收、重启与配置切换前的时段不回填', async () => {
	await report(0);
	await setDeviceEnabled(db, id, false);
	await run(20);
	await setDeviceEnabled(db, id, true);
	await run(25, [id]);
	assert.deepEqual(await rows(), [[0, 8]]);
});

test('31 台同时超时分两轮处理，配置 X=4 的第 3 个缺口仍为降级', async () => {
	await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<31)
		INSERT INTO probe_devices(device_uuid,offline_after_periods)
		SELECT printf('00000000-0000-4000-8000-%012d',i),4 FROM n`).run();
	await db.prepare(`INSERT INTO probe_latest(device_uuid,reported_at,received_ms,status)
		SELECT device_uuid,?1/1000,?1,8 FROM probe_devices WHERE device_uuid<>?2`).bind(start, id).run();
	assert.deepEqual(await run(10), { written: 30, more: true });
	assert.deepEqual(await run(10), { written: 1, more: false });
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
	assert.equal((await run(15 + 123 / minute)).written, 1);
	const points = await db.prepare('SELECT reported_at,status,cpu FROM probe_history ORDER BY reported_at').raw();
	assert.deepEqual(points, [[start / 1000 + 301, 4, null], [start / 1000 + 620, 8, '{"c":25}']]);
});

test('恢复后直接丢弃旧缺口，ignored 不改变接收时间', async () => {
	await report(0);
	assert.equal(await report(0, 11), 'ignored');
	await report(18);
	assert.equal((await run(25)).written, 0);
	assert.deepEqual(await rows(), [[0, 8], [18, 8]]);
});

test('100 台同时缺报按 FIFO 续做，不重新发现，队列清空后不读 D1', async () => {
	await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100)
		INSERT INTO probe_devices(device_uuid)
		SELECT printf('00000000-0000-4000-8000-%012d',i) FROM n`).run();
	await db.prepare(`INSERT INTO probe_latest(device_uuid,reported_at,received_ms,status)
		SELECT device_uuid,?1/1000,?1,8 FROM probe_devices WHERE device_uuid<>?2`).bind(start, id).run();
	let reads = 0;
	const tracked = {
		prepare(sql) {
			if (sql.startsWith('SELECT')) reads++;
			return db.prepare(sql);
		},
		batch: statements => db.batch(statements)
	};
	for (const n of [10, 11, 12, 13, 14]) {
		const { written, more } = await run(n, [], 0, tracked);
		assert.equal(written, n < 13 ? 30 : n === 13 ? 10 : 0);
		assert.equal(more, n < 13);
		assert.equal(reads, 1);
	}
	assert.equal(await db.prepare('SELECT count(*) AS n FROM probe_history').first('n'), 100);
	assert.equal((await run(15)).written, 30);
	// 在发现与提交之间恢复或改规则，队列续做也必须复核最新状态。
	await db.prepare("UPDATE probe_latest SET received_ms=? WHERE device_uuid LIKE '%000000000031'").bind(start + 16 * minute).run();
	await db.prepare("UPDATE probe_devices SET expected_report_interval_s=120 WHERE device_uuid LIKE '%000000000032'").run();
	assert.equal((await run(16)).written, 28);
});

test('正常设备按 R+2P 复查，未到期不访问 D1，配置提醒和 Cron 可提前刷新', async () => {
	await report(0);
	let reads = 0;
	const tracked = { prepare(sql) { reads++; return db.prepare(sql); }, batch: statements => db.batch(statements) };
	for (let i = 0; i <= 20; i++) {
		if (i && i % 5 === 0) await db.prepare('UPDATE probe_latest SET received_ms=?').bind(start + i * minute).run();
		assert.equal((await run(i, [], 0, tracked)).written, 0);
		assert.equal(reads, Math.floor(i / 10) + 1);
	}
	await run(21, [id], 0, tracked);
	await run(22, [], 1, tracked);
	assert.equal(reads, 5);
	await db.prepare('UPDATE probe_devices SET expected_report_interval_s=60,inspection_from_ms=?')
		.bind(start + 22 * minute).run();
	assert.equal((await run(23, [id])).written, 1);
	assert.deepEqual(await rows(), [[0, 8], [22, 4]]);
});

test('历史写入失败回滚修订号，原期限可重试', async () => {
	await report(0);
	await run(1);
	await db.prepare("CREATE TRIGGER fail_insert BEFORE INSERT ON probe_history BEGIN SELECT RAISE(ABORT,'fail'); END").run();
	try {
		await assert.rejects(run(10));
		assert.equal(await db.prepare('SELECT history_revision FROM probe_devices').first('history_revision'), 0);
	} finally {
		await db.prepare('DROP TRIGGER fail_insert').run();
	}
	assert.equal((await run(11)).written, 1);
});

test('50 台正常设备每分钟巡查，连续 60 轮只读取 6 批设备状态', async t => {
	await db.prepare('DELETE FROM probe_devices').run();
	await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50)
		INSERT INTO probe_devices(device_uuid) SELECT printf('00000000-0000-4000-8000-%012d',i) FROM n`).run();
	await db.prepare(`INSERT INTO probe_latest(device_uuid,reported_at,received_ms,status)
		SELECT device_uuid,?1/1000,?1,8 FROM probe_devices`).bind(start).run();
	const reads = [];
	const tracked = {
		prepare(sql) {
			return { bind: (...args) => ({ async all() {
				const result = await db.prepare(sql).bind(...args).all();
				reads.push(result.meta.rows_read);
				return result;
			} }) };
		},
		batch() { assert.fail('正常设备不应产生补点'); }
	};
	for (let i = 0; i < 60; i++) {
		if (i % 5 === 0) await db.prepare('UPDATE probe_latest SET received_ms=?').bind(start + i * minute).run();
		await run(i, [], 0, tracked);
	}
	assert.equal(reads.length, 6);
	const total = reads.reduce((a, b) => a + b);
	t.diagnostic(`60 轮巡查 D1 读取行数 ${total}，首次 ${reads[0]}，到期批次 ${reads[1]}`);
	assert.ok(total <= 60 * reads[0] * 0.2);
});

test('队列只保留窗口内的点，设备恢复、停收和修改规则会作废旧任务', async () => {
	await report(0);
	await run(10);
	const data = [id, start, 0, 300000, 3, 2];
	storage.put('inspection:queue', [{ point: data, at: start }]);
	pending = 1;
	await report(16);
	assert.deepEqual(await run(16, [id]), { written: 0, more: false });
	assert.deepEqual(await rows(), [[0, 8], [5, 4], [16, 8]]);
	await setDeviceEnabled(db, id, false);
	await run(17, [id]);
	assert.equal(storage.get('inspection:page:0'), undefined);
	assert.deepEqual(storage.get('inspection:index').deadlines, []);
});

test('队列丢失重建最近两期，过窗旧任务不再补，重复执行不重写', async () => {
	await report(0);
	await run(0);
	const overdue = [id, start, 0, 300000, 3, 1];
	storage.put('inspection:queue', [{ point: overdue, at: start }]);
	pending = 1;
	assert.equal((await run(20)).written, 2);
	assert.deepEqual(await rows(), [[0, 8], [10, 4], [15, 0]]);
	pending = 1;
	assert.equal((await run(21)).written, 0);
	assert.equal(pending, 0);
});

test('跨页到期只复查对应设备，单轮持续过载时队列有界', async () => {
	await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<550)
		INSERT INTO probe_devices(device_uuid)
		SELECT printf('00000000-0000-4000-8000-%012d',i) FROM n`).run();
	await db.prepare(`INSERT INTO probe_latest(device_uuid,reported_at,received_ms,status)
		SELECT device_uuid,?1/1000,?1,8 FROM probe_devices WHERE device_uuid<>?2`).bind(start, id).run();
	await run(0);
	assert.equal(storage.get('inspection:index').deadlines.length, 3);
	const before = storage.get('inspection:page:0');
	await run(5);
	assert.deepEqual(storage.get('inspection:page:0'), before);
	assert.deepEqual(await run(10), { written: 30, more: true });
	assert.equal(pending, 512);
	assert.equal((await run(11)).written, 30);
	// 第一轮未入队的 8 个目标在下一轮填空。
	assert.equal(pending, 490);
});

test('丢失时钟或队列后按真实历史恢复，只重建未落库的点并保留原等待起点', async () => {
	await report(0);
	const discover = async (n, summary, checked = 1, dirty = []) => {
		const result = await inspectDevices(db, { now: start + n * minute, storage, pending: summary, dirty, checked });
		(await result.save(storage))?.();
		return result;
	};
	assert.equal((await discover(15, 0)).queue.pending, 2);
	// 模拟 D1 成功后 DO 未确认。即使旧队列完整，已落库的第一点也不能重新占用配额。
	await consumePoints(db, storage, start + 15 * minute, 2, 1);
	storage.delete('inspection:page:0');
	// 在期限到达前通过配置提醒强制复查此页，否则空轮会直接跳过。
	const missing = await discover(16, 2, 1, [id]);
	assert.equal(missing.queue.pending, 1);
	assert.equal(storage.get('inspection:queue')[0].point[5], 2);
	assert.equal(missing.queue.oldestReadyAt, start + 15 * minute);
	assert.equal((await discover(17, 0)).queue.oldestReadyAt, start + 15 * minute);
	storage.delete('inspection:queue');
	assert.equal((await discover(18, 1)).queue.pending, 1);
	const batch = await consumePoints(db, storage, start + 18 * minute, 1, 1);
	await batch.save(storage);
	storage.delete('inspection:index');
	assert.equal((await discover(19, 0)).queue.pending, 0);
	assert.deepEqual(await rows(), [[0, 8], [5, 4], [10, 4]]);
	assert.equal((await discover(19, 0, 2)).queue.pending, 0);
});

test('最后一台设备停用且通知丢失，到期后清空时钟并停止唤醒', async () => {
	await report(0);
	await run(0);
	await setDeviceEnabled(db, id, false);
	const result = await inspectDevices(db, { now: start + 10 * minute, storage, pending, dirty: [], checked: 0 });
	assert.equal(result.nextRequiredAt, null);
	(await result.save(storage))?.();
	assert.deepEqual(storage.get('inspection:index').deadlines, []);
	assert.equal(storage.get('inspection:page:0'), undefined);
});

test('每轮重启仍可使用分页索引，热实例复用已提交页，损坏页和旧版索引按 D1 重建', async () => {
	await report(0);
	let pageReads = 0, queries = 0;
	const io = { ...storage, get(key) {
		if (key.startsWith('inspection:page:')) pageReads++;
		return storage.get(key);
	} };
	const tracked = { prepare(sql) { queries++; return db.prepare(sql); } };
	const hot = createDeviceInspection();
	const scan = async (inspect, n, dirty = []) => {
		const result = await inspect(tracked, { now: start + n * minute, storage: io, pending: 0, dirty, checked: 0 });
		(await result.save(io))?.();
	};
	await scan(hot, 0);
	await scan(hot, 1, [id]);
	assert.equal(pageReads, 0);
	for (let n = 2; n < 8; n++) await scan(createDeviceInspection(), n);
	assert.equal(pageReads, 0);
	assert.equal(queries, 2);
	const index = storage.get('inspection:index');
	storage.put('inspection:page:0', { stamp: index.stamps[0], count: 1, rows: [null] });
	await scan(createDeviceInspection(), 8, [id]);
	assert.equal(pageReads, 1);
	assert.equal(queries, 3);
	assert.equal(storage.get('inspection:page:0').rows[0].uuid, id);
	storage.put('inspection:index', { checked: 0, deadlines: index.deadlines });
	await scan(createDeviceInspection(), 9);
	assert.equal(queries, 4);
	assert.equal(storage.get('inspection:index').version, 2);
});

test('550 台同一时刻缺报时连续三期全部补齐，未获队列位置的任务下轮再发现', async () => {
	await db.prepare('DELETE FROM probe_devices').run();
	await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<550)
		INSERT INTO probe_devices(device_uuid,expected_report_interval_s)
		SELECT printf('00000000-0000-4000-8000-%012d',i),1800 FROM n`).run();
	await db.prepare(`INSERT INTO probe_latest(device_uuid,reported_at,received_ms,status)
		SELECT device_uuid,?1/1000,?1,8 FROM probe_devices`).bind(start).run();
	for (const n of [60, 90, 120]) {
		let written = 0;
		for (let i = 0; i < 19; i++) {
			const now = start + (n + i) * minute;
			if (i < 2) {
				const result = await inspectDevices(db, { now, storage, pending, dirty: [], checked: 0 });
				(await result.save(storage))?.();
				assert.equal(result.overflow, i ? 0 : 8);
				assert.equal(result.nextRequiredAt, i ? start + (n + 30) * minute : now);
				pending = result.queue.pending;
			}
			const batch = await consumePoints(db, storage, now, pending, Math.min(30, pending));
			await batch.save(storage);
			written += batch.written;
			pending = batch.queue.pending;
		}
		assert.equal(written, 550);
		assert.equal(pending, 0);
	}
	assert.equal(await db.prepare('SELECT count(*) n FROM probe_devices WHERE history_revision=3').first('n'), 550);
});
