import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcile, select, advance, allocate, capacity } from '../src/lib/server/inspection/plan.ts';
import { InspectionScheduler } from '../src/lib/server/inspection/scheduler.ts';
import { consumers } from '../src/lib/server/inspection/modules.ts';
import { ClockPages } from '../src/lib/server/inspection/clock-pages.ts';

const tick = 60000;
const make = (id, cost = 8) => ({ id, cost, interval: 5, version: 1 });

test('固定任务不做全局错峰，全部 100 点可用，空闲跳期后保持原相位', () => {
	const initial = [make('a', 92), make('b', 8)];
	const tasks = reconcile([], initial, tick, 0);
	assert.deepEqual(tasks.map(t => t.due), [tick, tick]);
	assert.equal(select(tasks, tick).used, 100);
	assert.equal(select(tasks, 0).used, 0);
	assert.equal(advance(tasks[0], tick, tick, 7 * tick), 11 * tick);
	assert.equal(advance(tasks[0], tick, tick, null), null);
	assert.equal(advance(tasks[0], 12 * tick, tick), 16 * tick);
	tasks[0].failures = 1;
	assert.deepEqual(reconcile(tasks, initial.slice(0, 1), tick, 2 * tick), tasks.slice(0, 1));
	assert.throws(() => reconcile([], [make('a'), make('a')], tick, 0));
	assert.throws(() => reconcile([], [make('a', 101)], tick, 0));
});

const queue = (id, ready, cost, priority, oldestReadyAt = tick) =>
	({ id, ready, pending: ready, nextReadyAt: null, oldestReadyAt, cost, priority });

test('充足时直接清空就绪项，过载时只追加批次差价，零余额仍能填满已付批次', () => {
	const queues = [queue('mail', 2, n => 2 + 2 * n, 8), queue('http', 2, n => 8 * n, 5),
		queue('backfill', 30, consumers[0].cost, 3)];
	for (const [credits, counts, used] of [[31, [2, 2, 30], 31], [20, [2, 1, 10], 19], [17, [1, 1, 10], 17]]) {
		const result = allocate(queues, credits, tick, tick);
		assert.deepEqual(result.batches.map(b => b.count), counts);
		assert.equal(result.used, used);
	}
	for (let b = 0; b <= 100; b++) {
		const result = allocate(queues, b, tick, tick);
		assert.ok(result.used <= b);
		assert.equal(result.used, result.batches.reduce((sum, x) => sum + x.queue.cost(x.count), 0));
	}
	const paced = { ...queues[1], pending: 100, ready: 10, nextReadyAt: 2 * tick };
	assert.equal(allocate([paced], 100, tick, tick).batches[0].count, 10);
	assert.equal(allocate([{ ...paced, ready: 0 }], 100, tick, tick).used, 0);
});

test('等待加分只在过载路径生效，跳过装不下的队列并校验反向换算', () => {
	const waiting = queue('old', 1, () => 10, 0, tick);
	const mail = queue('mail', 1, () => 8, 8, 10 * tick);
	assert.equal(allocate([mail, waiting], 10, 10 * tick, tick).batches[0].queue.id, 'old');
	assert.equal(allocate([mail, waiting], 8, 10 * tick, tick).batches[0].queue.id, 'mail');
	assert.throws(() => capacity({ ...mail, capacity: () => 1 }, 1, 7));
	for (let b = 0; b <= 100; b++) {
		const n = capacity(consumers[0], 30, b);
		assert.equal(n, Array.from({ length: 30 }, (_, i) => i + 1).filter(i => consumers[0].cost(i) <= b).length);
	}
});

