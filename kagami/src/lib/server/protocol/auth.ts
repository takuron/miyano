import type { ExecutionContext } from '@cloudflare/workers-types';
import { readEnvelope, openCredential, type SealedCredential } from '../storage/devices.ts';
import { categoryCache } from '../storage/settings.ts';
import { Rejected, type handshake } from './packet.ts';

function masterKey(env: App.Platform['env'], version: number) {
	const key = env.PSK_MASTER_KEY_V1;
	if (version !== 1 || !key || !/^[A-Za-z0-9+/]{43}=$/.test(key)) throw new Error('主密钥不可用');
	return Uint8Array.from(atob(key), c => c.charCodeAt(0));
}

/** 验签时按 UUID 复用加密凭证。缓存失效、解封失败或签名不匹配时重查 D1。 */
export async function authenticate(
	env: App.Platform['env'], ctx: ExecutionContext, input: ReturnType<typeof handshake>,
	mode: 'upgrade' | 'report' | 'refresh'
) {
	const { uuid, signed, tag } = input;
	const credentialKey = 'probe:v1:credential:' + uuid;
	const rateKey = 'probe:v1:rate:' + uuid;
	const settings = categoryCache('probe');
	const keys = mode === 'upgrade' ? [credentialKey] : [credentialKey, rateKey];
	if (settings && mode === 'report') keys.push(settings.key);
	const cached = mode === 'refresh' ? null : await env.CACHE.get(keys, 'text').catch(() => null);
	const encoded = cached?.get(credentialKey);
	const verify = async (row: SealedCredential) => {
		const key = await openCredential(uuid, row, v => masterKey(env, v));
		if (!await crypto.subtle.verify('HMAC', key.hmac, tag, signed)) return null;
		return { ...key, nonce: new Uint8Array(row.nonce) };
	};
	let key = null;
	if (encoded) {
		try {
			key = await verify(JSON.parse(encoded));
		} catch {
			// 损坏或过期的密文不能导致设备被锁定。
		}
	}
	const cache = (name: string, value: string, expirationTtl: number) => {
		ctx.waitUntil(env.CACHE.put(name, value, { expirationTtl }).catch(() => {}));
	};
	// 握手不经过报告提交，单独检查撤销、禁用和重新登记。报告在 D1 裁决时检查。
	if (key && mode === 'upgrade') {
		const active = await env.DB.prepare(`SELECT 1 FROM probe_credentials c JOIN probe_latest p USING(device_uuid)
			WHERE c.device_uuid=? AND c.revision=? AND c.nonce=? AND p.enabled=1`)
			.bind(uuid, key.revision, key.nonce).first();
		if (!active) key = null;
	}
	if (!key) {
		const row = await readEnvelope(env.DB, uuid);
		if (!row) throw new Rejected(1008);
		key = await verify(row);
		if (!key) throw new Rejected(1008);
		cache(credentialKey, JSON.stringify(row), 900);
	}
	const deadline = cached?.get(rateKey) ?? '';
	return {
		...key,
		limitedUntilMs: /^[1-9]\d{0,15}$/.test(deadline) ? Number(deadline) : 0,
		settings: settings ? {
			raw: cached?.get(settings.key) ?? null,
			store: (raw: string) => cache(settings.key, raw, settings.ttl)
		} : undefined,
		onFull: (untilMs: number) => cache(rateKey, String(untilMs), 65)
	};
}
