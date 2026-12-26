import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { getPlatformProxy } from 'wrangler';
import { migrate } from './migrate.mjs';
import {
	readCategory, readCategoryFresh, readSetting, readSettingFresh, resetSetting, saveSetting
} from '../src/lib/server/storage/index.ts';

let proxy, db;
before(async () => {
	proxy = await getPlatformProxy({ persist: false, remoteBindings: false });
	db = proxy.env.DB;
	await migrate(db);
});
after(async () => proxy?.dispose());

function memoryCache() {
	const entries = new Map();
	const calls = [];
	return {
		entries, calls,
		async get(key) { calls.push(['get', key]); return entries.get(key) ?? null; },
		async put(key, value, options) {
			calls.push(['put', key, options.expirationTtl]);
			entries.set(key, value);
		},
		async delete(key) { calls.push(['delete', key]); entries.delete(key); }
	};
}

const probeKey = 'settings:v2:probe';
const key = 'offline_timeout_s';

test('联合主键隔离同名设置，整类与单键共享缓存，强制读取绕过旧值', async () => {
	const CACHE = memoryCache();
	const env = { DB: db, CACHE };
	await db.prepare("INSERT INTO board_settings(category,key,value,updated_at) VALUES ('other',?,'42',0)")
		.bind(key).run();
	CACHE.entries.set('probe:v1:settings', '旧版');
	assert.deepEqual(await readSetting(env, 'probe', key), { value: 900, revision: 0 });
	assert.deepEqual(CACHE.calls.splice(0), [['get', probeKey]]);
	const initial = await readCategory(env, 'probe');
	assert.equal(initial.revisions[key], 0);
	assert.deepEqual(CACHE.calls.splice(0), [['get', probeKey], ['put', probeKey, 3600]]);
	assert.deepEqual(JSON.parse(CACHE.entries.get(probeKey)), { category: 'probe', rows: [] });
	const stale = CACHE.entries.get(probeKey);
	assert.ok(await saveSetting(env, 'probe', key, 300, 0));
	assert.deepEqual(CACHE.calls.splice(0), [['delete', probeKey]]);
	assert.equal(await saveSetting(env, 'probe', key, 100, 0), false);
	assert.deepEqual(CACHE.calls, []);

	// 旧节点仍可命中旧缓存，管理端的两种强制读取都不能依赖它。
	CACHE.entries.set(probeKey, stale);
	const cachedOnly = { CACHE, DB: { prepare() { assert.fail('命中 KV 时不应查询 D1'); } } };
	assert.deepEqual(await readCategory(cachedOnly, 'probe'), initial);
	assert.equal((await readSetting(cachedOnly, 'probe', key)).value, 900);
	assert.equal((await readCategoryFresh(db, 'probe')).values[key], 300);
	assert.deepEqual(await readSettingFresh(db, 'probe', key), { value: 300, revision: 1 });
	assert.equal(CACHE.entries.get(probeKey), stale);
	assert.ok(await resetSetting(env, 'probe', key, 1));
	assert.deepEqual(await readSetting(env, 'probe', key), { value: 900, revision: 2 });
	assert.equal(await db.prepare("SELECT value FROM board_settings WHERE category='other' AND key=?")
		.bind(key).first('value'), '42');
	assert.equal(CACHE.entries.get('probe:v1:settings'), '旧版');
});

test('单键未命中只读目标行，损坏的 D1 同类记录仅阻止整类读取', async () => {
	const env = { DB: db, CACHE: memoryCache() };
	await db.prepare("INSERT INTO board_settings(category,key,value,updated_at) VALUES ('probe','history_fields','42',0)").run();
	try {
		assert.equal((await readSetting(env, 'probe', key)).value, 900);
		assert.equal(env.CACHE.entries.size, 0);
		await assert.rejects(readCategory(env, 'probe'), TypeError);
		await assert.rejects(readSettingFresh(db, 'probe', 'history_fields'), TypeError);
	} finally {
		await db.prepare("DELETE FROM board_settings WHERE category='probe' AND key='history_fields'").run();
	}
});

test('动态类别支持任意单键和整类直读，固定配置写入仍受保护，KV 异常回源', async () => {
	const CACHE = memoryCache();
	const env = { DB: db, CACHE };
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
	await assert.rejects(saveSetting(env, 'probe', key, 0, 0), RangeError);
	assert.deepEqual(CACHE.calls, []);
	CACHE.entries.set(probeKey, JSON.stringify({ category: 'other', rows: [{ key, value: '1', revision: 1 }] }));
	assert.equal((await readCategory(env, 'probe')).values[key], 900);
	const fail = async () => { throw Error('KV unavailable'); };
	const offline = { DB: db, CACHE: { get: fail, put: fail, delete: fail } };
	const { revision } = await readSetting(offline, 'probe', key);
	assert.ok(await resetSetting(offline, 'probe', key, revision));
	assert.equal((await readCategory(offline, 'probe')).revisions[key], revision + 1);
});