// 用可控时钟模拟 DO 的持久状态和实例回收。真实 D1 语句由巡查存储测试覆盖。
function harness(targets = []) {
	const stored = new Map();
	let wake = null;
	const storage = {
		async get(key = 'schedule') { return structuredClone(stored.get(key)); },
		async put(key, p) { stored.set(key, structuredClone(p)); },
		async delete(key) { stored.delete(key); },
		async transaction(fn) { return fn(storage); },
		async getAlarm() { return wake; },
		async setAlarm(at) { wake = at; },
		async deleteAlarm() { wake = null; }
	};
	let interval = 60, count = 0, fail = false, onWrite;
	const batches = [];
	const DB = {
		async batch(statements) {
			await onWrite?.();
			batches.push(JSON.parse(statements[1].input).length);
			return [{}, { results: Array(batches.at(-1)), meta: { changes: batches.at(-1) } }];
		},
		prepare(sql) {
			return {
				bind(input) { this.input = input; return this; },
				async all() {
					// 统计设备复查次数。测试替身中的缺报设备没有已落库的历史。
					if (sql.includes('CROSS JOIN probe_history')) return { results: [] };
					count++;
					if (fail) throw new Error('临时故障');
					return { results: targets };
				},
				async first(name) {
					return name === 'ms' ? Date.now() : { key: 'tick_s', value: JSON.stringify(interval), revision: 1 };
				}
			};
		}
	};
	const create = () => new InspectionScheduler({ storage }, { DB });
	let instance = create();
	return {
		storage, batches, calls: () => count, fail: value => { fail = value; }, restart: () => { instance = create(); },
		onWrite: fn => { onWrite = fn; }, change: n => { interval = n; },
		check: (action = 'check', body = String(Date.now()), headers = {}) => instance.fetch(new Request('https://scheduler/' + action, { method: 'POST', body, headers })),
		health: async () => (await instance.fetch(new Request('https://scheduler/health'))).json(),
		async run() { wake = null; await instance.alarm(); }
	};
}

test('Cron 补启动、重复提醒和恢复 Alarm，读健康度不写入，休眠丢弃统计', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: tick * 10 });
	const h = harness([{ uuid: crypto.randomUUID(), r: null, start: 0, p: tick, x: 3 }]);
	assert.equal((await h.health()).status, 'unknown');
	assert.equal(await h.storage.get(), undefined);
	assert.equal((await h.check('declare')).status, 404);
	await h.check();
	await h.run();
	assert.equal(await h.storage.getAlarm(), 11 * tick);
	await h.storage.deleteAlarm();
	assert.deepEqual((await h.health()).reasons, ['ALARM_MISSING']);
	assert.equal(await h.storage.getAlarm(), null);
	await h.check();
	assert.equal(await h.storage.getAlarm(), 11 * tick);
	t.mock.timers.setTime(14 * tick);
	assert.equal((await h.health()).status, 'stalled');
	await h.run();
	assert.equal(await h.storage.getAlarm(), 15 * tick);
	assert.equal((await h.health()).recent.completed, 2);
	await h.run();
	assert.equal(h.calls(), 1);
	h.restart();
	assert.equal((await h.health()).recent, null);
	assert.equal((await h.health()).status, 'ok');
	h.change(10);
	await h.check('refresh');
	await h.run();
	assert.equal((await h.health()).tick_s, 10);
	assert.equal(await h.storage.getAlarm(), 14 * tick + 10000);
	h.change(0);
	await h.check('refresh');
	await h.run();
	assert.deepEqual((await h.health()).reasons, ['RECONCILE_RETRY']);
	assert.equal((await h.health()).tick_s, 10);
});

test('任务失败按周期退避，休眠后保留重试期限，成功后恢复原相位', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: tick * 10 });
	const h = harness([{ uuid: crypto.randomUUID(), r: tick * 13, start: 0, p: tick, x: 3 }]);
	await h.check();
	await h.run();
	h.fail(true);
	t.mock.timers.setTime(tick * 11);
	await h.run();
	assert.deepEqual((await h.health()).reasons, ['TASK_RETRY']);
	assert.equal((await h.health()).recent.failed, 1);
	t.mock.timers.setTime(tick * 12);
	await h.run();
	h.restart();
	assert.equal(await h.storage.getAlarm(), 14 * tick);
	t.mock.timers.setTime(tick * 13);
	await h.run();
	assert.equal(h.calls(), 2);
	h.fail(false);
	t.mock.timers.setTime(tick * 14 + 100);
	await h.run();
	assert.equal(h.calls(), 3);
	assert.equal((await h.health()).status, 'ok');
	assert.equal(await h.storage.getAlarm(), 15 * tick);
});

