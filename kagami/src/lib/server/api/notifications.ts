import type { Request } from '@cloudflare/workers-types';
import { deliver, sealToken, type Channel } from '../notification/provider.ts';
import { queryScope } from './auth.ts';
import { ApiError, stored } from './errors.ts';

const invalid = () => new ApiError(400, 'INVALID_REQUEST');
const conflict = () => new ApiError(409, 'NOTIFICATION_CONFLICT');
const missing = () => new ApiError(404, 'NOT_FOUND');
const high = '(SELECT coalesce(max(id),0) FROM internal_events)';
type Body = Record<string, unknown>;

/** 匹配通知管理、事件时间线和投递日志的固定路由。 */
export function matchNotifications(path: string) {
	const m = /^\/api\/v1\/admin\/notifications\/(channels|bindings|events|deliveries)(?:\/([^/]+)(?:\/(update|delete|test))?)?$/.exec(path);
	if (!m || (m[2] && ['events', 'deliveries'].includes(m[1])) || (m[3] === 'test' && m[1] !== 'channels')) return null;
	const action = m[3] ?? (m[2] === 'create' ? 'create' : m[2] ? 'detail' : 'list');
	return { kind: m[1], action, id: m[2], method: ['list', 'detail'].includes(action) ? 'GET' : 'POST' };
}

type Route = NonNullable<ReturnType<typeof matchNotifications>>;

function uuid(value: unknown) {
	if (typeof value !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)) throw invalid();
	return value;
}

function text(value: unknown, max = 128) {
	if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)) throw invalid();
	return value.trim();
}

function only(body: Body, fields: string[]) {
	if (Object.keys(body).some(k => !fields.includes(k))) throw invalid();
}

async function read(env: App.WorkerEnv, route: Route, params: URLSearchParams) {
	const { kind, action } = route;
	const detail = action === 'detail';
	const config = kind === 'channels' || kind === 'bindings';
	const columns = {
		channels: `id,name,type,enabled,config,revision,created_at,updated_at,
			coalesce((SELECT revision FROM board_settings WHERE category='notify:'||notification_channels.id AND key='accepted'),0) AS accepted_count,
			(SELECT updated_at FROM board_settings WHERE category='notify:'||notification_channels.id AND key='accepted') AS last_accepted_at,
			(SELECT updated_at FROM board_settings WHERE category='notify:'||notification_channels.id AND key='failure') AS last_failure_at`,
		bindings: 'id,device_uuid,http_check_uuid,channel_id,enabled,events,revision',
		events: 'id,target_uuid,event_type,event_at,message',
		deliveries: 'id,channel_id,binding_id,event_id,state,attempts,due_ms,last_error'
	}[kind];
	const table = kind === 'events' ? 'internal_events' : kind === 'deliveries' ? 'notification_outbox' : 'notification_' + kind;
	const cursor = params.get('before');
	const bound = cursor === null ? null : config ? uuid(cursor) : Number(cursor);
	if (cursor !== null && !config && (!/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(bound))) throw invalid();
	const filters: Record<string, string[]> = {
		channels: [], bindings: ['channel_id', 'device_uuid', 'http_check_uuid'],
		events: ['target_uuid', 'target_type', 'event_type'], deliveries: ['channel_id', 'event_id', 'state']
	};
	const clauses: string[] = [], values: (number | string)[] = [];
	if (bound !== null) { clauses.push('id<?'); values.push(bound); }
	for (const [key, value] of params) {
		if (params.getAll(key).length !== 1) throw invalid();
		if (key === 'before') continue;
		if (!filters[kind].includes(key)) throw invalid();
		if (key === 'target_type') {
			if (!['device', 'http'].includes(value)) throw invalid();
			clauses.push(value === 'device' ? 'event_type<200' : 'event_type>=200');
			continue;
		}
		// 只有上述固定列名可进入 SQL，所有用户值均绑定。
		clauses.push(key + '=?');
		if (key === 'event_type' || key === 'event_id') {
			if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) ||
				(key === 'event_type' && !/^(10[1-7]|20[1-6])$/.test(value))) throw invalid();
			values.push(Number(value));
		} else if (key === 'state') {
			if (!['pending', 'sending', 'retry', 'failed', 'cancelled'].includes(value)) throw invalid();
			values.push(value);
		} else values.push(uuid(value));
	}
	if (params.has('device_uuid') && params.has('http_check_uuid')) throw invalid();
	const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
	const query = detail ? 'WHERE id=?' : where + ' ORDER BY id DESC LIMIT 101';
	const stmt = env.DB.prepare(`SELECT ${columns} FROM ${table} ${query}`);
	const result = await stored((detail ? stmt.bind(uuid(route.id)) : values.length ? stmt.bind(...values) : stmt).all<Body>());
	const items = result.results.map(row => {
		if (config) row.enabled = !!row.enabled;
		if (kind === 'channels') {
			Object.assign(row, JSON.parse(String(row.config)), { credential_set: true });
			delete row.config;
		}
		if (kind === 'bindings') row.events = JSON.parse(String(row.events));
		return row;
	});
	if (detail && !items.length) throw missing();
	return detail ? { item: items[0] } : { items: items.slice(0, 100), next: items.length > 100 ? items[99].id : null };
}

