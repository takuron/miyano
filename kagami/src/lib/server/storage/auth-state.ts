import type { D1Database } from '@cloudflare/workers-types';
import { readCachedEntry, readSettingFresh } from './settings.ts';

type Bindings = Pick<App.WorkerEnv, 'DB' | 'CACHE'>;
type SessionView = {
	version: 1;
	credential_version: string;
	mode: 'cookie' | 'bearer';
	remember: boolean;
	expires_at: number;
};
/** D1 会话记录，只有免登录模式保存刷新材料。 */
export type Session = SessionView & { created_at: number } & (
	{ remember: false } | { remember: true; generation: number; refresh_hash: string }
);

function checkId(sid: string) {
	if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(sid)) throw new TypeError('无效的会话标识');
}

function unsigned(n: unknown): n is number {
	return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function view(value: SessionView): SessionView {
	const { version, credential_version, mode, remember, expires_at } = value;
	if (version !== 1 || typeof credential_version !== 'string' || !credential_version ||
		(mode !== 'cookie' && mode !== 'bearer') || typeof remember !== 'boolean' || !unsigned(expires_at)) {
		throw new TypeError('无效的会话配置');
	}
	// 只构造允许进入 KV 的字段，禁止展开 D1 原始行。
	return { version, credential_version, mode, remember, expires_at };
}

/** 直接读取 D1 完整会话和版本供刷新或注销使用。缺行返回 null，调用方核对截止时间和凭证。 */
export async function readSessionFresh(db: D1Database, sid: string) {
	checkId(sid);
	const row = await readSettingFresh(db, 'auth_session', sid);
	if (!row) return null;
	const value = row.value as Session;
	const summary = view(value);
	if (!unsigned(value.created_at) || value.created_at >= summary.expires_at ||
		(value.remember && (!unsigned(value.generation) || typeof value.refresh_hash !== 'string' ||
			!/^[A-Za-z0-9_-]{43}$/.test(value.refresh_hash)))) throw new TypeError('无效的会话记录');
	return { value, revision: row.revision };
}

/**
 * 按缓存策略读取已验签会话的白名单字段。不存在、凭证版本不符或已到期时返回 null。
 * @param credentialVersion 当前服务端凭证版本。调用方仍须核对令牌用途和传递模式。
 */
export async function readSessionView(env: Bindings, sid: string, credentialVersion: string) {
	checkId(sid);
	const key = 'auth:v1:' + credentialVersion + ':' + sid;
	const active = (v: SessionView) =>
		v.credential_version === credentialVersion && v.expires_at > Math.floor(Date.now() / 1000);
	const result = await readCachedEntry(env, 'auth_session', key, value => {
		const cached = value as SessionView & { sid: string };
		const summary = view(cached);
		return cached.sid === sid && active(summary) ? { sid, ...summary } : null;
	}, async () => {
		const row = await readSessionFresh(env.DB, sid);
		return row && active(row.value) ? { sid, ...view(row.value) } : null;
	});
	return result && view(result);
}

function checkLimitKey(key: string) {
	if (key !== 'global' && !/^ip\.[A-Za-z0-9_-]{43}$/.test(key)) throw new TypeError('无效的限流键');
}

/** 仅查询 D1 的限流窗口和版本，缺行返回 null。申请额度必须在 D1 原子写入时裁决。 */
export async function readLoginLimitFresh(db: D1Database, key: string) {
	checkLimitKey(key);
	const row = await readSettingFresh(db, 'auth_limit', key);
	if (!row) return null;
	const { window_start, attempts } = row.value as { window_start: number; attempts: number };
	if (!unsigned(window_start) || !unsigned(attempts)) throw new TypeError('无效的登录限流记录');
	return { value: { window_start, attempts }, revision: row.revision };
}

/**
 * 查询当前 UTC 分钟内的登录封禁提示，返回绝对解禁秒数。null 仅表示无封禁提示，
 * 业务仍须通过 D1 原子申请额度，不能据此批准一次密码验证。
 */
export async function readLoginBlockedUntil(env: Bindings, key: string) {
	checkLimitKey(key);
	const active = (until: unknown) => unsigned(until) &&
		until === (Math.floor(Date.now() / 60000) + 1) * 60 ? until : null;
	return readCachedEntry(env, 'auth_limit', 'auth:v1:limit:' + key, active, async () => {
		const row = await readLoginLimitFresh(env.DB, key);
		if (!row || row.value.attempts < (key === 'global' ? 30 : 5)) return null;
		return active(row.value.window_start + 60);
	});
}

/** 在同一事务内先检查全局和来源余额，再同步递增。返回拒绝时的解禁秒数或 null。 */
export async function reserveLogin(env: Bindings, source: string) {
	checkLimitKey(source);
	if (source === 'global') throw new TypeError('缺少来源');
	const hints = await Promise.all(['global', source].map(key => readLoginBlockedUntil(env, key)));
	const blocked = hints.find(until => until && until * 1000 > Date.now());
	if (blocked) return blocked;

	const db = env.DB;
	const start = Math.floor(Date.now() / 60000) * 60;
	// 全局语句未写入时 changes() 为零，禁止创建任意新的来源键。
	const upsert = (key: string, condition: string) => db.prepare(`
		INSERT INTO board_settings(category,key,value,updated_at)
		SELECT 'auth_limit',?1,json_object('window_start',?2,'attempts',1),unixepoch()
		WHERE ${condition}
		ON CONFLICT(category,key) DO UPDATE SET revision=revision+1,updated_at=unixepoch(),
			value=json_object('window_start',?2,'attempts',
				CASE WHEN json_extract(value,'$.window_start')=?2 THEN json_extract(value,'$.attempts')+1 ELSE 1 END)
		RETURNING key`).bind(key, start, ...(key === 'global' ? [source] : []));
	const [global, local] = await db.batch([
		upsert('global', `NOT EXISTS (
			SELECT 1 FROM board_settings WHERE category='auth_limit' AND key IN ('global',?3)
			AND (json_extract(value,'$.window_start')>?2 OR (json_extract(value,'$.window_start')=?2
			AND json_extract(value,'$.attempts') >= CASE key WHEN 'global' THEN 30 ELSE 5 END)))`),
		upsert(source, 'changes()=1'),
		db.prepare(`DELETE FROM board_settings WHERE category='auth_limit' AND key IN (
			SELECT key FROM board_settings WHERE category='auth_limit' AND key!='global'
			AND json_extract(value,'$.window_start')<? LIMIT 8)`).bind(start)
	]);
	if (!global.results.length) return start + 60;
	if (!local.results.length) throw new Error('限流未提交');
	return null;
}

async function invalidate(env: Bindings, sid: string, version: string) {
	try {
		await env.CACHE.delete('auth:v1:' + version + ':' + sid);
	} catch {
		// D1 已提交，KV 失效延迟不改变写入结果。
	}
}

/** 原子清理旧会话并插入新会话，最多保留五台设备。 */
export async function createSession(env: Bindings, sid: string, session: Session) {
	checkId(sid);
	const db = env.DB;
	const [removed] = await db.batch<{ key: string; version: string }>([
		db.prepare(`DELETE FROM board_settings WHERE category='auth_session' AND key NOT IN (
			SELECT key FROM board_settings WHERE category='auth_session'
			AND json_extract(value,'$.credential_version')=? AND json_extract(value,'$.expires_at')>?
			ORDER BY json_extract(value,'$.created_at') DESC,key DESC LIMIT 4)
			RETURNING key,json_extract(value,'$.credential_version') AS version`)
			.bind(session.credential_version, session.created_at),
		db.prepare(`INSERT INTO board_settings(category,key,value,updated_at)
			VALUES ('auth_session',?,?,unixepoch())`).bind(sid, JSON.stringify(session))
	]);
	await Promise.all(removed.results.map(row => invalidate(env, row.key, row.version)));
}

/** 仅轮换已校验且尚未过期的一代，冲突不重试。 */
export async function rotateSession(db: D1Database, sid: string, revision: number,
	session: Session & { remember: true }, nextHash: string) {
	const update = db.prepare(`UPDATE board_settings SET revision=revision+1,updated_at=unixepoch(),
		value=json_set(value,'$.generation',?1+1,'$.refresh_hash',?2)
		WHERE category='auth_session' AND key=?3 AND revision=?4 AND json_extract(value,'$.generation')=?1
		AND json_extract(value,'$.refresh_hash')=?5 AND json_extract(value,'$.expires_at')>unixepoch()
		AND json_extract(value,'$.credential_version')=?6 RETURNING key`)
		.bind(session.generation, nextHash, sid, revision, session.refresh_hash, session.credential_version);
	// 每小时一次的正常刷新顺带清理过期行，冲突时不修改任何其他会话。
	const [result] = await db.batch([update, db.prepare(`DELETE FROM board_settings
		WHERE category='auth_session' AND changes()=1 AND key IN (
			SELECT key FROM board_settings WHERE category='auth_session'
			AND (json_extract(value,'$.expires_at')<=unixepoch() OR json_extract(value,'$.credential_version')!=?)
			LIMIT 5)`).bind(session.credential_version)]);
	return result.results.length === 1;
}

/** Access 可撤销已轮换的同一会话，仅凭 Refresh 时须在删除时再次匹配摘要。 */
export async function revokeSession(env: Bindings, sid: string, version: string, mode: Session['mode'],
	hash: string | null) {
	await env.DB.prepare(`DELETE FROM board_settings WHERE category='auth_session' AND key=?1
		AND json_extract(value,'$.credential_version')=?2 AND json_extract(value,'$.mode')=?3
		AND (?4 IS NULL OR json_extract(value,'$.refresh_hash')=?4)`).bind(sid, version, mode, hash).run();
	await invalidate(env, sid, version);
}