test('内部时间戳须为非负安全整数，初始化期间如实显示有效租约', async () => {
	const h = harness();
	for (const action of ['check', 'refresh']) {
		for (const body of ['', ' ', '-1', '1.5', '1e3', '9007199254740992']) {
			assert.equal((await h.check(action, body)).status, 400);
		}
	}
	assert.equal(await h.storage.get(), undefined);
	await h.check();
	const plan = await h.storage.get();
	plan.lease = { id: 'test', until: Date.now() + tick };
	await h.storage.put('schedule', plan);
	const health = await h.health();
	assert.equal(health.status, 'unknown');
	assert.equal(health.running, true);
	plan.lease.until = 0;
	await h.storage.put('schedule', plan);
	assert.equal((await h.health()).running, false);
});

test('DO 重启后从队列继续补点，空轮不重查设备，跨轮积压可见', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: 10 * tick });
	const h = harness(Array.from({ length: 61 }, () => ({
		uuid: crypto.randomUUID(), r: tick, p: 5 * tick, start: 0, x: 3
	})));
	await h.check();
	await h.run();
	for (const i of [11, 12, 13, 14]) {
		h.restart();
		t.mock.timers.setTime(i * tick);
		await h.run();
		assert.equal(h.calls(), 1);
		assert.equal((await h.storage.get()).queues['device.backfill'].pending, Math.max(0, 61 - 30 * (i - 10)));
		if (i === 12) assert.ok((await h.health()).reasons.includes('BACKLOG'));
	}
	assert.deepEqual(h.batches, [30, 30, 1]);
	assert.equal((await h.health()).status, 'ok');
});

test('空设备停止唤醒，增量提醒恢复巡查，正常设备跳过空轮且不占补点预算', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: tick * 10 });
	const targets = [];
	const h = harness(targets);
	await h.check();
	await h.run();
	t.mock.timers.setTime(11 * tick);
	await h.run();
	assert.equal(await h.storage.getAlarm(), null);
	const idle = await h.health();
	assert.equal(idle.status, 'idle');
	assert.equal(idle.recent.max_credits_used, 8);
	assert.deepEqual(idle.budget, { credits_per_tick: 100, mean_planned: null, peak_planned: null });
	const uuid = crypto.randomUUID();
	targets.push({ uuid, r: 11 * tick, start: 0, p: 5 * tick, x: 3 });
	await h.check('refresh', String(Date.now()), { 'X-Inspection-Device': uuid });
	assert.equal(await h.storage.getAlarm(), 12 * tick);
	t.mock.timers.setTime(12 * tick);
	await h.run();
	assert.equal(await h.storage.getAlarm(), 21 * tick);
	assert.equal(h.calls(), 2);
	assert.deepEqual(h.batches, []);
	t.mock.timers.setTime(21 * tick);
	await h.run();
	assert.deepEqual(h.batches, [1]);
	assert.equal((await h.health()).recent.max_credits_used, 10);
	assert.equal(await h.storage.getAlarm(), 26 * tick);
});

test('入队先于写入，消费退避期间巡查仍推进，重启和同格重入不重复扣费', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: tick * 10 });
	const h = harness([{ uuid: crypto.randomUUID(), r: 9 * tick, start: 0, p: tick, x: 3 }]);
	await h.check();
	await h.run();
	let checkpoint;
	h.onWrite(async () => {
		checkpoint = await h.storage.get();
		throw new Error('写入故障');
	});
	t.mock.timers.setTime(11 * tick);
	await h.run();
	assert.equal(checkpoint.tasks[0].due, 12 * tick);
	assert.equal(checkpoint.queues['device.backfill'].pending, 1);
	assert.equal(checkpoint.used, 13);
	assert.equal((await h.health()).queues.retrying, 1);
	assert.equal((await h.health()).tasks.retrying, 0);
	h.restart();
	await h.run();
	assert.equal(h.calls(), 1);
	t.mock.timers.setTime(12 * tick);
	await h.run();
	assert.equal((await h.health()).queues.pending, 2);
	assert.equal((await h.storage.get()).queues['device.backfill'].retryAt, 14 * tick);
	t.mock.timers.setTime(13 * tick);
	await h.run();
	assert.equal(h.calls(), 3);
	assert.equal((await h.storage.get()).tasks[0].due, 14 * tick);
	assert.equal((await h.storage.get()).used, 5);
	assert.equal((await h.health()).recent.expired, 1);
	h.onWrite(undefined);
	t.mock.timers.setTime(14 * tick);
	await h.run();
	assert.deepEqual(h.batches, [2]);
	assert.equal((await h.health()).queues.pending, 0);
	assert.equal((await h.health()).status, 'ok');
});

