import type { D1Database } from '@cloudflare/workers-types';

/** 仅清历史时保留设备当前快照、计数进度及所有配置。 */
export type ClearScope = 'history' | 'all';

/** 签发一次性清理确认码，重复申请会使旧码失效。 */
export async function prepareClear(db: D1Database, scope: ClearScope) {
	const token = crypto.randomUUID();
	const result = await db.prepare(`INSERT INTO board_settings(category,key,value,updated_at)
		VALUES('maintenance','clear',?,unixepoch()) ON CONFLICT(category,key) DO UPDATE SET
		value=excluded.value,updated_at=excluded.updated_at,revision=revision+1 RETURNING updated_at`)
		.bind(JSON.stringify({ scope, token })).first<{ updated_at: number }>();
	if (!result) throw new Error('无法建立清理确认');
	return { scope, token, expires_at: result.updated_at + 60 };
}

/** 在同一 D1 批次内认领并消费确认码，重放和超时不会清除后续写入。 */
export async function clearDatabase(db: D1Database, scope: ClearScope, token: string) {
	const marker = JSON.stringify(crypto.randomUUID());
	const row = "category='maintenance' AND key='clear'";
	const claim = db.prepare(`UPDATE board_settings SET value=? WHERE ${row} AND value=?
		AND updated_at>unixepoch()-60 RETURNING revision`).bind(marker, JSON.stringify({ scope, token }));
	const guard = `EXISTS(SELECT 1 FROM board_settings WHERE ${row} AND value=?1)`;
	const statements = [
		'DELETE FROM notification_outbox', 'DELETE FROM internal_events',
		'DELETE FROM probe_history', 'DELETE FROM http_check_logs',
		...(scope === 'all' ? [
			'DELETE FROM notification_bindings', 'DELETE FROM notification_channels',
			'DELETE FROM http_checks', 'DELETE FROM probe_devices'
		] : [
			// 废弃旧图表缓存和待写结果，清除事件基线，避免追补清理前的缺口。
			'UPDATE probe_devices SET history_revision=history_revision+1,inspection_from_ms=?2',
			'UPDATE probe_latest SET last_logged_at=NULL,last_logged_status=NULL',
			'UPDATE http_checks SET last_logged_at=NULL,last_logged_status=NULL,revision=revision+1,activated_ms=?2'
		])
	];
	const now = Date.now();
	const batch = statements.map(sql => {
		const stmt = db.prepare(sql + ' WHERE ' + guard);
		return sql.includes('?2') ? stmt.bind(marker, now) : stmt.bind(marker);
	});
	const categories = scope === 'all' ? "category<>'maintenance'" : "(category IN ('notification','notification_metrics') OR category GLOB 'notify:*')";
	const [result] = await db.batch([claim, ...batch,
		db.prepare(`DELETE FROM board_settings WHERE ${categories} AND ${guard}`).bind(marker),
		db.prepare(`DELETE FROM board_settings WHERE ${row} AND value=?`).bind(marker)]);
	return result.results.length === 1;
}
