import { notifyScheduler } from '../inspection/client.ts';
import type { StorageContext as Bindings } from './edge-cache.ts';
import type { D1Database } from '@cloudflare/workers-types';
import { validateDisplay, type DisplayPolicy } from './display.ts';
import { curves, catalog, collectionCategories, collectionIds, type CollectionPolicy } from '../ingest/catalog.ts';

/** 探针类别的固定配置。字段列表使用协议完整字段名。 */
export type Settings = CollectionPolicy & {
	summary_fields: string[];
	history_fields: string[];
};

type CachePolicy = { mode: 'none' } | { mode: 'category'; ttl: number }
	| { mode: 'entry'; ttl: number; projectionOnly?: boolean };

/** 服务端统一选择缓存粒度，未列出的类别默认直读 D1。 */
export const settingsCachePolicy: Readonly<Record<string, CachePolicy>> = {
	scheduler: { mode: 'none' },
	http_check: { mode: 'none' },
	probe: { mode: 'category', ttl: 3600 },
	auth_session: { mode: 'none' },
	auth_limit: { mode: 'entry', ttl: 65, projectionOnly: true }
};

type Row = { key: string; value: string; revision: number };
type Entry = { value: unknown; revision: number };
type Group = { values: Record<string, unknown>; revisions: Record<string, number> };
type ProbeGroup = { values: Settings; revisions: Record<keyof Settings, number> };

const defaults: Settings = {
	summary_fields: [], history_fields: Object.keys(curves),
	collection_categories: [], collection_blacklist: []
};

const displayDefaults: DisplayPolicy = { permissions: 2, whitelist: [], blacklist: [] };
const schedulerDefaults = { tick_s: 60 };
type HttpThresholds = { degrade_ms: number; timeout_ms: number };

/** HTTP 探测全局阈值，单位毫秒。缺少配置行时使用默认值和版本 0。 */
export const httpCheckDefaults: Readonly<HttpThresholds> = Object.freeze({ degrade_ms: 500, timeout_ms: 5000 });

type FixedSettings = { scheduler: typeof schedulerDefaults; http_check: HttpThresholds; probe: Settings; display: DisplayPolicy };
type HttpGroup = { values: HttpThresholds; revisions: Record<keyof HttpThresholds, number> };
type DisplayGroup = { values: DisplayPolicy; revisions: Record<keyof DisplayPolicy, number> };

/** 查询后端固定配置的缺省值，动态类别没有默认配置。 */
export function fixedDefaults(category: string): Readonly<Record<string, unknown>> | undefined {
	if (category === 'http_check') return httpCheckDefaults;
	if (category === 'scheduler') return schedulerDefaults;
	return category === 'probe' ? defaults : category === 'display' ? displayDefaults : undefined;
}

function checkCategory(category: string) {
	if (typeof category !== 'string' || !category) throw new TypeError('无效的配置类别');
}

function policy(category: string): CachePolicy {
	checkCategory(category);
	return Object.hasOwn(settingsCachePolicy, category) ? settingsCachePolicy[category] : { mode: 'none' };
}

function checkKey(category: string, key: string) {
	const fixed = fixedDefaults(category);
	if (typeof key !== 'string' || !key || (fixed && !Object.hasOwn(fixed, key))) {
		throw new TypeError('无效的配置键');
	}
}

/** 校验配置键和值，供请求入参和存储记录共用。 */
export function validateSetting(category: string, key: string, value: unknown) {
	checkKey(category, key);
	if (value === null) throw new TypeError('配置值不能为 null');
	if (category === 'display') return validateDisplay(key, value);
	if (category === 'http_check') {
		// 全局租约为 30 秒，为配置复核和结果提交留出 5 秒。
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 25000) {
			throw new RangeError('HTTP 探测阈值必须是 1 至 25000 的整数毫秒');
		}
		return;
	}
	if (category === 'scheduler') {
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 ||
			!Number.isSafeInteger(Date.now() + 60 * value * 1000)) {
			throw new RangeError('巡查周期必须是能安全计算计划期限的正整数秒');
		}
		return;
	}
	if (category !== 'probe') return;
	const allowed = (id: string) => {
		if (key === 'collection_categories') return collectionCategories.has(id);
		if (key === 'collection_blacklist') return collectionIds.has(id);
		return Object.hasOwn(key === 'history_fields' ? curves : catalog, id);
	};
	if (!Array.isArray(value) || value.length !== new Set(value).size ||
		!value.every((id) => typeof id === 'string' && allowed(id))) {
		throw new TypeError('字段列表无效或含重复键');
	}
}

