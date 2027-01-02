import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { QueueSnapshot } from '../inspection/plan.ts';
import { deliver, type Channel } from './provider.ts';

const cursor = "coalesce((SELECT CAST(value AS INTEGER) FROM board_settings WHERE category='notification' AND key='cursor'),0)";
const page = `SELECT id,target_uuid,event_type FROM internal_events WHERE id>${cursor} ORDER BY id LIMIT 100`;
const eventNames: Record<number, string> = {
	101: '正常 → 降级', 102: '正常 → 离线', 103: '降级 → 离线', 104: '降级 → 正常',
	105: '离线 → 降级', 106: '离线 → 正常', 107: '新公告',
	201: '健康 → 异常', 202: '健康 → 超时', 203: '异常 → 超时', 204: '异常 → 健康',
	205: '超时 → 异常', 206: '超时 → 健康'
};

/** 一次匹配至多 100 个事件。待发消息和游标同批提交，返回是否仍有未消费事件。 */
export async function matchEvents(db: D1Database, now: number) {
	// 两条语句看到相同的事件页。不能用提醒中的 ID 直接推进游标。
	const [, , more] = await db.batch([
		db.prepare(`INSERT INTO notification_outbox(event_id,channel_id,binding_id,channel_revision,binding_revision,due_ms)
			SELECT e.id,c.id,b.id,c.revision,b.revision,? FROM (${page}) e
			CROSS JOIN notification_bindings b ON (e.event_type<200 AND b.device_uuid=e.target_uuid)
				OR (e.event_type>=200 AND b.http_check_uuid=e.target_uuid)
			JOIN notification_channels c ON c.id=b.channel_id
			WHERE b.enabled AND c.enabled AND e.id>b.after_id AND e.id>c.after_id
				AND e.event_type IN (SELECT value FROM json_each(b.events))
			ORDER BY e.id ON CONFLICT(event_id,channel_id) DO NOTHING`).bind(now),
		db.prepare(`INSERT INTO board_settings(category,key,value,revision,updated_at)
			SELECT 'notification','cursor',CAST(max(id) AS TEXT),1,unixepoch() FROM (${page}) HAVING count(*)>0
			ON CONFLICT(category,key) DO UPDATE SET value=excluded.value,revision=revision+1,updated_at=excluded.updated_at`),
		db.prepare(`SELECT 1 FROM internal_events WHERE id>${cursor} LIMIT 1`)
	]);
	return more.results.length > 0;
}

type Due = { id: number; due_ms: number };
function due(db: D1Database, count: number) {
	return db.prepare(`SELECT id,due_ms FROM notification_outbox WHERE due_ms IS NOT NULL
		ORDER BY due_ms,id LIMIT ?`).bind(count).all<Due>();
}

/** 仅看索引头部，避免每轮统计整个积压。租约到期后原消息自动重新可见。 */
export async function sendSnapshot(db: D1Database, now: number): Promise<QueueSnapshot> {
	const { results } = await due(db, 3);
	const ready = results.filter(row => row.due_ms <= now).length;
	return { ready, pending: results.length, oldestReadyAt: ready ? results[0].due_ms : null,
		nextReadyAt: results[ready]?.due_ms ?? null };
}

type Job = Channel & {
	job: number; attempts: number; event_type: number; target_uuid: string; event_at: number;
	message: string | null; target_name: string | null; valid: number; retry_after: number;
};

function format(row: Job) {
	const target = row.event_type < 200 ? '机器' : 'HTTP';
	const name = (row.target_name || row.target_uuid).replace(/[\r\n]/g, ' ').slice(0, 256);
	const time = new Date(row.event_at * 1000).toISOString();
	return `${target} · ${name}\n${eventNames[row.event_type]}\n${time}` +
		(row.event_type === 107 ? '\n' + row.message : '');
}

