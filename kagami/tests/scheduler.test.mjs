import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcile, select, forecast } from '../src/lib/server/inspection/plan.ts';
import { InspectionScheduler } from '../src/lib/server/inspection/scheduler.ts';

const tick = 60000;
const make = (id, cost = 8) => ({ id, type: 'test', cost, interval: 5, priority: 5, version: 1 });

test('相同周期自动错峰，声明同步保留已到期进度，删除缺项', () => {
	const initial = Array.from({ length: 5 }, (_, i) => make(String(i)));
	const tasks = reconcile([], initial, tick, 0);
	assert.deepEqual(tasks.map(t => t.due), [1, 2, 3, 4, 5].map(i => i * tick));
	assert.equal(forecast(tasks, tick, 0).peak_planned, 8);
	tasks[0].failures = 1;
	assert.deepEqual(reconcile(tasks, initial.slice(0, 4), tick, 2 * tick), tasks.slice(0, 4));
	assert.throws(() => reconcile([], [make('a'), make('a')], tick, 0));
	assert.throws(() => reconcile([], [make('a', 91)], tick, 0));
});

test('优先保障巡查，等待加分，跳过成本超过余额的任务', () => {
	const row = (id, cost, due) => ({ ...make(id, cost), due, retryAt: 0, failures: 0 });
	const tasks = [row('large', 20, 9000), row('old', 40, 1000), row('small', 10, 10000),
	{ ...row('system', 40, 10000), type: 'device.inspection' }];
	const result = select(tasks, 10000, 1000);
	assert.deepEqual(result.chosen.map(t => t.id), ['system', 'old', 'small']);
	assert.equal(result.deferred, 1);
	assert.equal(result.used, 100);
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
	let interval = 60, count = 0, fail = false;
	const batches = [];
	const DB = {
		async batch(statements) {
			batches.push(JSON.parse(statements[1].input).length);
			return [{}, { meta: { changes: batches.at(-1) } }];
		},
		prepare() {
			return {
				bind(input) { this.input = input; return this; },
				async all() {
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
		change: n => { interval = n; },
		check: (action = 'check', body = String(Date.now())) => instance.fetch(new Request('https://scheduler/' + action, { method: 'POST', body })),
		health: async () => (await instance.fetch(new Request('https://scheduler/health'))).json(),
		async run() { wake = null; await instance.alarm(); }
	};
}

test('Cron 补启动、重复提醒和恢复 Alarm，读健康度不写入，休眠丢弃统计', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: tick * 10 });
	const h = harness();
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
	assert.equal((await h.health()).recent.completed, 1);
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
	const h = harness();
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
		assert.equal((await h.storage.get()).inspection.pending, Math.max(0, 61 - 30 * (i - 10)));
		if (i === 12) assert.ok((await h.health()).reasons.includes('BACKLOG'));
	}
	assert.deepEqual(h.batches, [30, 30, 1]);
	assert.equal((await h.health()).status, 'ok');
});
