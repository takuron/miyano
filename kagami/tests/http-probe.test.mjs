import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedUrls, probeHttp, publicUrl } from '../src/lib/server/inspection/http-probe.ts';
import { dueRound, httpPeriod, allocatePhases } from '../src/lib/server/inspection/http-phases.ts';

const url = 'https://service.example.test/health';

test('固定公网 HTTPS 主机及路径，许可异常时整体拒绝', () => {
	assert.equal(publicUrl('https://SERVICE.example.test.:443/health'), url);
	for (const value of ['http://a.test/', 'https://localhost', 'https://sub.localhost', 'https://0x7f000001',
		'https://127.1', 'https://0177.0.0.1', 'https://2130706433', 'https://0x7f.0.0.1',
		'https://[::1]', 'https://10.0.0.1/', 'https://metadata.google.internal',
		'https://user@a.test', 'https://a.test:8443', url + '#', url + '?', url + '/%2e./secret']) {
		assert.equal(publicUrl(value), null, value);
		assert.equal(allowedUrls(JSON.stringify([url, value])).size, 0);
	}
	assert.equal(allowedUrls('oops').size, 0);
	assert.deepEqual([...allowedUrls(JSON.stringify([url]))], [url]);
});

test('固定 User-Agent、禁用跳转和缓存，严格限制正文、类型与重复键', async t => {
	let body, code = 200;
	const requests = [];
	t.mock.method(globalThis, 'fetch', async (target, options) => {
		requests.push(options);
		return new Response(body, { status: code });
	});
	for (const [text, expected] of [
		['{"status":0}', [8, 8, 4]], ['{"status":"ok"}', [8, 4, 8]],
		['{"status":1e-400}', [8, 4, 4]], ['{"status": -0.00e+2}', [8, 8, 4]],
		['{"status":false}', [8, 4, 4]], ['{"status":"0"}', [8, 4, 4]],
		['{"status":"OK"}', [8, 4, 4]], ['{"status":"ok "}', [8, 4, 4]],
		['{"status":2,"sta\\u0074us":0}', [8, 4, 4]], ['[{"status":0}]', [8, 4, 4]],
		['{"inner":{"status":0},"status":"ok"}', [8, 4, 8]],
		['{"status":0}'.padEnd(16384), [8, 8, 4]], ['{"status":0}'.padEnd(16385), [8, 4, 4]],
		[new Uint8Array([0xff]), [8, 4, 4]], [null, [8, 4, 4]]
	]) {
		body = text;
		assert.deepEqual(await Promise.all([0, 101, 102].map(async style => (await probeHttp(url, style)).status)), expected);
	}
	for (code of [302, 403, 429, 500, 504]) {
		const point = await probeHttp(url, 0);
		assert.equal(point.status, 4);
		assert.equal(point.code, code);
	}
	for (const opts of requests) {
		assert.equal(opts.method, 'GET');
		assert.equal(opts.redirect, 'manual');
		assert.equal(opts.cache, 'no-store');
		assert.deepEqual(opts.headers, { 'User-Agent': 'MiyaNoKagami-HTTP-Probe/1.0' });
	}
});

test('共用五秒期限，头前超时、正文超时和拒绝连接可区分，实际时间不随完成改变', async t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000003000 });
	let mode = 'connect';
	t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
		if (mode === 'refused') throw Error();
		if (mode === 'connect') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error())));
		return new Response(new ReadableStream({ start(c) { signal.addEventListener('abort', () => c.error(Error())); } }));
	});
	for (mode of ['connect', 'body']) {
		const start = Date.now();
		const result = probeHttp(url, 101);
		await Promise.resolve();
		t.mock.timers.tick(5000);
		assert.deepEqual(await result, { status: 0, code: mode === 'body' ? 200 : null, started: start, until: 0 });
	}
	assert.equal((await probeHttp(url, 0)).status, 8);
	mode = 'refused';
	assert.equal((await probeHttp(url, 0)).status, 4);
});

