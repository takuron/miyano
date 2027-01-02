import type { Request } from '@cloudflare/workers-types';
import { httpCheckPolicy } from '../inspection/http-probe.ts';
import { probeBase } from '../protocol/router.ts';
import { masterKey } from '../storage/devices.ts';
import { displayFields, displayLevel, displayTemplates, globalFields, historyFields, type DisplayPolicy } from '../storage/display.ts';
import { edgeCache } from '../storage/edge-cache.ts';
import {
	fixedDefaults, readCategoryFresh, readSettingFresh, saveDisplayPolicy, saveHttpThresholds,
	saveSetting, validateSetting, validateThresholds, type Settings
} from '../storage/settings.ts';
import { queryScope } from './auth.ts';
import { ApiError, stored } from './errors.ts';

const categories = ['probe', 'display', 'scheduler', 'http_check'] as const;
type Category = typeof categories[number];
type Body = Record<string, unknown>;
const invalid = () => new ApiError(400, 'INVALID_REQUEST');
const missing = () => new ApiError(404, 'NOT_FOUND');
const conflict = () => new ApiError(409, 'SETTING_CONFLICT');

/** 限定面板设置路径，动态认证状态永不进入配置分派。 */
export function matchSettings(path: string) {
	const match = /^\/api\/v1\/admin\/settings(?:\/(probe|display|scheduler|http_check|readonly)(?:\/([a-z_]+)(?:\/([1-9]\d*))?)?)?$/.exec(path);
	if (!match) return null;
	const category = match[1] as Category | 'readonly' | undefined;
	const key = match[2], id = match[3];
	if (id && !(category === 'display' && key === 'templates')) return null;
	const write = category !== 'readonly' && (key === 'update' || key === 'reset' ||
		(category === 'display' && key === 'preview'));
	return { category, key, id, method: write ? 'POST' : 'GET' };
}

// 只有管理员显式读取单项时才拼接入口，避免批量配置和页面初始数据携带随机路径。
function readonlySettings(request: Request, env: App.WorkerEnv, key?: string) {
	if (key === 'probe_base_url') {
		const base = probeBase(env.PROBE_PATH);
		const value = base ? new URL(request.url).origin + base : null;
		return { category: 'readonly', key, value, readonly: true };
	}
	const policy = httpCheckPolicy(env.HTTP_CHECK_ALLOWED_URLS);
	const readers: Record<string, () => unknown> = {
		admin_username: () => env.ADMIN_USERNAME,
		probe_path_configured: () => probeBase(env.PROBE_PATH) !== null,
		psk_master_key_configured: () => {
			try { masterKey(env, 1).fill(0); return true; }
			catch { return false; }
		},
		http_check_url_policy: () => policy.mode,
		http_check_allowed_url_count: () => policy.urls.size,
		api_version: () => 'v1',
		protocol_version: () => 1,
		field_registry_revision: () => 10,
		permission_templates_revision: () => 1
	};
	if (!key) return Object.fromEntries(Object.entries(readers).map(([name, read]) => [name, read()]));
	if (!Object.hasOwn(readers, key)) throw missing();
	return { category: 'readonly', key, value: readers[key](), readonly: true };
}

function exact(body: Body, keys: string[]) {
	if (Object.keys(body).length !== keys.length || !keys.every(key => Object.hasOwn(body, key))) throw invalid();
}

function revision(value: unknown) {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value === Number.MAX_SAFE_INTEGER) {
		throw invalid();
	}
	return value;
}

// 只将请求值的校验失败映射为 400，D1 解码或提交失败仍由 stored 处理。
function checked<T>(validate: () => T) {
	try { return validate(); }
	catch { throw new ApiError(400, 'INVALID_SETTING'); }
}

