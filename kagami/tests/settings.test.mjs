import { memoryCache } from './edge-cache.mjs';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { getPlatformProxy } from 'wrangler';
import { migrate } from './migrate.mjs';
import {
	readCategory, readCategoryFresh, readSetting, readSettingFresh, resetSetting, saveSetting
} from '../src/lib/server/storage/index.ts';

let proxy, db;
before(async () => {
	proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: false, remoteBindings: false });
	db = proxy.env.DB;
	await migrate(db);
});
after(async () => proxy?.dispose());

const probeKey = 'settings:v2:probe';
const key = 'collection_categories';

test('联合主键隔离同名设置，整类与单键共享缓存，强制读取绕过旧值', async () => {
	const local = memoryCache();
	const env = { DB: db, cache: local.cache };
	await db.prepare("INSERT INTO board_settings(category,key,value,updated_at) VALUES ('other',?,'42',0)")
		.bind(key).run();
	local.entries.set('probe:v1:settings', '旧版');
	assert.deepEqual(await readSetting(env, 'probe', key), { value: [], revision: 0 });
	assert.deepEqual(local.calls.splice(0), [['get', probeKey]]);
	const initial = await readCategory(env, 'probe');
	assert.equal(initial.revisions[key], 0);
	assert.deepEqual(local.calls.splice(0), [['get', probeKey], ['put', probeKey, 3600]]);
	assert.deepEqual(JSON.parse(local.entries.get(probeKey)), { category: 'probe', rows: [] });
	const stale = local.entries.get(probeKey);
	assert.ok(await saveSetting(env, 'probe', key, ['net'], 0));
	assert.deepEqual(local.calls.splice(0), [['delete', probeKey]]);
	assert.equal(await saveSetting(env, 'probe', key, ['platform'], 0), false);
	assert.deepEqual(local.calls, []);

	// 旧节点仍可命中旧缓存，管理端的两种强制读取都不能依赖它。
	local.entries.set(probeKey, stale);
	const cachedOnly = { cache: local.cache, DB: { prepare() { assert.fail('命中缓存时不应查询 D1'); } } };
	assert.deepEqual(await readCategory(cachedOnly, 'probe'), initial);
	assert.deepEqual((await readSetting(cachedOnly, 'probe', key)).value, []);
	assert.deepEqual((await readCategoryFresh(db, 'probe')).values[key], ['net']);
	assert.deepEqual(await readSettingFresh(db, 'probe', key), { value: ['net'], revision: 1 });
	assert.equal(local.entries.get(probeKey), stale);
	assert.ok(await resetSetting(env, 'probe', key, 1));
	assert.deepEqual(await readSetting(env, 'probe', key), { value: [], revision: 2 });
	assert.equal(await db.prepare("SELECT value FROM board_settings WHERE category='other' AND key=?")
		.bind(key).first('value'), '42');
	assert.equal(local.entries.get('probe:v1:settings'), '旧版');
});

test('单键未命中只读目标行，损坏的 D1 同类记录仅阻止整类读取', async () => {
	const local = memoryCache();
	const env = { DB: db, cache: local.cache };
	await db.prepare("INSERT INTO board_settings(category,key,value,updated_at) VALUES ('probe','history_fields','42',0)").run();
	try {
		assert.deepEqual((await readSetting(env, 'probe', key)).value, []);
		assert.equal(local.entries.size, 0);
		await assert.rejects(readCategory(env, 'probe'), TypeError);
		await assert.rejects(readSettingFresh(db, 'probe', 'history_fields'), TypeError);
	} finally {
		await db.prepare("DELETE FROM board_settings WHERE category='probe' AND key='history_fields'").run();
	}
});

test('动态类别支持任意单键和整类直读，固定配置写入仍受保护，缓存异常回源', async () => {
	const local = memoryCache();
	const env = { DB: db, cache: local.cache };
	for (const category of ['custom', 'auth_session', 'auth_limit', '__proto__']) {
		const arbitrary = '__proto__';
		assert.equal(await readSetting(env, category, arbitrary), null);
		await db.prepare("INSERT INTO board_settings(category,key,value,updated_at) VALUES (?,?,'42',0)")
			.bind(category, arbitrary).run();
		assert.deepEqual(await readSetting(env, category, arbitrary), { value: 42, revision: 1 });
		assert.deepEqual(await readSettingFresh(db, category, arbitrary), { value: 42, revision: 1 });
		const group = await readCategory(env, category);
		assert.equal(group.values[arbitrary], 42);
		assert.deepEqual(await readCategoryFresh(db, category), group);
		await assert.rejects(saveSetting(env, category, key, 20, 0), TypeError);
	}
	await assert.rejects(readSetting(env, 'probe', 'probe.summary_fields'), TypeError);
	await assert.rejects(saveSetting(env, 'probe', key, 0, 0), TypeError);
	assert.deepEqual(local.calls, []);
	local.entries.set(probeKey, JSON.stringify({ category: 'other', rows: [{ key, value: '1', revision: 1 }] }));
	assert.deepEqual((await readCategory(env, 'probe')).values[key], []);
	const fail = async () => { throw Error('Cache unavailable'); };
	local.api.match = local.api.put = local.api.delete = fail;
	const offline = env;
	const { revision } = await readSetting(offline, 'probe', key);
	assert.ok(await resetSetting(offline, 'probe', key, revision));
	assert.equal((await readCategory(offline, 'probe')).revisions[key], revision + 1);
});

