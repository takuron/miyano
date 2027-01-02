import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import { getPlatformProxy } from 'wrangler';
import { migrate } from './migrate.mjs';
import { apiRequest, apiClient } from '../src/lib/server/api/router.ts';
import { registerDevice, commitReport } from '../src/lib/server/storage/index.ts';
import { saveCheck, recordCheck } from '../src/lib/server/storage/http-checks.ts';
import { writePoints } from '../src/lib/server/storage/inspection.ts';
import { InspectionScheduler } from '../src/lib/server/inspection/scheduler.ts';
import { matchEvents, dispatchNotifications } from '../src/lib/server/notification/queue.ts';

const root = '/api/v1/admin/notifications/';
const target = randomUUID();
const start = Math.floor(Date.now() / 60000) * 60 - 3600;
const telegram = { name: '群', enabled: true, type: 'telegram', chat_id: '-1234', bot_token: '1234:test_only' };
const email = { name: '邮件', enabled: true, type: 'cloudflare_email', account_id: 'a'.repeat(32),
	from: 'from@example.com', to: 'to@example.com', api_token: 'mail_test_only' };
const origin = 'https://board.test';
const auth = '/api/v1/auth/';
let proxy, db, env, bearer;

before(async () => {
	proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: false, remoteBindings: false });
	db = proxy.env.DB;
	await migrate(db);
});
after(async () => proxy?.dispose());
beforeEach(async () => {
	await db.batch(['notification_channels','http_checks','probe_devices','internal_events','board_settings']
		.map(table => db.prepare('DELETE FROM ' + table)));
	await registerDevice(db, target, randomBytes(32), { version: 1, bytes: randomBytes(32) });
	const salt = randomBytes(16);
	const b64 = bytes => bytes.toString('base64').replace(/=+$/, '');
	env = {
		DB: db, ADMIN_USERNAME: 'admin', ADMIN_JWT_SECRET: randomBytes(32).toString('base64'),
		ADMIN_PASSWORD_PHC: '$pbkdf2-sha256$i=10000,l=32$' + b64(salt) + '$' +
			b64(pbkdf2Sync('test', salt, 10000, 32, 'sha256')),
		NOTIFICATION_MASTER_KEY_V1: randomBytes(32).toString('base64')
	};
	bearer = await login('bearer');
});

