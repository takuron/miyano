import { diagnostics, listDevices } from '../storage/queries.ts';
import { notifyScheduler } from '../inspection/client.ts';
import type { Request } from '@cloudflare/workers-types';
import {
	deleteManagedDevice, masterKey, readDeviceConfig, registerDevice, rotateManagedCredential,
	updateDeviceConfig, type DeviceConfig
} from '../storage/devices.ts';
import { validateDisplay } from '../storage/display.ts';
import { queryScope } from './auth.ts';
import { ApiError, stored } from './errors.ts';

type Body = Record<string, unknown>;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const invalid = () => new ApiError(400, 'INVALID_REQUEST');
const conflict = () => new ApiError(409, 'DEVICE_CONFLICT');
const defaults: DeviceConfig = {
	enabled: true, expected_report_interval_s: 300, offline_after_periods: 3,
	name: null, description: null, group_name: null, region: null, location: null, provider: null,
	tags: [], sort_order: 0, visibility: 0, permissions: 0, whitelist: [], blacklist: []
};

/** 仅匹配管理集合、单机配置及固定写操作，UUID 在认证后校验。 */
export function matchAdminDevice(tail: string, method: string) {
	if (!tail && method === 'GET') return { action: 'list', uuid: '', method: 'GET' } as const;
	if (!tail) return { action: 'register', uuid: '', method: 'POST' } as const;
	const match = /^\/([^/]+)(?:\/(update|rotate-psk|delete|diagnostics))?$/.exec(tail);
	if (!match) return null;
	return { action: match[2] ?? 'read', uuid: match[1], method: match[2] && match[2] !== 'diagnostics' ? 'POST' : 'GET' };
}

function text(value: unknown, limit: number) {
	if (typeof value !== 'string') throw invalid();
	const trimmed = value.trim();
	if (!trimmed || /[\u0000\ud800-\udfff]/u.test(trimmed) ||
		new TextEncoder().encode(trimmed).length > limit) throw invalid();
	return trimmed;
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER) {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw invalid();
	return value;
}

// 仅校验和规范化本次传入的字段，保留旧设备未修改的资料。
function configure(base: DeviceConfig, patch: Body) {
	const config = { ...base };
	for (const [key, value] of Object.entries(patch)) {
		switch (key) {
			case 'name': case 'description': case 'group_name': case 'region': case 'location': case 'provider':
				config[key] = value === null ? null : text(value, key === 'description' ? 1024 : 128);
				break;
			case 'enabled':
				if (typeof value !== 'boolean') throw invalid();
				config.enabled = value;
				break;
			case 'tags':
				if (!Array.isArray(value) || value.length > 16) throw invalid();
				config.tags = value.map(item => text(item, 64));
				if (new Set(config.tags).size !== config.tags.length) throw invalid();
				break;
			case 'sort_order': config.sort_order = integer(value, -2147483648, 2147483647); break;
			case 'expected_report_interval_s': config.expected_report_interval_s = integer(value, 60); break;
			case 'offline_after_periods': config.offline_after_periods = integer(value, 3); break;
			case 'visibility': config.visibility = integer(value, 0, 2); break;
			case 'permissions': case 'whitelist': case 'blacklist':
				try {
					validateDisplay(key, value, true);
				} catch {
					throw invalid();
				}
				if (key === 'permissions') config.permissions = value as number;
				else config[key] = value as string[];
				break;
			default: throw invalid();
		}
	}
	if ((config.visibility !== 0 && !config.name) ||
		config.expected_report_interval_s * config.offline_after_periods > 9007199254740) throw invalid();
	return config;
}

function keyMaterial(env: App.WorkerEnv, value: unknown) {
	if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw invalid();
	const raw = atob(value);
	if (btoa(raw) !== value) throw invalid();
	try {
		return { psk: Uint8Array.from(raw, c => c.charCodeAt(0)), master: { version: 1, bytes: masterKey(env, 1) } };
	} catch {
		throw new ApiError(503, 'SERVICE_UNAVAILABLE');
	}
}

