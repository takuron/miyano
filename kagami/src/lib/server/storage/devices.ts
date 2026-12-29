import type { D1Database } from '@cloudflare/workers-types';
import { validateDisplay, type DisplayPolicy } from './display.ts';

/** 由服务端从独立密钥存储载入的 AES-256 主密钥，仅在调用期间使用。 */
export interface MasterKey {
	version: number;
	bytes: Uint8Array;
}

/** 按版本读取探针收包和设备管理共用的主密钥，密钥不可用时抛出异常。 */
export function masterKey(env: App.WorkerEnv, version: number) {
	const key = env.PSK_MASTER_KEY_V1;
	if (version !== 1 || !key || !/^[A-Za-z0-9+/]{43}=$/.test(key)) throw new Error('主密钥不可用');
	const raw = atob(key);
	if (raw.length !== 32 || btoa(raw) !== key) throw new Error('主密钥不可用');
	return Uint8Array.from(raw, c => c.charCodeAt(0));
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

/** 单机可编辑配置，不含探针观测、凭证和预留资产字段。 */
export type DeviceConfig = DisplayPolicy & {
	enabled: boolean;
	expected_report_interval_s: number;
	offline_after_periods: number;
	name: string | null;
	description: string | null;
	group_name: string | null;
	region: string | null;
	location: string | null;
	provider: string | null;
	tags: string[];
	sort_order: number;
	visibility: number;
};

// 读写共用固定列顺序，禁止将请求中的键拼入 SQL。
const columns = [
	'enabled', 'expected_report_interval_s', 'offline_after_periods', 'name', 'description',
	'group_name', 'region', 'location', 'provider', 'tags', 'sort_order', 'visibility',
	'permissions', 'whitelist', 'blacklist'
] as const;

function values(config: DeviceConfig) {
	return columns.map(key => {
		const value = config[key];
		if (Array.isArray(value)) return JSON.stringify(value);
		return typeof value === 'boolean' ? Number(value) : value;
	});
}

type Version = { device_uuid: string; revision: number; updated_at: number };
type ManagedDevice = {
	config: DeviceConfig & Version;
	nonce: Uint8Array<ArrayBuffer>;
	credentialRevision: number;
};

/** 读取单机配置及条件写入所需的凭证版本，停收时仍可读，不加载密文或监控数据。 */
export async function readDeviceConfig(db: D1Database, uuid: string): Promise<ManagedDevice | null> {
	type Row = Omit<DeviceConfig, 'tags' | 'enabled' | 'whitelist' | 'blacklist'> & Version & {
		enabled: number; tags: string; whitelist: string; blacklist: string;
		nonce: number[]; credentialRevision: number;
	};
	const row = await db.prepare(`SELECT d.device_uuid,d.revision,d.updated_at,${columns.join(',')},
		c.nonce,c.revision AS credentialRevision
		FROM probe_devices d JOIN probe_credentials c USING(device_uuid) WHERE d.device_uuid=?`)
		.bind(uuid).first<Row>();
	if (!row) return null;
	const { nonce, credentialRevision, enabled, tags, whitelist, blacklist, ...fields } = row;
	return {
		config: { ...fields, enabled: Boolean(enabled), tags: JSON.parse(tags),
			whitelist: JSON.parse(whitelist), blacklist: JSON.parse(blacklist) },
		nonce: new Uint8Array(nonce), credentialRevision
	};
}

// 条件写入同时检查主表与凭证，防止旧表单命中删除后以同一 UUID 重新登记的设备。
const guard = `device_uuid=? AND revision=? AND EXISTS (
	SELECT 1 FROM probe_credentials c WHERE c.device_uuid=probe_devices.device_uuid
	AND c.revision=? AND c.nonce=?)`;

function conditions(device: ManagedDevice) {
	return [device.config.device_uuid, device.config.revision, device.credentialRevision, device.nonce];
}

/** 原子保存已合并的配置，返回本次提交的版本与时间，冲突返回 null。 */
export function updateDeviceConfig(db: D1Database, device: ManagedDevice, config: DeviceConfig) {
	return db.prepare(`UPDATE probe_devices SET
		inspection_from_ms=CASE WHEN enabled<>? OR expected_report_interval_s<>? OR offline_after_periods<>?
			THEN CAST(round(unixepoch('subsec')*1000) AS INTEGER) ELSE inspection_from_ms END,
		${columns.map(key => key + '=?').join(',')},
		revision=revision+1,updated_at=unixepoch() WHERE ${guard}
		RETURNING device_uuid,revision,updated_at`).bind(Number(config.enabled), config.expected_report_interval_s, config.offline_after_periods,
			...values(config), ...conditions(device)).first<Version>();
}

/** 仅当设备配置和凭证均未变化时级联注销，冲突返回 false。 */
export async function deleteManagedDevice(db: D1Database, device: ManagedDevice) {
	const result = await db.prepare(`DELETE FROM probe_devices WHERE ${guard} RETURNING device_uuid`)
		.bind(...conditions(device)).first();
	return result !== null;
}

/**
 * 原子登记设备、空快照和初始凭证，重复 UUID 不覆盖已有记录。
 * @param config 已校验的初始配置，内部工具省略时保留数据库默认值
 * @param psk 已从标准 Base64 解码的 32 字节设备密钥
 * @returns 本次登记的主表更新时间与生成凭证标识所需的内部 nonce
 * @throws UUID、密钥无效或数据库写入失败时抛出异常
 */
export async function registerDevice(db: D1Database, uuid: string, psk: Uint8Array, master: MasterKey,
	config?: DeviceConfig) {
	if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(uuid)) {
		throw new TypeError('设备标识必须是规范小写 UUID');
	}
	const { ciphertext, iv } = await seal(uuid, psk, master, 1);
	const insert = config
		? db.prepare(`INSERT INTO probe_devices(device_uuid,${columns.join(',')})
			VALUES (?,${columns.map(() => '?').join(',')}) RETURNING updated_at`).bind(uuid, ...values(config))
		: db.prepare('INSERT INTO probe_devices(device_uuid) VALUES (?) RETURNING updated_at').bind(uuid);
	const [created] = await db.batch<{ updated_at: number }>([
		insert,
		db.prepare('INSERT INTO probe_latest(device_uuid) VALUES (?)').bind(uuid),
		db.prepare(`INSERT INTO probe_credentials
			(device_uuid, psk_encrypted, nonce, key_version, created_at, updated_at)
			VALUES (?, ?, ?, ?, unixepoch(), unixepoch())`).bind(uuid, ciphertext, iv, master.version)
	]);
	return { updated_at: created.results[0].updated_at, nonce: iv };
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
	return await replaceCredential(db, uuid, revision, psk, master) !== null;
}