/** 返回允许整类缓存的键与秒数，关闭缓存时返回 null，供协议层并行读取。 */
export function categoryCache(category: string) {
	const cache = policy(category);
	return cache.mode === 'category' ? { key: 'settings:v2:' + category, ttl: cache.ttl } : null;
}

/** 本次上报已并行读取的 probe 缓存和后台回填函数。 */
export interface SettingsCache {
	raw: string | null;
	store: (raw: string) => void;
}

function decodeRow(category: string, row: Row): Entry {
	if (typeof row.value !== 'string' || !Number.isSafeInteger(row.revision) || row.revision <= 0) {
		throw new TypeError('无效的配置记录');
	}
	const value: unknown = JSON.parse(row.value);
	validateSetting(category, row.key, value);
	return { value, revision: row.revision };
}

/** 校验两个已通过单项检查的 HTTP 阈值，单位为毫秒。 */
export function validateThresholds(degrade: number, timeout: number) {
	if (degrade >= timeout) throw new RangeError('HTTP 降级阈值必须小于超时阈值');
}

function decode(category: string, rows: Row[]): Group {
	if (!Array.isArray(rows)) throw new TypeError('无效的配置记录');
	const values = new Map<string, unknown>(Object.entries(structuredClone(fixedDefaults(category) ?? {})));
	const revisions = new Map<string, number>(Array.from(values.keys(), key => [key, 0]));
	for (const row of rows) {
		const { key } = row;
		if (revisions.get(key)) throw new TypeError('重复配置键');
		const { value, revision } = decodeRow(category, row);
		values.set(key, value);
		revisions.set(key, revision);
	}
	if (category === 'http_check') validateThresholds(values.get('degrade_ms') as number, values.get('timeout_ms') as number);
	return { values: Object.fromEntries(values), revisions: Object.fromEntries(revisions) };
}

function cachedCategory(category: string, raw: string | null) {
	if (!raw) return null;
	try {
		const data = JSON.parse(raw);
		if (data.category === category) return decode(category, data.rows);
	} catch {
		// 损坏的缓存只能触发回源，D1 的校验错误仍向上抛出。
	}
	return null;
}

async function loadCategory(
	db: D1Database, category: string, store?: (raw: string) => void | Promise<void>
) {
	const { results } = await db.prepare('SELECT key, value, revision FROM board_settings WHERE category=?')
		.bind(category).all<Row>();
	const settings = decode(category, results);
	if (store) await store(JSON.stringify({ category, rows: results }));
	return settings;
}

/** 解析与设备权限同批读取的展示策略，缺省键使用固定默认值。 */
export function decodeDisplay(rows: Row[]) {
	return decode('display', rows) as DisplayGroup;
}

/** 直接从 D1 同批读取和校验两项 HTTP 探测阈值。 */
export function readCategoryFresh(db: D1Database, category: 'http_check'): Promise<HttpGroup>;
/** 展示权限直接读 D1，禁止使用最终一致的缓存。 */
export function readCategoryFresh(db: D1Database, category: 'display'): Promise<DisplayGroup>;
/** 直接从 D1 读取探针配置，缺省键补默认值。 */
export function readCategoryFresh(db: D1Database, category: 'probe'): Promise<ProbeGroup>;
/** 动态类别按原始 JSON 值返回，业务模块自行校验。 */
export function readCategoryFresh(db: D1Database, category: string): Promise<Group>;
export async function readCategoryFresh(db: D1Database, category: string) {
	checkCategory(category);
	return loadCategory(db, category);
}

/** 读取全局 HTTP 降级及超时阈值，单位毫秒。 */
export function readCategory(env: Bindings, category: 'http_check'): Promise<HttpGroup>;
/** 读取不缓存的展示配置。 */
export function readCategory(env: Bindings, category: 'display'): Promise<DisplayGroup>;
/** 按默认策略读取探针配置。 */
export function readCategory(env: Bindings, category: 'probe'): Promise<ProbeGroup>;
/** 精确读取一个类别，非整类缓存类别直接查 D1。 */
export function readCategory(env: Bindings, category: string): Promise<Group>;
export async function readCategory({ DB, cache: edge }: Bindings, category: string) {
	const cache = categoryCache(category);
	if (!cache) return readCategoryFresh(DB, category);
	const hit = cachedCategory(category, await edge?.get(cache.key) ?? null);
	return hit ?? loadCategory(DB, category, raw =>
		edge?.put(cache.key, raw, cache.ttl));
}