async function credentialTag(nonce: Uint8Array<ArrayBuffer>) {
	const hash = await crypto.subtle.digest('SHA-256', nonce);
	return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function register(env: App.WorkerEnv, body: Body) {
	const { device_uuid, psk_base64, ...patch } = body;
	if (typeof device_uuid !== 'string' || !uuidPattern.test(device_uuid) ||
		typeof patch.name !== 'string' || patch.enabled === undefined || patch.visibility === undefined) throw invalid();
	const config = configure(defaults, patch);
	const { psk, master } = keyMaterial(env, psk_base64);
	let created;
	try {
		created = await registerDevice(env.DB, device_uuid, psk, master, config);
	} catch {
		// 以唯一约束裁决并发登记，不解析或返回数据库错误文本。
		if (await stored(readDeviceConfig(env.DB, device_uuid))) throw new ApiError(409, 'DEVICE_EXISTS');
		throw new ApiError(503, 'SERVICE_UNAVAILABLE');
	} finally {
		psk.fill(0);
	}
	return { ...config, device_uuid, revision: 1, updated_at: created.updated_at,
		credential_tag: await credentialTag(created.nonce) };
}

/** 管理操作必须显式通过 Access 鉴权，读写均只返回配置或删除回执。 */
export async function manageDevice(request: Request, env: App.WorkerEnv,
	route: NonNullable<ReturnType<typeof matchAdminDevice>>, body: Body) {
	if (await queryScope(request, env) !== 'admin') throw new ApiError(401, 'AUTH_REQUIRED');
	const { action, uuid } = route;
	if (action === 'list') {
		const params = new URL(request.url).searchParams;
		for (const [key, value] of params) {
			if (!['page', 'page_size', 'style'].includes(key) || params.getAll(key).length !== 1 || !/^\d+$/.test(value)) throw invalid();
		}
		const page = integer(Number(params.get('page') ?? 1), 1);
		const size = integer(Number(params.get('page_size') ?? 50), 1, 500);
		if (Number(params.get('style')) !== 0 || !Number.isSafeInteger((page - 1) * size)) throw invalid();
		return { scope: 'admin', ...await stored(listDevices(env.DB, { now: Date.now(), admin: true, all: false, page, size })) };
	}
	if (action === 'register') {
		const created = await register(env, body);
		await notifyScheduler(env, created.device_uuid);
		return created;
	}
	if (!uuidPattern.test(uuid)) throw invalid();
	if (action === 'diagnostics') {
		const result = await stored(diagnostics(env.DB, uuid, Date.now()));
		if (!result) throw new ApiError(404, 'NOT_FOUND');
		return result;
	}
	const device = await stored(readDeviceConfig(env.DB, uuid));
	if (!device) throw new ApiError(404, 'NOT_FOUND');
	const tag = await credentialTag(device.nonce);
	if (action === 'read') return { ...device.config, credential_tag: tag };

	const { revision, credential_tag, ...patch } = body;
	integer(revision, 1);
	if (typeof credential_tag !== 'string' || !/^[0-9a-f]{64}$/.test(credential_tag)) throw invalid();
	if (revision !== device.config.revision || credential_tag !== tag) throw conflict();
	const count = Object.keys(patch).length;
	if (action === 'delete') {
		if (count !== 1 || patch.confirm_uuid !== uuid) throw invalid();
		if (!await stored(deleteManagedDevice(env.DB, device))) throw conflict();
		await notifyScheduler(env, uuid);
		return { device_uuid: uuid, deleted: true };
	}
	if (action === 'rotate-psk') {
		if (count !== 1) throw invalid();
		const { psk, master } = keyMaterial(env, patch.psk_base64);
		try {
			const nonce = await stored(rotateManagedCredential(env.DB, device, psk, master));
			if (!nonce) throw conflict();
			return { ...device.config, credential_tag: await credentialTag(nonce) };
		} finally {
			psk.fill(0);
		}
	}
	if (action !== 'update' || !count) throw invalid();
	const config = configure(device.config, patch);
	const saved = await stored(updateDeviceConfig(env.DB, device, config));
	if (!saved) throw conflict();
	if (config.enabled !== device.config.enabled ||
		config.expected_report_interval_s !== device.config.expected_report_interval_s ||
		config.offline_after_periods !== device.config.offline_after_periods) {
		await notifyScheduler(env, uuid);
	}
	return { ...config, ...saved, credential_tag: tag };
}