test('会话直读且只返回允许字段，完整会话与限流窗口强制直读 D1', async () => {
	const { readSessionFresh, readSessionView, readLoginLimitFresh } =
		await import('../src/lib/server/storage/auth-state.ts');
	const sid = crypto.randomUUID();
	const local = memoryCache();
	const env = { DB: db, cache: local.cache };
	const now = Math.floor(Date.now() / 1000);
	const summary = {
		version: 1, credential_version: 'test', mode: 'cookie', remember: true, expires_at: now + 600
	};
	const row = { ...summary, created_at: now, refresh_hash: 'A'.repeat(43), generation: 2 };
	const insert = db.prepare('INSERT INTO board_settings(category,key,value,updated_at) VALUES (?,?,?,0)');
	await insert.bind('auth_session', sid, JSON.stringify(row)).run();
	assert.equal(await readSessionView(env, sid, 'old'), null);
	assert.equal(local.entries.size, 0);
	assert.deepEqual(await readSessionView(env, sid, 'test'), summary);
	assert.deepEqual(local.calls, []);
	assert.deepEqual(await readSessionFresh(db, sid), { value: row, revision: 1 });
	await db.prepare("DELETE FROM board_settings WHERE category='auth_session' AND key=?").bind(sid).run();
	assert.equal(await readSessionFresh(db, sid), null);
	assert.equal(await readSessionView(env, sid, 'test'), null);
	const limit = { window_start: now, attempts: 1 };
	await insert.bind('auth_limit', 'global', JSON.stringify(limit)).run();
	assert.deepEqual(await readLoginLimitFresh(db, 'global'), { value: limit, revision: 1 });
	await assert.rejects(readLoginLimitFresh(db, 'invalid'), TypeError);
});

test('按元素缓存只保留满额解禁时间，失效和缺失时直读，不能用缓存计数', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
	const { readLoginBlockedUntil, readLoginLimitFresh } = await import('../src/lib/server/storage/auth-state.ts');
	const local = memoryCache();
	const env = { DB: db, cache: local.cache };
	const source = 'ip.' + 'B'.repeat(43);
	const cacheKey = 'auth:v1:limit:' + source;
	const start = Math.floor(Date.now() / 60000) * 60;
	const write = attempts => db.prepare(`INSERT OR REPLACE INTO board_settings(category,key,value,updated_at)
		VALUES ('auth_limit',?,?,0)`).bind(source, JSON.stringify({ window_start: start, attempts })).run();
	assert.equal(await readLoginBlockedUntil(env, source), null);
	await write(4);
	assert.equal(await readLoginBlockedUntil(env, source), null);
	assert.equal(local.entries.size, 0);
	await write(5);
	assert.equal(await readLoginBlockedUntil(env, source), start + 60);
	assert.equal(local.entries.get(cacheKey), String(start + 60));
	assert.deepEqual(local.calls.at(-1), ['put', cacheKey, 65]);
	const noDB = { DB: { prepare() { assert.fail('封禁提示命中时不应回源'); } }, cache: local.cache };
	assert.equal(await readLoginBlockedUntil(noDB, source), start + 60);
	await write(1);
	assert.equal((await readLoginLimitFresh(db, source)).value.attempts, 1);
	for (const invalid of [String(start), String(start + 120), 'broken']) {
		local.entries.set(cacheKey, invalid);
		assert.equal(await readLoginBlockedUntil(env, source), null);
	}
	await assert.rejects(readLoginBlockedUntil(env, 'bad'), TypeError);
});