function request(url, body, headers = bearer) {
	return new Request(origin + url, {
		method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...headers },
		body: typeof body === 'string' ? body : JSON.stringify(body)
	});
}
async function login(mode) {
	const res = await apiRequest(request(auth + 'login', { username: 'admin', password: 'test', mode }, { origin }), env);
	assert.equal(res.status, 200);
	return mode === 'cookie' ? { Cookie: res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') } :
		{ Authorization: 'Bearer ' + (await res.json()).data.access_token };
}
function memory() {
	const data = new Map();
	return {
		data, async get(k) { return structuredClone(data.get(k)); },
		async put(k, v) { data.set(k, structuredClone(v)); },
		async delete(k) { data.delete(k); },
		async transaction(fn) { return fn(this); },
		async setAlarm(t) { this.alarm = t; }, async deleteAlarm() { this.alarm = null; },
		async getAlarm() { return this.alarm; }
	};
}

async function call(path, body, status = 200, headers = bearer) {
	const response = await apiRequest(request(root + path, body, headers), env);
	assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
	const result = await response.json();
	assert.equal(response.status, status, path + ' ' + result.error?.code);
	return result.data;
}

const report = (minutes, status, message) => commitReport(db, target, 1, {
	status, reported_at: start + minutes * 60, received_ms: (start + minutes * 60) * 1000,
	data: message ? [{ k: 'message', v: message }] : []
});
const events = async () => (await call('events')).items.reverse().map(e => e.event_type);
const create = async config => (await call('channels/create', config)).item.id;
const bind = async (channel_id, sub = [101, 107]) => (await call('bindings/create',
	{ enabled: true, device_uuid: target, channel_id, events: sub })).item.id;
const dispatch = n => dispatchNotifications(env, n, Date.now() + 45000);

test('首条基线、公告变更、重发、清空和重新发布，补点不改变声明', async () => {
	await report(0, 8, 'A');
	await report(1, 8, 'A');
	await report(2, 4, 'B');
	assert.deepEqual(await events(), [107, 101, 107]);
	await db.prepare('UPDATE probe_latest SET t1=NULL,t2=NULL,t3=NULL').run();
	await report(3, 4);
	await report(4, 8, 'B');
	assert.equal(await report(4, 0, 'C'), 'ignored');
	const r = (start + 240) * 1000;
	const point = k => [target, r, 0, 300000, 3, k];
	const { written } = await writePoints(db, [point(3), point(2)], r + 1200000);
	assert.equal(written, 2);
	assert.deepEqual(await events(), [107, 101, 107, 104, 107, 101, 103]);
	assert.equal(await db.prepare('SELECT status FROM probe_latest').first('status'), 8);
	await db.prepare('UPDATE probe_latest SET t1=NULL,t2=NULL,t3=NULL').run();
	await report(19, 8, 'B');
	assert.deepEqual(await events(), [107, 101, 107, 104, 107, 101, 103, 106]);
});

test('机器与 HTTP 六种有向变化，同分钟重复和旧点不产生反向事件', async () => {
	const config = { name: '站点', description: null, url: 'https://example.com/', enabled: true,
		interval_s: 60, style: 0, visibility: 0, sort_order: 0 };
	const row = await saveCheck(db, config);
	const point = (i, status) => recordCheck(db, row.public_id, 1,
		{ status, started: (start + i * 60) * 1000, code: 200, until: 0 });
	for (const [i, status] of [8, 4, 0, 8, 0, 4, 8].entries()) {
		await db.prepare('UPDATE probe_latest SET t1=NULL,t2=NULL,t3=NULL').run();
		await report(i, status);
		await point(i, status);
	}
	await point(6, 0);
	await point(-1, 0);
	assert.deepEqual(await events(), [101, 201, 103, 203, 106, 206, 102, 202, 105, 205, 104, 204]);
	await saveCheck(db, { ...config, style: 101 }, row);
	assert.equal(await db.prepare('SELECT last_logged_status FROM http_checks').first('last_logged_status'), null);
});

test('先改渠道配置再换令牌，凭证绑定换令牌时的渠道版本并能解密发送', async t => {
	const id = await create(telegram);
	const path = 'channels/' + id;
	const versions = () => db.prepare('SELECT revision,credential_revision FROM notification_channels WHERE id=?')
		.bind(id).first();
	const config = { ...telegram, silent: true, bot_token: undefined };
	await call(path + '/update', { ...config, revision: 1 });
	assert.deepEqual(await versions(), { revision: 2, credential_revision: 1 });
	await call(path + '/update', { ...config, revision: 2, bot_token: '999:new_key' });
	assert.deepEqual(await versions(), { revision: 3, credential_revision: 3 });
	const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
	assert.equal((await call(path + '/test', { revision: 3 })).state, 'sent');
	assert.ok(mock.mock.calls[0].arguments[0].includes('999:new_key'));
});

test('管理员渠道与订阅隔离，凭证只写，测试限流，按版本控制更新删除', async t => {
	await call('channels', undefined, 401, {});
	await call('channels/create', telegram, 403, { ...bearer, Origin: 'https://other.test' });
	const id = await create(telegram);
	const path = 'channels/' + id;
	const read = await apiClient(request('/admin'), env).notificationDetail('channels', id);
	assert.equal(read.status, 200);
	assert.equal(JSON.stringify(await read.json()).includes(telegram.bot_token), false);
	assert.equal((await call(path)).item.cipher, undefined);
	const subscription = await bind(id);
	await call('bindings/create', { device_uuid: target, enabled: true, channel_id: id, events: [201] }, 400);
	await call('bindings/create', { device_uuid: target, enabled: true, channel_id: id, events: [101] }, 409);
	const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
	await call(path + '/update', { ...telegram, bot_token: '999:new_key', revision: 1 });
	await call(path + '/update', { ...telegram, revision: 1 }, 409);
	await call(path + '/update', { ...telegram, revision: 2, bot_token: undefined });
	assert.equal((await call(path + '/test', { revision: 3 })).state, 'sent');
	await call(path + '/test', { revision: 3 }, 429);
	assert.ok(mock.mock.calls[0].arguments[0].includes('999:new_key'));
	await call(path + '/delete', { revision: 3 });
	await call('bindings/' + subscription, undefined, 404);
});

test('匹配游标不重发旧事件，两个渠道独立接受、限流与失租恢复', async t => {
	await report(0, 8, '旧公告');
	await bind(await create(email));
	await bind(await create(telegram));
	await report(1, 4);
	await matchEvents(db, Date.now());
	await matchEvents(db, Date.now());
	const logs = async () => (await call('deliveries')).items;
	assert.equal((await logs()).length, 2);
	const mock = t.mock.method(globalThis, 'fetch', async (url, opts) => {
		assert.equal(opts.redirect, 'manual');
		assert.ok(!opts.body.includes('旧公告'));
		if (url.includes('telegram.org')) return Response.json({ parameters: { retry_after: 120 } }, { status: 429 });
		return Response.json({ success: true, result: { queued: [email.to] } });
	});
	const now = Date.now();
	assert.equal(await dispatch(2), 2);
	assert.deepEqual((await logs()).map(v => v.state), ['retry']);
	assert.ok((await logs()).find(v => v.state === 'retry').due_ms >= now + 120000);
	assert.equal(await dispatch(2), 0);
	await db.prepare("UPDATE notification_outbox SET state='sending',lease='lost',due_ms=0 WHERE state='retry'").run();
	await db.prepare('UPDATE notification_channels SET retry_after=0').run();
	mock.mock.mockImplementation(async () => Response.json({ ok: true }));
	assert.equal(await dispatch(1), 1);
	assert.equal(mock.mock.callCount(), 3);
	assert.deepEqual(await logs(), []);
	assert.deepEqual(await events(), [107, 101]);
	await db.prepare("DELETE FROM board_settings WHERE category='notification'").run();
	await matchEvents(db, 0);
	assert.deepEqual(await logs(), []);
});

test('内部事件循环覆盖，只清除被覆盖事件的投递，队列不按序号淘汰', async () => {
	const channel = await create(telegram);
	const binding = await bind(channel);
	await report(0, 8, '旧公告');
	await matchEvents(db, 0);
	const first = (await call('events')).items[0].id;
	// 批量写入未订阅的事件，填满旧公告以外的全部槽位。
	await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<32767)
		INSERT INTO event_input(target_uuid,event_type) SELECT ?,104 FROM seq`).bind(target).run();
	assert.equal(await db.prepare('SELECT count(*) n FROM internal_events').first('n'), 32768);
	assert.equal((await call('deliveries')).items[0].event_id, first);
	await report(1, 8, '新公告');
	assert.equal(await db.prepare('SELECT count(*) n FROM internal_events').first('n'), 32768);
	assert.equal(await db.prepare('SELECT min(id) n FROM internal_events').first('n'), first + 1);
	assert.equal((await call('events')).items[0].message, '新公告');
	assert.deepEqual((await call('deliveries')).items, []);
	await db.prepare("UPDATE board_settings SET value=? WHERE category='notification' AND key='cursor'")
		.bind(String(first + 32767)).run();
	await matchEvents(db, 0);
	const job = (await call('deliveries')).items[0];
	assert.equal(job.event_id, first + 32768);
	await report(2, 8, '再一条');
	await db.prepare(`INSERT INTO notification_outbox(id,event_id,channel_id,binding_id,channel_revision,binding_revision,due_ms)
		VALUES (?,?,?,?,1,1,0)`).bind(job.id + 32768, first + 32769, channel, binding).run();
	assert.deepEqual((await call('deliveries')).items.map(j => j.id), [job.id + 32768, job.id]);
});

test('渠道接受时已经失租，旧发送者不能删除新租约的任务', async t => {
	await bind(await create(telegram));
	await report(0, 8, '公告');
	await matchEvents(db, 0);
	t.mock.method(globalThis, 'fetch', async () => {
		await db.prepare("UPDATE notification_outbox SET lease='renewed' WHERE state='sending'").run();
		return Response.json({ ok: true });
	});
	assert.equal(await dispatch(1), 1);
	assert.equal(await db.prepare('SELECT lease FROM notification_outbox').first('lease'), 'renewed');
});

test('保底唤醒恢复丢失提醒，HTTP 满批时只发一条，下一轮继续', async t => {
	const storage = memory();
	const now = Math.ceil(Date.now() / 60000) * 60000;
	await bind(await create(telegram), [101, 103, 107]);
	for (const host of ['a', 'b', 'c']) {
		await saveCheck(db, { name: host, description: null, url: 'https://' + host + '.example.com/',
			enabled: true, interval_s: 60, style: 0, sort_order: 0, visibility: 0 });
	}
	t.mock.timers.enable({ apis: ['Date'], now });
	env.HTTP_CHECK_ALLOWED_URLS = 'public';
	const scheduler = new InspectionScheduler({ storage }, env);
	const remind = path => scheduler.fetch(new Request('https://scheduler/' + path,
		{ method: 'POST', body: String(Date.now()) }));
	const sent = [];
	const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
		if (options.method === 'GET') return new Response(null);
		sent.push(JSON.parse(options.body).text);
		return Response.json({ ok: true });
	});
	await remind('check');
	await scheduler.alarm();
	await report(0, 8, '一');
	await report(1, 4, '二');
	// 丢弃事件提醒和本地计划，仅依赖重启后的保底检查。
	storage.data.clear();
	await remind('check');
	await scheduler.alarm();
	assert.equal(sent.length, 3);
	// 同批并行投递，异步解密完成的先后顺序不固定。
	assert.equal(sent.filter(text => text.includes('一')).length, 1);
	assert.equal(sent.filter(text => text.includes('二')).length, 1);
	await report(2, 0, '三');
	await remind('events');
	await remind('events');
	t.mock.timers.setTime(now + 60000);
	const restart = new InspectionScheduler({ storage }, env);
	await restart.alarm();
	assert.equal(sent.length, 4);
	assert.equal(mock.mock.callCount(), 7);
	const plan = await storage.get('schedule');
	assert.equal(plan.queues['notification.send'].pending, 1);
	// 此前的报告已超过两期，巡查还会补两点。固定任务 8、匹配 3、补点 5、HTTP 24、发送 8。
	assert.equal(plan.used, 8 + 3 + 5 + 24 + 8);
	t.mock.timers.setTime(now + 120000);
	await restart.alarm();
	assert.equal(sent.length, 5);
});

test('匹配跨页重放、旧订阅和渠道更新不会转投历史正文', async t => {
	const channel = await create(telegram);
	const binding = await bind(channel, [107]);
	await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<101)
		INSERT INTO event_input(target_uuid,event_type,message) SELECT ?,107,'公告'||i FROM seq`).bind(target).run();
	assert.equal(await matchEvents(db, 0), true);
	assert.equal(await matchEvents(db, 0), false);
	const first = await call('events');
	assert.equal(first.items.length, 100);
	assert.equal((await call('events?before=' + first.next)).items.length, 1);
	await db.prepare("DELETE FROM board_settings WHERE category='notification'").run();
	await matchEvents(db, 0);
	assert.equal(await db.prepare('SELECT count(*) n FROM notification_outbox').first('n'), 101);
	await call('channels/' + channel + '/update', { ...telegram, chat_id: '-999', revision: 1 });
	const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
	await dispatch(3);
	assert.equal(mock.mock.callCount(), 0);
	assert.equal(await db.prepare("SELECT count(*) n FROM notification_outbox WHERE state='cancelled'").first('n'), 3);
	await call('bindings/' + binding + '/delete', { revision: 1 });
	assert.equal((await call('deliveries')).items.length, 0);
});