test('会话缓存只保留允许字段，完整会话与限流窗口强制直读 D1', async () => {
	const { readSessionFresh, readSessionView, readLoginLimitFresh } =
		await import('../src/lib/server/storage/auth-state.ts');
	const sid = crypto.randomUUID();
	const CACHE = memoryCache();
	const env = { DB: db, CACHE };
	const now = Math.floor(Date.now() / 1000);
	const summary = {
		version: 1, credential_version: 'test', mode: 'cookie', remember: true, expires_at: now + 600
	};
	const row = { ...summary, created_at: now, refresh_hash: 'A'.repeat(43), generation: 2 };
	const insert = db.prepare('INSERT INTO board_settings(category,key,value,updated_at) VALUES (?,?,?,0)');
	await insert.bind('auth_session', sid, JSON.stringify(row)).run();
	assert.equal(await readSessionView(env, sid, 'old'), null);
	assert.equal(CACHE.entries.size, 0);
	assert.deepEqual(await readSessionView(env, sid, 'test'), summary);
	const cacheKey = 'auth:v1:test:' + sid;
	assert.deepEqual(CACHE.calls.at(-1), ['put', cacheKey, 60]);
	assert.deepEqual(JSON.parse(CACHE.entries.get(cacheKey)), { sid, ...summary });
	assert.deepEqual(await readSessionFresh(db, sid), { value: row, revision: 1 });
	await db.prepare("DELETE FROM board_settings WHERE category='auth_session' AND key=?").bind(sid).run();
	assert.deepEqual(await readSessionView(env, sid, 'test'), summary);
	assert.equal(await readSessionFresh(db, sid), null);
	CACHE.entries.set(cacheKey, JSON.stringify({ ...summary, sid, expires_at: now }));
	assert.equal(await readSessionView(env, sid, 'test'), null);
	const limit = { window_start: now, attempts: 1 };
	await insert.bind('auth_limit', 'global', JSON.stringify(limit)).run();
	assert.deepEqual(await readLoginLimitFresh(db, 'global'), { value: limit, revision: 1 });
	await assert.rejects(readLoginLimitFresh(db, 'invalid'), TypeError);
});

test('按元素缓存只保留满额解禁时间，失效和缺失时直读，不能用缓存计数', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
	const { readLoginBlockedUntil, readLoginLimitFresh } = await import('../src/lib/server/storage/auth-state.ts');
	const CACHE = memoryCache();
	const env = { DB: db, CACHE };
	const source = 'ip.' + 'B'.repeat(43);
	const cacheKey = 'auth:v1:limit:' + source;
	const start = Math.floor(Date.now() / 60000) * 60;
	const write = attempts => db.prepare(`INSERT OR REPLACE INTO board_settings(category,key,value,updated_at)
		VALUES ('auth_limit',?,?,0)`).bind(source, JSON.stringify({ window_start: start, attempts })).run();
	assert.equal(await readLoginBlockedUntil(env, source), null);
	await write(4);
	assert.equal(await readLoginBlockedUntil(env, source), null);
	assert.equal(CACHE.entries.size, 0);
	await write(5);
	assert.equal(await readLoginBlockedUntil(env, source), start + 60);
	assert.equal(CACHE.entries.get(cacheKey), String(start + 60));
	assert.deepEqual(CACHE.calls.at(-1), ['put', cacheKey, 65]);
	const noDB = { DB: { prepare() { assert.fail('封禁提示命中时不应回源'); } }, CACHE };
	assert.equal(await readLoginBlockedUntil(noDB, source), start + 60);
	await write(1);
	assert.equal((await readLoginLimitFresh(db, source)).value.attempts, 1);
	for (const invalid of [String(start), String(start + 120), 'broken']) {
		CACHE.entries.set(cacheKey, invalid);
		assert.equal(await readLoginBlockedUntil(env, source), null);
	}
	await assert.rejects(readLoginBlockedUntil(env, 'bad'), TypeError);
});

test('修改默认策略即可切换普通单项缓存、整类缓存和无缓存', async () => {
	const { settingsCachePolicy } = await import('../src/lib/server/storage/settings.ts');
	const category = 'example';
	const CACHE = memoryCache();
	const env = { DB: db, CACHE };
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
		CACHE.calls.length = 0;
		assert.equal((await readSetting(env, category, 'test')).value, 3);
		assert.equal((await readCategory(env, category)).values.test, 3);
		assert.deepEqual(CACHE.calls, []);
	} finally {
		delete settingsCachePolicy[category];
	}
});