test('修改默认策略即可切换普通单项缓存、整类缓存和无缓存', async () => {
	const { settingsCachePolicy } = await import('../src/lib/server/storage/settings.ts');
	const category = 'example';
	const local = memoryCache();
	const env = { DB: db, cache: local.cache };
	const insert = db.prepare("INSERT INTO board_settings(category,key,value,updated_at) VALUES (?,?,'1',0)");
	await insert.bind(category, 'test').run();
	try {
		settingsCachePolicy[category] = { mode: 'entry', ttl: 120 };
		assert.deepEqual(await readSetting(env, category, 'test'), { value: 1, revision: 1 });
		await db.prepare("UPDATE board_settings SET value='2',revision=2 WHERE category=?").bind(category).run();
		assert.equal((await readSetting(env, category, 'test')).value, 1);
		assert.equal((await readSettingFresh(db, category, 'test')).value, 2);
		assert.equal((await readCategory(env, category)).values.test, 2);
		settingsCachePolicy[category] = { mode: 'category', ttl: 90 };
		await readCategory(env, category);
		await db.prepare("UPDATE board_settings SET value='3',revision=3 WHERE category=?").bind(category).run();
		assert.equal((await readSetting(env, category, 'test')).value, 2);
		assert.equal((await readCategoryFresh(db, category)).values.test, 3);
		settingsCachePolicy[category] = { mode: 'none' };
		local.calls.length = 0;
		assert.equal((await readSetting(env, category, 'test')).value, 3);
		assert.equal((await readCategory(env, category)).values.test, 3);
		assert.deepEqual(local.calls, []);
	} finally {
		delete settingsCachePolicy[category];
	}
});

test('同一命名空间按来源隔离，缓存不可用时仍能读取 D1', async () => {
	const { edgeCache } = await import('../src/lib/server/storage/edge-cache.ts');
	const { cache, entries } = memoryCache();
	const other = edgeCache('https://other.test');
	await cache.put(probeKey, 'a', 60);
	await other.put(probeKey, 'b', 60);
	await other.delete(probeKey);
	assert.equal(await cache.get(probeKey), 'a');
	assert.equal(await other.get(probeKey), null);
	assert.equal(entries.size, 1);
	globalThis.caches.open = async () => { throw Error('disabled'); };
	const offline = { DB: db, cache: edgeCache('https://board.test') };
	assert.deepEqual(await readCategory(offline, 'probe'), await readCategoryFresh(db, 'probe'));
});

test('调度周期为正整数秒，仅成功提交后提醒，重置为 60 秒', async () => {
	let calls = 0;
	const env = {
		DB: db, SCHEDULER: {
			getByName() {
				return { async fetch() { calls++; return Response.json({ ok: true }); } };
			}
		}
	};
	const args = ['scheduler', 'tick_s'];
	assert.deepEqual(await readSettingFresh(db, ...args), { value: 60, revision: 0 });
	for (const bad of [0, 1.5, -1, '30', Number.MAX_SAFE_INTEGER]) {
		await assert.rejects(saveSetting(env, ...args, bad, 0), RangeError);
	}
	assert.equal(await saveSetting(env, ...args, 30, 0), true);
	assert.equal(await saveSetting(env, ...args, 5, 0), false);
	assert.equal(calls, 1);
	assert.deepEqual(await readSettingFresh(db, ...args), { value: 30, revision: 1 });
	assert.equal(await resetSetting(env, ...args, 1), true);
	assert.equal(calls, 2);
	assert.deepEqual(await readSettingFresh(db, ...args), { value: 60, revision: 2 });
});
test('HTTP 探测阈值缺行取默认值，按版本修改和重置，拒绝非法及并发冲突组合', async () => {
	const env = { DB: db };
	const category = 'http_check';
	const initial = await readCategoryFresh(db, category);
	assert.deepEqual(initial.values, { degrade_ms: 500, timeout_ms: 5000 });
	assert.deepEqual(initial.revisions, { degrade_ms: 0, timeout_ms: 0 });
	for (const bad of [0, -1, 1.1, '400', 25001]) {
		await assert.rejects(saveSetting(env, category, 'timeout_ms', bad, 0), RangeError);
	}
	await assert.rejects(saveSetting(env, category, 'degrade_ms', 5000, 0), RangeError);
	await assert.rejects(saveSetting(env, category, 'timeout_ms', 499, 0), RangeError);
	await assert.rejects(saveSetting(env, category, 'other', 10, 0), TypeError);
	const results = await Promise.allSettled([
		saveSetting(env, category, 'degrade_ms', 2000, 0),
		saveSetting(env, category, 'timeout_ms', 1500, 0)
	]);
	assert.equal(results.filter(r => r.value === true).length, 1);
	const { revisions, values } = await readCategory(env, category);
	assert.ok(values.degrade_ms < values.timeout_ms);
	const saved = revisions.degrade_ms ? 'degrade_ms' : 'timeout_ms';
	assert.equal(await saveSetting(env, category, saved, initial.values[saved], 0), false);
	assert.equal(await resetSetting(env, category, saved, 1), true);
	assert.deepEqual(await readSettingFresh(db, category, saved), { value: initial.values[saved], revision: 2 });
	await db.prepare("UPDATE board_settings SET value=? WHERE category=? AND key=?")
		.bind(saved === 'degrade_ms' ? '5000' : '500', category, saved).run();
	await assert.rejects(readCategoryFresh(db, category), RangeError);
});