test('消费续批单独使用预算，确认丢失后不重领同一轮，旧代次不得删除新计划', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: tick * 10 });
	const h = harness(Array.from({ length: 31 }, () => ({
		uuid: crypto.randomUUID(), r: tick, p: 5 * tick, start: 0, x: 3
	})));
	await h.check();
	await h.run();
	t.mock.timers.setTime(11 * tick);
	h.onWrite(async () => {
		const current = await h.storage.get();
		current.lease = { id: 'replacement', until: Date.now() + 30000 };
		await h.storage.put('schedule', current);
	});
	await h.run();
	assert.equal((await h.storage.get()).lease.id, 'replacement');
	assert.equal((await h.storage.get()).used, 17);
	assert.equal((await h.health()).queues.pending, 31);
	h.onWrite(undefined);
	h.restart();
	t.mock.timers.setTime(11 * tick + 30001);
	await h.run();
	assert.equal(await h.storage.getAlarm(), 12 * tick);
	assert.deepEqual(h.batches, [30]);
	t.mock.timers.setTime(12 * tick);
	await h.run();
	assert.equal((await h.storage.get()).used, 9);
	assert.equal((await h.health()).tasks.carried, 0);
	assert.equal((await h.health()).queues.pending, 1);
	assert.deepEqual((await h.health()).reasons, ['BACKLOG']);
	t.mock.timers.setTime(13 * tick);
	await h.run();
	assert.equal((await h.storage.get()).used, 5);
	assert.deepEqual(h.batches, [30, 30, 1]);
	assert.equal(h.calls(), 1);
	assert.equal(await h.storage.getAlarm(), 16 * tick);
});

test('配置提醒在消费期间到达，提交结果仍保留新提醒并提前唤醒', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: tick * 10 });
	const uuid = crypto.randomUUID();
	const h = harness([{ uuid, r: tick, p: 5 * tick, start: 0, x: 3 }]);
	await h.check();
	await h.run();
	t.mock.timers.setTime(11 * tick);
	const alarms = t.mock.method(h.storage, 'setAlarm');
	h.onWrite(() => h.check('refresh', String(Date.now()), { 'X-Inspection-Device': uuid }));
	await h.run();
	assert.deepEqual((await h.storage.get()).dirty['device.inspection'].ids, [uuid]);
	assert.equal((await h.health()).reconciling, true);
	// 生产提交与并发提醒均复用恢复点，消费结束后直接睡到下一格。
	assert.deepEqual(alarms.mock.calls.map(c => c.arguments[0]), [11 * tick + 45000, 12 * tick]);
	assert.equal(await h.storage.getAlarm(), 12 * tick);
	t.mock.timers.setTime(12 * tick);
	await h.run();
	assert.equal(h.calls(), 2);
	assert.deepEqual(h.batches, [1]);
	assert.equal(await h.storage.getAlarm(), 16 * tick);
});