async function send(env: App.WorkerEnv, job: Job, lease: string, until: number) {
	const db = env.DB;
	const remaining = until - Date.now() - 2000;
	const finish = (state: string, due: number | null, error: string | null, attempted: number) =>
		db.prepare(`UPDATE notification_outbox SET state=?,due_ms=?,lease=NULL,last_error=?,attempts=attempts+?
			WHERE id=? AND lease=?`)
			.bind(state, due, error, attempted, job.job, lease);
	if (!job.valid) return [finish('cancelled', null, null, 0)];
	if (job.retry_after > Date.now() || remaining <= 0) {
		return [finish('pending', Math.max(job.retry_after, Date.now()), null, 0)];
	}
	const outcome = await deliver(env, job, format(job), Math.min(5000, remaining));
	// 统计与出队共用租约和事务，过期发送者不能污染摘要。
	const metric = db.prepare(`INSERT INTO board_settings(category,key,value,updated_at)
		SELECT category,?1,'true',unixepoch() FROM
			(SELECT 'notification_metrics' AS category UNION ALL SELECT 'notify:'||?4) WHERE EXISTS(
			SELECT 1 FROM notification_outbox WHERE id=?2 AND lease=?3)
		ON CONFLICT(category,key) DO UPDATE SET updated_at=unixepoch(),revision=revision+1`)
		.bind(outcome.state === 'sent' ? 'accepted' : 'failure', job.job, lease, job.id);
	// 渠道接受后直接出队。到期重领的消息只能由新租约确认。
	if (outcome.state === 'sent') {
		return [metric, db.prepare('DELETE FROM notification_outbox WHERE id=? AND lease=?').bind(job.job, lease)];
	}
	const retry = outcome.state === 'retry';
	const state = retry && job.attempts >= 5 ? 'failed' : outcome.state;
	const delay = Math.max(outcome.delay ?? 0, 30000 * 2 ** job.attempts);
	const next = Date.now() + delay;
	const statements: D1PreparedStatement[] = [metric];
	// 先按原租约更新渠道冷却，再释放该消息的租约。
	if (outcome.delay) statements.push(db.prepare(`UPDATE notification_channels SET retry_after=max(retry_after,?)
		WHERE id=? AND revision=? AND EXISTS(SELECT 1 FROM notification_outbox WHERE id=? AND lease=?)`)
		.bind(next, job.id, job.revision, job.job, lease));
	statements.push(finish(state, state === 'retry' ? next : null, outcome.reason ?? null, 1));
	return statements;
}

/** 按获批数量领取就绪 ID，调用渠道前复核版本。外部调用不进入 D1 或 DO 事务。 */
export async function dispatchNotifications(env: App.WorkerEnv, count: number, until: number) {
	const { DB: db } = env;
	const now = Date.now();
	if (count < 1 || count > 3 || !Number.isInteger(count)) throw new RangeError('无效的通知批量');
	if (until <= now + 2000) return 0;
	const rows = (await due(db, count)).results.filter(r => r.due_ms <= now);
	if (!rows.length) return 0;
	const ids = JSON.stringify(rows.map(r => r.id));
	const lease = crypto.randomUUID();
	const [, batch] = await db.batch<Job>([
		db.prepare(`UPDATE notification_outbox NOT INDEXED SET state='sending',lease=?,due_ms=?
			WHERE id IN (SELECT value FROM json_each(?)) AND due_ms<=?`).bind(lease, until, ids, now),
		db.prepare(`SELECT j.id AS job,j.attempts,c.*,e.target_uuid,e.event_type,e.event_at,e.message,
			coalesce(d.name,h.name) AS target_name,
			(c.enabled AND b.enabled AND b.revision=j.binding_revision AND c.revision=j.channel_revision
				AND b.channel_id=c.id AND coalesce(d.enabled,h.enabled,0)) AS valid
			FROM notification_outbox j JOIN notification_channels c ON c.id=j.channel_id
			JOIN notification_bindings b ON b.id=j.binding_id JOIN internal_events e ON e.id=j.event_id
			LEFT JOIN probe_devices d ON d.device_uuid=b.device_uuid LEFT JOIN http_checks h ON h.public_id=b.http_check_uuid
			WHERE j.id IN (SELECT value FROM json_each(?)) AND j.lease=?`).bind(ids, lease)
	]);
	const acks = await Promise.all(batch.results.map(row => send(env, row, lease, until)));
	if (acks.length) await db.batch(acks.flat());
	return acks.length;
}