/** 复用握手或报告预读结果，避免重复请求缓存。冲突重试仅允许回填。 */
export async function readProbeSettings(db: D1Database, cache?: SettingsCache) {
	if (!cache || !categoryCache('probe')) return readCategoryFresh(db, 'probe');
	return (cachedCategory('probe', cache.raw) ?? await loadCategory(db, 'probe', raw => cache.store(raw))) as ProbeGroup;
}

/** 强制读 D1 的固定配置单键，缺行返回默认值与版本 0。 */
export function readSettingFresh<C extends keyof FixedSettings, K extends keyof FixedSettings[C] & string>(db: D1Database, category: C, key: K):
	Promise<{ value: FixedSettings[C][K]; revision: number }>;
/** 直接读任意类别的单行，未配置默认值时缺行返回 null。 */
export function readSettingFresh(db: D1Database, category: string, key: string): Promise<Entry | null>;
export async function readSettingFresh(db: D1Database, category: string, key: string) {
	checkCategory(category);
	checkKey(category, key);
	const row = await db.prepare('SELECT key, value, revision FROM board_settings WHERE category=? AND key=?')
		.bind(category, key).first<Row>();
	if (row) return decodeRow(category, row);
	const fixed = fixedDefaults(category);
	return fixed ? { value: structuredClone(fixed[key]), revision: 0 } : null;
}

function entryKey(category: string, key: string) {
	return 'settings:v2:entry:' + encodeURIComponent(category) + ':' + encodeURIComponent(key);
}

/** 单键优先复用探针类别缓存，未命中只查询该行。 */
export function readSetting<C extends keyof FixedSettings, K extends keyof FixedSettings[C] & string>(env: Bindings, category: C, key: K):
	Promise<{ value: FixedSettings[C][K]; revision: number }>;
/** 读取完整配置。受限的认证投影不能代替完整记录，缺行返回 null。 */
export function readSetting(env: Bindings, category: string, key: string): Promise<Entry | null>;
export async function readSetting({ DB, cache: edge }: Bindings, category: string, key: string) {
	checkKey(category, key);
	const rule = policy(category);
	// 认证完整行必须直读 D1，只有限流提示可单独缓存。
	if (rule.mode === 'entry' && !rule.projectionOnly) {
		const cacheKey = entryKey(category, key);
		return readCachedEntry({ DB, cache: edge }, category, cacheKey, raw => {
			const row = raw as Entry;
			validateSetting(category, key, row.value);
			return row.value !== undefined && Number.isSafeInteger(row.revision) && row.revision > 0 ? row : null;
		}, () => readSettingFresh(DB, category, key));
	}
	const cache = categoryCache(category);
	if (cache) {
		const hit = cachedCategory(category, await edge?.get(cache.key) ?? null);
		if (hit && Object.hasOwn(hit.values, key)) return { value: hit.values[key], revision: hit.revisions[key] };
	}
	return readSettingFresh(DB, category, key);
}

/** 复用按元素缓存。只缓存业务允许的投影，未命中调用直读函数，空值不写入缓存。 */
export async function readCachedEntry<T>(
	env: Bindings, category: string, cacheKey: string,
	parse: (value: unknown) => T | null, fresh: () => Promise<T | null>
) {
	const cache = policy(category);
	if (!env.cache || cache.mode !== 'entry') return fresh();
	try {
		const raw = await env.cache.get(cacheKey);
		if (raw) {
			const hit = parse(JSON.parse(raw));
			if (hit !== null) return hit;
		}
	} catch {
		// 读取失败或缓存损坏时走相同的 D1 回退路径。
	}
	const value = await fresh();
	if (value !== null) {
		try {
			await env.cache.put(cacheKey, JSON.stringify(value), cache.ttl);
		} catch {
			// 可选缓存不可用时仍返回 D1 的结果。
		}
	}
	return value;
}

// 同时核对另一阈值的版本，防止并发写入各自合法、组合无效的两个值。
async function saveThreshold(db: D1Database, key: keyof HttpThresholds, value: number, revision: number) {
	const other = key === 'degrade_ms' ? 'timeout_ms' : 'degrade_ms';
	const peer = await readSettingFresh(db, 'http_check', other);
	if (key === 'degrade_ms') validateThresholds(value, peer.value);
	else validateThresholds(peer.value, value);
	const result = await db.prepare(`INSERT INTO board_settings(category,key,value,revision,updated_at)
		SELECT 'http_check', ?1, ?2, ?3+1, unixepoch()
		WHERE coalesce((SELECT revision FROM board_settings WHERE category='http_check' AND key=?1),0)=?3
			AND coalesce((SELECT revision FROM board_settings WHERE category='http_check' AND key=?4),0)=?5
		ON CONFLICT(category,key) DO UPDATE SET value=excluded.value, revision=excluded.revision,
			updated_at=excluded.updated_at`).bind(key, JSON.stringify(value), revision, other, peer.revision).run();
	return result.meta.changes === 1;
}