test('模块自行定时放行，未就绪的队列不占预算也不触发积压', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: tick * 10 });
	const batches = [];
	const id = 'paced';
	consumers.push({
		id, priority: 1, cost: n => 5 * n,
		release: q => ({ ...q, ready: 20, oldestReadyAt: q.nextReadyAt, nextReadyAt: null }),
		async consume(_db, _storage, now, pending, count) {
			batches.push(count);
			return {
				queue: { pending: pending - count, ready: 0, oldestReadyAt: null, nextReadyAt: now + 5 * tick },
				expired: 0, written: 0, save: async () => {}
			};
		}
	});
	t.after(() => consumers.pop());
	const h = harness();
	await h.check();
	await h.run();
	const plan = await h.storage.get();
	Object.assign(plan.queues[id], { pending: 100, nextReadyAt: 15 * tick });
	await h.storage.put('schedule', plan);
	t.mock.timers.setTime(11 * tick);
	await h.run();
	assert.equal(await h.storage.getAlarm(), 15 * tick);
	assert.equal((await h.health()).queues.ready, 0);
	t.mock.timers.setTime(15 * tick);
	await h.run();
	assert.deepEqual(batches, [20]);
	assert.equal((await h.health()).recent.max_credits_used, 100);
	assert.equal((await h.health()).queues.pending, 80);
	assert.equal((await h.health()).status, 'ok');
	assert.equal(await h.storage.getAlarm(), 20 * tick);
});

test('补点续批发现队列丢失时，下一轮唤醒生产者修复而不等下一设备周期', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: 10 * tick });
	const h = harness(Array.from({ length: 31 }, () => ({
		uuid: crypto.randomUUID(), r: tick, p: 5 * tick, start: 0, x: 3
	})));
	await h.check();
	await h.run();
	t.mock.timers.setTime(11 * tick);
	await h.run();
	assert.equal((await h.storage.get()).tasks[0].due, 16 * tick);
	await h.storage.delete('inspection:queue');
	h.restart();
	t.mock.timers.setTime(12 * tick);
	await h.run();
	assert.equal((await h.storage.get()).tasks[0].due, 13 * tick);
	assert.equal(await h.storage.getAlarm(), 13 * tick);
	h.restart();
	t.mock.timers.setTime(13 * tick);
	await h.run();
	assert.equal(h.calls(), 2);
	assert.equal((await h.health()).queues.retrying, 0);
});

test('写入和删除时钟页的事务回滚都不会驱逐已提交的内存页', async () => {
	const pages = new ClockPages('test:', 4, Number.isInteger);
	const tx = { async put() {}, async delete() {} };
	const noRead = { async get() { throw Error('不应回源 SQLite'); } };
	const first = pages.stage(tx);
	const stamp = await first.write(0, [1]);
	first.afterCommit();
	const update = pages.stage(tx);
	await update.write(0, [2]);
	assert.deepEqual(await pages.read(noRead, 0, stamp), [1]);
	const remove = pages.stage(tx);
	await remove.remove(0);
	assert.deepEqual(await pages.read(noRead, 0, stamp), [1]);
	remove.afterCommit();
	assert.equal(await pages.read({ async get() {} }, 0, stamp), undefined);
});

test('生产中同模块收到第二个 UUID，两阶段提交后仍在下一格处理', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: 10 * tick });
	const a = crypto.randomUUID(), b = crypto.randomUUID();
	const h = harness([{ uuid: a, r: tick, p: 5 * tick, start: 0, x: 3 }]);
	const refresh = uuid => h.check('refresh', String(Date.now()), { 'X-Inspection-Device': uuid });
	await h.check();
	await h.run();
	await refresh(a);
	const get = h.storage.get;
	let notified = false;
	h.storage.get = async key => {
		if (!notified && key === 'inspection:index') {
			notified = true;
			await refresh(b);
		}
		return get(key);
	};
	t.mock.timers.setTime(11 * tick);
	await h.run();
	assert.deepEqual(h.batches, [1]);
	assert.deepEqual((await h.storage.get()).dirty['device.inspection'].ids, [a, b]);
	assert.equal(await h.storage.getAlarm(), 12 * tick);
	t.mock.timers.setTime(12 * tick);
	await h.run();
	assert.deepEqual((await h.storage.get()).dirty['device.inspection'].ids, []);
	assert.equal(h.calls(), 2);
	assert.equal(await h.storage.getAlarm(), 16 * tick);
});