/** 管理员轮换凭证时同时核对主表版本及旧 nonce，成功返回新 nonce，冲突返回 null。 */
export function rotateManagedCredential(db: D1Database, device: ManagedDevice, psk: Uint8Array, master: MasterKey) {
	return replaceCredential(db, device.config.device_uuid, device.credentialRevision, psk, master, device);
}

async function replaceCredential(db: D1Database, uuid: string, revision: number, psk: Uint8Array,
	master: MasterKey, device?: ManagedDevice) {
	const { ciphertext, iv } = await seal(uuid, psk, master, revision + 1);
	const check = device ? ` AND nonce=? AND EXISTS (SELECT 1 FROM probe_devices d
		WHERE d.device_uuid=probe_credentials.device_uuid AND d.revision=?)` : '';
	const result = await db.prepare(`UPDATE probe_credentials
		SET psk_encrypted = ?, nonce = ?, key_version = ?, revision = revision + 1, updated_at = unixepoch()
		WHERE device_uuid = ? AND revision = ?${check}`).bind(ciphertext, iv, master.version, uuid, revision,
		...(device ? [device.nonce, device.config.revision] : [])).run();
	return result.meta.changes === 1 ? iv : null;
}

/** 启停设备并递增设备配置版本，设备不存在时返回 false。 */
export async function setDeviceEnabled(db: D1Database, uuid: string, enabled: boolean) {
	const result = await db.prepare(`UPDATE probe_devices SET
		inspection_from_ms=CASE WHEN enabled<>? THEN CAST(round(unixepoch('subsec')*1000) AS INTEGER)
			ELSE inspection_from_ms END, enabled = ?, revision = revision + 1, updated_at = unixepoch()
		WHERE device_uuid = ?`).bind(Number(enabled), Number(enabled), uuid).run();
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