/**
 * 按类别和键保存固定配置。创建传版本 0，修改传上次读取的版本。
 * @returns 成功时尝试清除本地缓存并返回 true，版本冲突返回 false。
 */
export async function saveSetting<C extends keyof FixedSettings, K extends keyof FixedSettings[C] & string>(
	env: Bindings, category: C, key: K, value: FixedSettings[C][K], revision: number
) {
	const { DB: db, cache: edge } = env;
	if (!fixedDefaults(category)) throw new TypeError('未知固定配置类别');
	validateSetting(category, key, value);
	if (!Number.isSafeInteger(revision) || revision < 0) throw new RangeError('无效的配置版本');
	if (category === 'http_check') return saveThreshold(db, key as keyof HttpThresholds, value as number, revision);
	const write = revision === 0
		? db.prepare(`INSERT INTO board_settings(category,key,value,updated_at) VALUES (?,?,?,unixepoch())
			ON CONFLICT(category,key) DO NOTHING`).bind(category, key, JSON.stringify(value))
		: db.prepare(`UPDATE board_settings SET value=?, revision=revision+1, updated_at=unixepoch()
			WHERE category=? AND key=? AND revision=?`).bind(JSON.stringify(value), category, key, revision);
	// 仅成功更新探针摘要字段时清空旧摘要，避免其他类别的同名键影响设备。
	const result = category === 'probe' && key === 'summary_fields'
		? (await db.batch([write, db.prepare(`UPDATE probe_latest SET summary='{}',
			revision=revision+1 WHERE changes()=1 AND summary<>'{}'`)]))[0]
		: await write.run();
	if (result.meta.changes !== 1) return false;
	if (category === 'scheduler') await notifyScheduler(env);
	const rule = policy(category);
	if (rule.mode !== 'none') {
		const cacheKey = rule.mode === 'category' ? 'settings:v2:' + category : entryKey(category, key);
		await edge?.delete(cacheKey);
	}
	return true;
}

/** 将固定配置写回默认值并递增版本，保留并发检查。 */
export async function resetSetting<C extends keyof FixedSettings, K extends keyof FixedSettings[C] & string>(
	env: Bindings, category: C, key: K, revision: number
) {
	checkKey(category, key);
	const fixed = fixedDefaults(category);
	if (!fixed) throw new TypeError('未知固定配置类别');
	return saveSetting(env, category, key, fixed[key] as FixedSettings[C][K], revision);
}

/** 一次替换全局展示模板与两份名单，三项版本必须同时匹配，缺行版本为 0。 */
export async function saveDisplayPolicy(db: D1Database, { values, revisions }: DisplayGroup) {
	return saveGroup(db, 'display', { values, revisions });
}

/** 原子替换 HTTP 探测阈值，两个版本必须同时匹配。 */
export async function saveHttpThresholds(db: D1Database, group: HttpGroup) {
	validateThresholds(group.values.degrade_ms, group.values.timeout_ms);
	return saveGroup(db, 'http_check', group);
}

async function saveGroup(db: D1Database, category: 'display' | 'http_check', { values, revisions }: Group) {
	const keys = Object.keys(fixedDefaults(category)!);
	const args = [];
	for (const key of keys) {
		validateSetting(category, key, values[key]);
		if (!Number.isSafeInteger(revisions[key]) || revisions[key] < 0) throw new RangeError('无效的配置版本');
		args.push(key, JSON.stringify(values[key]), revisions[key]);
	}
	// 只按固定键生成占位符。先物化整组版本判定，任一冲突都不能写入部分配置。
	const slots = keys.map(() => '(?,?,?)').join(',');
	const result = await db.prepare(`WITH desired(k,v,r) AS (VALUES ${slots}),
		valid AS MATERIALIZED (SELECT 1 WHERE NOT EXISTS (
			SELECT 1 FROM desired LEFT JOIN board_settings ON category=? AND key=k
			WHERE coalesce(revision,0)<>r))
		INSERT INTO board_settings(category,key,value,revision,updated_at)
		SELECT ?, k, v, r+1, unixepoch() FROM desired, valid WHERE true
		ON CONFLICT(category,key) DO UPDATE SET value=excluded.value, revision=excluded.revision,
			updated_at=excluded.updated_at`).bind(...args, category, category).run();
	return result.meta.changes === keys.length;
}