test('邮件抑制、移除密钥与损坏凭证不会泄露错误详情或误判成功', async t => {
	const channel = await create(email);
	await bind(channel);
	await report(0, 8, '公告');
	await report(1, 4);
	await matchEvents(db, Date.now());
	const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({
		success: true, result: { suppressed_recipients: [email.to] }
	}));
	await dispatch(1);
	await db.prepare("UPDATE notification_channels SET cipher=randomblob(16)").run();
	await dispatch(1);
	assert.equal(mock.mock.callCount(), 1);
	const items = (await call('deliveries')).items;
	assert.deepEqual(items.map(j => j.last_error), ['CREDENTIAL', 'REJECTED']);
	assert.ok(items.every(j => j.state === 'failed'));
	delete env.NOTIFICATION_MASTER_KEY_V1;
	await call('channels/create', telegram, 503);
});

test('通知筛选、待发总量和成功摘要共享鉴权，投递删除后保留接受时间', async t => {
	await call('health', undefined, 401, {});
	const channel = await create(telegram);
	await bind(channel);
	for (let i = 0; i < 5; i++) await db.prepare('INSERT INTO event_input(target_uuid,event_type,message) VALUES(?,107,?)').bind(target, '公告' + i).run();
	await matchEvents(db, Date.now());
	assert.equal((await call('health')).counts.pending, 5);
	const query = 'events?target_uuid=' + target + '&target_type=device&event_type=107';
	const { items } = await call(query);
	assert.equal(items.length, 5);
	assert.equal((await call(query + '&before=' + items[1].id)).items.length, 3);
	assert.equal((await call('events?target_type=http')).items.length, 0);
	assert.equal((await call('bindings?device_uuid=' + target)).items.length, 1);
	assert.equal((await call('deliveries?state=pending&event_id=' + items[0].id + '&channel_id=' + channel)).items.length, 1);
	await call('events?state=pending', undefined, 400);
	await call('deliveries?state=failed&state=retry', undefined, 400);
	t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
	await dispatch(2);
	const health = (await (await apiClient(request('/admin'), env).notificationHealth()).json()).data;
	assert.equal(health.counts.pending, 3);
	assert.equal(health.accepted_count, 2);
	assert.equal((await call('channels/' + channel)).item.accepted_count, 2);
	await call('channels/' + channel + '/delete', { revision: 1 });
	assert.equal(await db.prepare("SELECT 1 FROM board_settings WHERE category GLOB 'notify:*'").first(), null);
	assert.ok(health.last_accepted_at > 0);
});
