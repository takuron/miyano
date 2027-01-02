/** 存储于 D1 的渠道及密文。禁止直接作为 API 响应。 */
export type Channel = {
	id: string; name: string; type: 'telegram' | 'cloudflare_email'; config: string;
	revision: number; enabled: number; credential_revision: number; key_version: number;
	nonce: number[]; cipher: number[];
};

type Outcome = { state: 'sent' | 'retry' | 'failed'; reason?: string; delay?: number };
const encoder = new TextEncoder();

async function master(env: App.WorkerEnv) {
	const key = env.NOTIFICATION_MASTER_KEY_V1;
	if (!key || key === env.PSK_MASTER_KEY_V1 || key === env.ADMIN_JWT_SECRET || !/^[A-Za-z0-9+/]{43}=$/.test(key) ||
		btoa(atob(key)) !== key) throw new Error('通知主密钥不可用');
	return crypto.subtle.importKey('raw', Uint8Array.from(atob(key), c => c.charCodeAt(0)),
		'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** 仅验证通知主密钥能否载入，不试发消息或读取已有凭证。 */
export async function notificationKeyStatus(env: App.WorkerEnv) {
	if (!env.NOTIFICATION_MASTER_KEY_V1) return 'disabled';
	try { await master(env); return 'ok'; }
	catch { return 'error'; }
}

function params(id: string, type: string, revision: number, iv: Uint8Array<ArrayBuffer>) {
	return { name: 'AES-GCM', iv, additionalData: encoder.encode(`kagami/notify/v1|${id}|${type}|1|${revision}`) };
}

/** 用渠道身份和凭证修订号封装只写令牌，每次替换生成独立随机 IV。 */
export async function sealToken(env: App.WorkerEnv, id: string, type: string, revision: number, token: string) {
	const nonce = crypto.getRandomValues(new Uint8Array(12));
	const cipher = await crypto.subtle.encrypt(params(id, type, revision, nonce), await master(env), encoder.encode(token));
	return { nonce, cipher };
}

function retryAfter(response: Response, seconds: unknown) {
	const header = response.headers.get('Retry-After');
	const value = header && !/^\d+$/.test(header) ? Date.parse(header) - Date.now() : Number(header) * 1000;
	const delay = Math.max(Number.isFinite(value) ? value : 0, typeof seconds === 'number' ? seconds * 1000 : 0, 1000);
	return Number.isSafeInteger(Math.ceil(delay) + Date.now()) ? Math.ceil(delay) : 60000;
}

/** 向固定供应商地址发送纯文本。返回脱敏结果，退避延迟单位为毫秒。 */
export async function deliver(env: App.WorkerEnv, row: Channel, text: string, timeout = 5000): Promise<Outcome> {
	let token: string;
	try {
		if (row.key_version !== 1) throw new Error();
		const data = await crypto.subtle.decrypt(params(row.id, row.type, row.credential_revision, new Uint8Array(row.nonce)),
			await master(env), new Uint8Array(row.cipher));
		token = new TextDecoder().decode(data);
	} catch {
		return { state: 'failed', reason: 'CREDENTIAL' };
	}

	const c = JSON.parse(row.config);
	const mail = row.type === 'cloudflare_email';
	const url = mail ? `https://api.cloudflare.com/client/v4/accounts/${c.account_id}/email/sending/send`
		: `https://api.telegram.org/bot${token}/sendMessage`;
	const headers = new Headers({ 'Content-Type': 'application/json' });
	if (mail) headers.set('Authorization', 'Bearer ' + token);
	const body = mail ? {
		from: c.from_name ? { address: c.from, name: c.from_name } : c.from, to: c.to,
		subject: 'MiyaNoKagami', text
	} : {
		chat_id: c.chat_id, message_thread_id: c.message_thread_id, disable_notification: c.silent,
		link_preview_options: { is_disabled: true }, text
	};
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeout);
	try {
		const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body),
			redirect: 'manual', signal: controller.signal });
		const data = await res.json().catch(() => null);
		if (res.status === 429 || data?.error_code === 429) {
			return { state: 'retry', reason: 'RATE_LIMITED', delay: retryAfter(res, data?.parameters?.retry_after) };
		}
		if (res.status >= 500 || res.status === 408) return { state: 'retry', reason: 'UNAVAILABLE' };
		if (!res.ok) return { state: 'failed', reason: 'REJECTED' };
		if (!data) return { state: 'retry', reason: 'INVALID_RESPONSE' };
		if (!mail) return data.ok === true ? { state: 'sent' } : { state: 'failed', reason: 'REJECTED' };
		const result = data.result;
		if (data.success !== true || result?.permanent_bounces?.length || result?.suppressed_recipients?.length ||
			!(result?.queued?.includes(c.to) || result?.delivered?.includes(c.to))) {
			return { state: 'failed', reason: 'REJECTED' };
		}
		return { state: 'sent' };
	} catch {
		// 异常可能包含 Telegram 请求地址，不传播原异常。
		return { state: 'retry', reason: 'NETWORK' };
	} finally {
		clearTimeout(timer);
	}
}
