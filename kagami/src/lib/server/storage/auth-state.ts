import type { D1Database } from '@cloudflare/workers-types';
import { readCachedEntry, readSettingFresh } from './settings.ts';

type Bindings = Pick<App.Platform['env'], 'DB' | 'CACHE'>;
type SessionView = {
	version: 1;
	credential_version: string;
	mode: 'cookie' | 'bearer';
	remember: boolean;
	expires_at: number;
};
type Session = SessionView & { created_at: number } & (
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