test('舍入为整数轮，跳轮合并，冷启动不追补且严格返回下一轮命中', () => {
	const tick = 60000;
	for (const [seconds, expected] of [[60, 1], [70, 1], [90, 2], [125, 2], [300, 5], [3600, 60], [86400, 1440]]) {
		const period = httpPeriod(seconds, tick);
		assert.equal(period, expected);
		const clock = { period, phase: period - 1 };
		assert.deepEqual(dueRound(clock, period - 1, tick), { due: true, next: (2 * period - 1) * tick });
		assert.equal(dueRound(clock, period * 4, tick, 0).due, true);
		assert.equal(dueRound(clock, period * 4, tick, period * 4).due, false);
		assert.equal(dueRound(clock, period * 4, tick).due, period === 1);
	}
	assert.equal(httpPeriod(60, 120000), 1);
	assert.throws(() => dueRound({ period: 1, phase: 0 }, Number.MAX_SAFE_INTEGER, tick), RangeError);
});

function allocate(n, period, round = 0, recent = new Set()) {
	const clocks = new Map();
	allocatePhases(clocks, Array.from({ length: n }, (_, i) =>
		({ id: String(i), host: 'host', activated: 0, period })), recent, round, 60000);
	return clocks;
}

test('稳定错峰、填空、长周期稀疏存储和最近两轮避让', () => {
	const clocks = allocate(120, 60);
	assert.deepEqual(clocks, allocate(120, 60, 45123));
	for (let i = 0; i < 60; i++) assert.equal([...clocks.values()].filter(c => c.phase === i).length, 2);
	const removed = clocks.get('17');
	clocks.delete('17');
	const added = { ...removed, id: 'replacement', phase: -1 };
	allocatePhases(clocks, [added], new Set(), 777, 60000);
	assert.equal(added.phase, removed.phase);
	const round = added.phase + 600;
	const shifted = allocate(120, 60, round, new Set(['17']));
	assert.notEqual(shifted.get('17').phase, added.phase);
	for (const [id, clock] of shifted) if (id !== '17') assert.deepEqual(clock, clocks.get(id));
	assert.equal(allocate(1, 1, 10, new Set(['0'])).get('0').phase, 0);
	assert.equal(allocate(1, 2 ** 38).size, 1);
});

test('同负载时优先避开同主机和其他周期的首轮冲突', () => {
	const clocks = new Map([['a', { period: 2, phase: 0, host: 'h' }], ['b', { period: 2, phase: 1, host: 'b' }]]);
	allocatePhases(clocks, [{ id: 'c', period: 2, host: 'h', activated: 0 }], new Set(), 0, 60000);
	assert.equal(clocks.get('c').phase, 1);
	allocatePhases(clocks, [{ id: 'd', period: 4, host: 'x', activated: 0 }], new Set(), 0, 60000);
	assert.equal(clocks.get('d').phase % 2, 0);
});
test('达到降级和超时阈值即切换状态，JSON 计入正文时间，风格 0 以响应头为准', async t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000003000 });
	let delay = 0;
	t.mock.method(globalThis, 'fetch', async () => {
		t.mock.timers.tick(delay);
		return Response.json({ status: 0 });
	});
	for (const [ms, status] of [[499, 8], [500, 4], [4999, 4], [5000, 0]]) {
		delay = ms;
		assert.equal((await probeHttp(url, 0)).status, status);
	}
	const custom = { degrade_ms: 100, timeout_ms: 250 };
	delay = 99;
	assert.equal((await probeHttp(url, 101, custom)).status, 8);
	delay = 100;
	assert.equal((await probeHttp(url, 101, custom)).status, 4);
	let stream;
	globalThis.fetch.mock.mockImplementation(async (_, { signal }) => new Response(new ReadableStream({
		start(c) { stream = c; signal.addEventListener('abort', () => c.error(Error())); }
	})));
	assert.equal((await probeHttp(url, 0, custom)).status, 8);
	const slow = probeHttp(url, 102, custom);
	await Promise.resolve();
	t.mock.timers.tick(120);
	stream.enqueue(new TextEncoder().encode('{"status":"ok"}'));
	stream.close();
	assert.equal((await slow).status, 4);
	const stuck = probeHttp(url, 101, custom);
	await Promise.resolve();
	t.mock.timers.tick(250);
	const point = await stuck;
	assert.equal(point.status, 0);
	assert.equal(point.code, 200);
});