async function writeGroup(env: App.WorkerEnv, category: 'display' | 'http_check', action: string, body: Body) {
	const defaults = fixedDefaults(category)!;
	const keys = Object.keys(defaults);
	const reset = action === 'reset', preview = action === 'preview';
	exact(body, [...(reset ? [] : keys), ...(preview ? [] : keys.map(key => key + '_revision'))]);
	const values = reset ? defaults : body;
	const versions = (key: string) => revision(body[key + '_revision']);
	const next = (revisions: Record<string, number>) =>
		Object.fromEntries(keys.map(key => [key, revisions[key] + 1]));

	if (category === 'display') {
		const policy = { permissions: values.permissions, whitelist: values.whitelist, blacklist: values.blacklist } as DisplayPolicy;
		const fields = checked(() => globalFields(policy));
		if (preview) {
			const effective_fields = [...fields].sort();
			return {
				permissions: policy.permissions, effective_fields, field_count: fields.size,
				sensitive_fields: effective_fields.filter(id => displayLevel(id) === 2),
				trend_fields: effective_fields.filter(id => historyFields.has(id))
			};
		}
		const revisions = {
			permissions: versions('permissions'), whitelist: versions('whitelist'), blacklist: versions('blacklist')
		};
		if (!await stored(saveDisplayPolicy(env.DB, { values: policy, revisions }))) throw conflict();
		return { values: policy, revisions: next(revisions) };
	}

	const thresholds = { degrade_ms: values.degrade_ms as number, timeout_ms: values.timeout_ms as number };
	checked(() => {
		for (const key of keys) validateSetting(category, key, values[key]);
		validateThresholds(thresholds.degrade_ms, thresholds.timeout_ms);
	});
	const revisions = { degrade_ms: versions('degrade_ms'), timeout_ms: versions('timeout_ms') };
	if (!await stored(saveHttpThresholds(env.DB, { values: thresholds, revisions }))) throw conflict();
	return { values: thresholds, revisions: next(revisions) };
}

/** 管理员配置读写和展示预览，HTTP 与页面共用权限、参数和版本校验。 */
export async function settingsApi(request: Request, env: App.WorkerEnv,
	route: NonNullable<ReturnType<typeof matchSettings>>, body: Body) {
	if (await queryScope(request, env) !== 'admin') throw new ApiError(401, 'AUTH_REQUIRED');
	const { category, key, id, method } = route;
	if (!category) {
		const params = new URL(request.url).searchParams;
		const include = params.get('include_readonly');
		if (params.size && (params.size !== 1 || (include !== 'true' && include !== 'false'))) throw invalid();
		const entries = await stored(Promise.all(categories.map(async name => [name, await readCategoryFresh(env.DB, name)])));
		return { ...Object.fromEntries(entries), ...(include === 'true' ? { readonly: readonlySettings(request, env) } : {}) };
	}
	if (category === 'readonly') return readonlySettings(request, env, key);
	const defaults = fixedDefaults(category)!;
	if (!key) return stored(readCategoryFresh(env.DB, category));
	if (category === 'display') {
		if (key === 'fields') return { fields: displayFields };
		if (key === 'templates') {
			if (!id) return { default: defaults.permissions, templates: displayTemplates };
			const template = displayTemplates.find(item => String(item.id) === id);
			if (!template) throw missing();
			return template;
		}
	}
	if (method === 'GET') {
		if (!Object.hasOwn(defaults, key)) throw missing();
		const entry = await stored(readSettingFresh(env.DB, category, key));
		return { category, key, ...entry, default: defaults[key], readonly: false };
	}
	if (category === 'display' || category === 'http_check') return writeGroup(env, category, key, body);

	exact(body, key === 'reset' ? ['key', 'revision'] : ['key', 'value', 'revision']);
	const field = body.key, expected = revision(body.revision);
	if (typeof field !== 'string' || !Object.hasOwn(defaults, field)) throw invalid();
	const value = key === 'reset' ? defaults[field] : body.value;
	checked(() => validateSetting(category, field, value));
	const context = { DB: env.DB, SCHEDULER: env.SCHEDULER, cache: edgeCache(new URL(request.url).origin) };
	const saved = await stored(category === 'scheduler'
		? saveSetting(context, category, 'tick_s', value as number, expected)
		: saveSetting(context, category, field as keyof Settings, value as string[], expected));
	if (!saved) throw conflict();
	return { key: field, value, revision: expected + 1 };
}