function channelConfig(body: Body, type: Channel['type']) {
	const allowed = ['type', 'name', 'enabled', 'revision'];
	if (type === 'telegram') {
		only(body, [...allowed, 'bot_token', 'chat_id', 'message_thread_id', 'silent']);
		const { chat_id, message_thread_id, silent = false } = body;
		if (typeof chat_id !== 'string' || !/^(?:-?[1-9]\d{0,19}|@[a-zA-Z0-9_]{1,64})$/.test(chat_id) ||
			typeof silent !== 'boolean' || (message_thread_id !== undefined &&
			(typeof message_thread_id !== 'number' || !Number.isSafeInteger(message_thread_id) || message_thread_id < 1))) throw invalid();
		return JSON.stringify({ chat_id, silent, message_thread_id });
	}
	only(body, [...allowed, 'api_token', 'account_id', 'from', 'from_name', 'to']);
	const account_id = text(body.account_id);
	const from = text(body.from, 254), to = text(body.to, 254);
	const email = /^[a-zA-Z0-9._+%-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
	if (!/^[0-9a-f]{32}$/.test(account_id) || !email.test(from) || !email.test(to)) throw invalid();
	return JSON.stringify({ account_id, from, to, from_name: body.from_name === undefined ? undefined : text(body.from_name) });
}

async function saveChannel(env: App.WorkerEnv, body: Body, id: string, revision: number) {
	const type = body.type;
	if (type !== 'telegram' && type !== 'cloudflare_email') throw invalid();
	const name = text(body.name);
	const config = channelConfig(body, type);
	const raw = type === 'telegram' ? body.bot_token : body.api_token;
	const replace = raw !== undefined;
	const values = [name, config, Number(body.enabled)];
	let seal: Awaited<ReturnType<typeof sealToken>> | undefined;
	if (replace) {
		const token = text(raw, 1024);
		if (!(type === 'telegram' ? /^\d+:[\w-]+$/ : /^[\w.-]+$/).test(token)) throw invalid();
		// AAD 和 credential_revision 共用此次写入的新渠道版本。只改配置时保留原凭证版本。
		seal = await stored(sealToken(env, id, type, revision + 1, token));
		if (!revision) return stored(env.DB.prepare(`INSERT INTO notification_channels
			(name,config,enabled,id,type,nonce,cipher,after_id) VALUES(?,?,?,?,?,?,?,${high}) RETURNING id,revision`)
			.bind(...values, id, type, seal.nonce, seal.cipher).first());
	} else if (!revision) throw invalid();
	return stored(env.DB.prepare(`UPDATE notification_channels SET name=?,config=?,enabled=?,updated_at=unixepoch(),
		after_id=${high},revision=revision+1
		${seal ? ',nonce=?,cipher=?,credential_revision=revision+1' : ''}
		WHERE id=? AND revision=? AND type=? RETURNING id,revision`)
		.bind(...values, ...(seal ? [seal.nonce, seal.cipher] : []), id, revision, type).first());
}

async function saveBinding(env: App.WorkerEnv, body: Body, id: string, revision: number) {
	only(body, ['revision', 'device_uuid', 'http_check_uuid', 'channel_id', 'enabled', 'events']);
	const device = body.device_uuid != null;
	if (device === (body.http_check_uuid != null)) throw invalid();
	const target = uuid(device ? body.device_uuid : body.http_check_uuid);
	const channel = uuid(body.channel_id);
	const events = body.events;
	if (!Array.isArray(events) || !events.length || new Set(events).size !== events.length ||
		events.some(v => !Number.isInteger(v) || (device ? v < 101 || v > 107 : v < 201 || v > 206))) throw invalid();
	const values = [device ? target : null, device ? null : target, channel, Number(body.enabled), JSON.stringify(events), id];
	const stmt = revision ? env.DB.prepare(`UPDATE notification_bindings SET device_uuid=?,http_check_uuid=?,channel_id=?,
		enabled=?,events=?,after_id=${high},revision=revision+1 WHERE id=? AND revision=? RETURNING id,revision`).bind(...values, revision)
		: env.DB.prepare(`INSERT INTO notification_bindings(device_uuid,http_check_uuid,channel_id,enabled,events,id,after_id)
			VALUES(?,?,?,?,?,?,${high}) RETURNING id,revision`).bind(...values);
	try {
		return await stmt.first();
	} catch (error) {
		if (error instanceof Error && /UNIQUE constraint|FOREIGN KEY constraint/.test(error.message)) throw conflict();
		throw new ApiError(503, 'SERVICE_UNAVAILABLE');
	}
}

/** 管理员独占的通知接口。写操作复核修订号，测试发送每渠道每分钟最多一次。 */
export async function notificationsApi(request: Request, env: App.WorkerEnv, route: Route, params: URLSearchParams, body: Body) {
	if (await queryScope(request, env) !== 'admin') throw new ApiError(401, 'AUTH_REQUIRED');
	if (route.method === 'GET') return read(env, route, params);
	const create = route.action === 'create';
	const revision = create ? 0 : body.revision;
	if ((create && 'revision' in body) || typeof revision !== 'number' || !Number.isSafeInteger(revision) || (!create && revision < 1)) throw invalid();
	const id = create ? crypto.randomUUID() : uuid(route.id);
	if (route.action === 'test' || route.action === 'delete') {
		only(body, ['revision']);
		if (route.action === 'delete') {
			const statements = [env.DB.prepare(`DELETE FROM notification_${route.kind} WHERE id=? AND revision=? RETURNING id`)
				.bind(id, revision)];
			if (route.kind === 'channels') statements.push(env.DB.prepare(
				"DELETE FROM board_settings WHERE category=? AND changes()=1").bind('notify:' + id));
			const [deleted] = await stored(env.DB.batch(statements));
			if (!deleted.results.length) throw conflict();
			return { deleted: true };
		}
		const row = await stored(env.DB.prepare(`UPDATE notification_channels SET test_after=unixepoch()+60
			WHERE id=? AND revision=? AND test_after<=unixepoch() AND retry_after<=unixepoch()*1000 RETURNING *`)
			.bind(id, revision).first<Channel>());
		if (!row) {
			if (!await stored(env.DB.prepare('SELECT 1 FROM notification_channels WHERE id=? AND revision=?').bind(id, revision).first())) throw conflict();
			throw new ApiError(429, 'RATE_LIMITED');
		}
		return deliver(env, row, 'MiyaNoKagami · 通知渠道测试');
	}
	if (typeof body.enabled !== 'boolean') throw invalid();
	const item = route.kind === 'channels' ? await saveChannel(env, body, id, revision) : await saveBinding(env, body, id, revision);
	if (!item) throw conflict();
	return { item };
}
