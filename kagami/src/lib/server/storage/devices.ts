import type { D1Database } from '@cloudflare/workers-types';
import { validateDisplay, type DisplayPolicy } from './display.ts';

/** 由服务端从独立密钥存储载入的 AES-256 主密钥，仅在调用期间使用。 */
export interface MasterKey {
	version: number;
	bytes: Uint8Array;
}

function parameters(uuid: string, version: number, revision: number, iv: Uint8Array<ArrayBuffer>) {
	return {
		name: 'AES-GCM',
		iv,
		additionalData: new TextEncoder().encode(`kagami/psk/v1|${uuid}|${version}|${revision}`)
	};
}

function importMaster(master: MasterKey) {
	if (!Number.isSafeInteger(master.version) || master.version < 1 || master.bytes.length !== 32) {
		throw new TypeError('主密钥必须是带正整数版本的 32 字节密钥');
	}
	return crypto.subtle.importKey('raw', new Uint8Array(master.bytes), 'AES-GCM', false, [
		'encrypt', 'decrypt'
	]);
}

async function seal(uuid: string, psk: Uint8Array, master: MasterKey, revision: number) {
	if (psk.length !== 32 || !Number.isSafeInteger(revision) || revision < 1) {
		throw new TypeError('无效的设备凭证或修订号');
	}
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt(
		parameters(uuid, master.version, revision, iv), await importMaster(master), new Uint8Array(psk)
	);
	return { ciphertext, iv };
}

/**
 * 原子登记设备、空快照和初始凭证，重复 UUID 不覆盖已有记录。
 * @param psk 已从标准 Base64 解码的 32 字节设备密钥
 * @throws UUID、密钥无效或数据库写入失败时抛出异常
 */
export async function registerDevice(db: D1Database, uuid: string, psk: Uint8Array, master: MasterKey) {
	if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(uuid)) {
		throw new TypeError('设备标识必须是规范小写 UUID');
	}
	const { ciphertext, iv } = await seal(uuid, psk, master, 1);
	await db.batch([
		db.prepare('INSERT INTO probe_devices(device_uuid) VALUES (?)').bind(uuid),
		db.prepare('INSERT INTO probe_latest(device_uuid) VALUES (?)').bind(uuid),
		db.prepare(`INSERT INTO probe_credentials
			(device_uuid, psk_encrypted, nonce, key_version, created_at, updated_at)
			VALUES (?, ?, ?, ?, unixepoch(), unixepoch())`).bind(uuid, ciphertext, iv, master.version)
	]);
}

/**
 * 读取启用设备的认证密钥和凭证版本，未知或禁用时返回 null。
 * @param resolve 根据密钥版本选择 Worker Secret 对应的 32 字节密钥
 * @throws 无法解封时抛出异常，由调用方按服务端故障处理
 */
export async function readCredential(db: D1Database, uuid: string, resolve: (version: number) => Uint8Array) {
	const row = await readEnvelope(db, uuid);
	return row && openCredential(uuid, row, resolve);
}

/** 允许短时缓存的凭证密文，含 GCM 标签，禁止附带主密钥或明文。 */
export interface SealedCredential {
	psk_encrypted: number[];
	nonce: number[];
	key_version: number;
	revision: number;
}

/** 仅从 D1 获取处于启用状态的凭证密文。 */
export function readEnvelope(db: D1Database, uuid: string) {
	return db.prepare(`SELECT c.psk_encrypted, c.nonce, c.key_version, c.revision
		FROM probe_credentials c JOIN probe_devices p USING (device_uuid)
		WHERE c.device_uuid = ? AND p.enabled = 1`).bind(uuid).first<SealedCredential>();
}

/** 按 UUID 和版本解封密文，返回不可导出的 HMAC 密钥。缓存结果仍需核对 D1。 */
export async function openCredential(
	uuid: string, row: SealedCredential, resolve: (version: number) => Uint8Array
) {
	if (!Number.isSafeInteger(row.revision) || row.revision < 1 ||
		row.nonce.length !== 12 || row.psk_encrypted.length !== 48) throw new Error('凭证格式无效');
	const key = await importMaster({ version: row.key_version, bytes: resolve(row.key_version) });
	const raw = await crypto.subtle.decrypt(
		parameters(uuid, row.key_version, row.revision, new Uint8Array(row.nonce)),
		key, new Uint8Array(row.psk_encrypted)
	);
	try {
		const hmac = await crypto.subtle.importKey(
			'raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify', 'sign']
		);
		return { hmac, revision: row.revision, keyVersion: row.key_version };
	} finally {
		new Uint8Array(raw).fill(0);
	}
}

/** 按凭证修订号替换 PSK 或重新封装，版本冲突或设备不存在时返回 false。 */
export async function rotateCredential(
	db: D1Database, uuid: string, revision: number, psk: Uint8Array, master: MasterKey
) {
	const { ciphertext, iv } = await seal(uuid, psk, master, revision + 1);
	const result = await db.prepare(`UPDATE probe_credentials
		SET psk_encrypted = ?, nonce = ?, key_version = ?, revision = revision + 1, updated_at = unixepoch()
		WHERE device_uuid = ? AND revision = ?`).bind(ciphertext, iv, master.version, uuid, revision).run();
	return result.meta.changes === 1;
}

/** 启停设备并递增设备配置版本，设备不存在时返回 false。 */
export async function setDeviceEnabled(db: D1Database, uuid: string, enabled: boolean) {
	const result = await db.prepare(`UPDATE probe_devices SET enabled = ?, revision = revision + 1, updated_at = unixepoch()
		WHERE device_uuid = ?`).bind(Number(enabled), uuid).run();
	return result.meta.changes === 1;
}

/** 注销设备并级联删除快照、凭证和历史，不存在时返回 false。 */
export async function deleteDevice(db: D1Database, uuid: string) {
	const result = await db.prepare('DELETE FROM probe_devices WHERE device_uuid = ?').bind(uuid).run();
	return result.meta.changes > 0;
}

/** 一次更新单机公开策略，设备不存在或版本冲突时返回 false。公开前必须指定名称。 */
export async function saveDeviceDisplay(db: D1Database, uuid: string, revision: number,
	input: DisplayPolicy & { name: string | null; visibility: number }) {
	const { name, visibility, permissions, whitelist, blacklist } = input;
	if (!Number.isSafeInteger(revision) || revision < 1 || ![0, 1, 2].includes(visibility) ||
		(name === null ? visibility !== 0 : typeof name !== 'string' || !name.trim())) {
		throw new TypeError('无效的设备展示信息');
	}
	for (const key of ['permissions', 'whitelist', 'blacklist'] as const) validateDisplay(key, input[key], true);
	const result = await db.prepare(`UPDATE probe_devices SET name=?, visibility=?, permissions=?,
		whitelist=?, blacklist=?, revision=revision+1, updated_at=unixepoch()
		WHERE device_uuid=? AND revision=?`).bind(name?.trim() ?? null, visibility, permissions,
		JSON.stringify(whitelist), JSON.stringify(blacklist), uuid, revision).run();
	return result.meta.changes === 1;
}
