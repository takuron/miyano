import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedUrls, probeHttp, publicUrl } from '../src/lib/server/inspection/http-probe.ts';
import { dueRound, HttpPhases } from '../src/lib/server/inspection/http-phases.ts';

const url = 'https://service.example.test/health';

test('固定公网 HTTPS 主机及路径，许可异常时整体拒绝', () => {
	assert.equal(publicUrl('https://SERVICE.example.test.:443/health'), url);
	for (const value of ['http://a.test/', 'https://localhost', 'https://sub.localhost', 'https://0x7f000001',
		'https://127.1', 'https://[::1]', 'https://10.0.0.1/', 'https://metadata.google.internal',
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

test('轮号直接推导非整数倍周期，跳轮不补发，长周期相位均衡且空位复用', () => {
	const tick = 60000;
	for (const [seconds, expected] of [[60, [0, 1, 2, 3]], [90, [0, 1, 3, 4]], [125, [0, 2, 4, 6]],
		[300, [0, 5, 10, 15]], [3600, [0, 60, 120, 180]], [86400, [0, 1440, 2880, 4320]]]) {
		const clock = { period: seconds * 1000, origin: 0, through: -1 };
		const rounds = [];
		for (let i = 0; rounds.length < 4; i++) if (dueRound(clock, i, tick).due) rounds.push(i);
		assert.deepEqual(rounds, expected);
		assert.ok(dueRound(clock, 100000, tick).due);
		assert.ok(!dueRound(clock, 100000, tick).due);
	}
	const clocks = [], phases = new HttpPhases(tick, []);
	for (let i = 0; i < 120; i++) {
		const origin = phases.choose('host', 0, 3600000);
		const clock = { origin, host: 'host', period: 3600000 };
		phases.add(clock);
		clocks.push(clock);
	}
	for (let i = 1; i <= 60; i++) assert.equal(clocks.filter(c => c.origin === i * tick).length, 2);
	clocks.splice(17, 1);
	assert.equal(new HttpPhases(tick, clocks).choose('host', 0, 3600000), 18 * tick);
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
