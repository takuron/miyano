import type { D1Database, KVNamespace } from '@cloudflare/workers-types';
import { curves, catalog } from '../ingest/catalog.ts';

/** Board 支持的非敏感全局设置。时间单位为秒，数组包含完整字段名。 */
export interface Settings {
	'probe.offline_timeout_s': number;
	'probe.summary_fields': string[];
	'probe.history_fields': string[];
}

const defaults: Settings = {
	'probe.offline_timeout_s': 900,
	'probe.summary_fields': [],
	'probe.history_fields': Object.keys(curves)
};

function validate(key: keyof Settings, value: unknown) {
	if (!Object.hasOwn(defaults, key)) throw new TypeError('未知配置项');
	if (key === 'probe.offline_timeout_s') {
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
			throw new RangeError('超时秒数必须是正整数');
		}
		return;
	}
	const allowed = key === 'probe.history_fields' ? curves : catalog;
	if (!Array.isArray(value) || value.length !== new Set(value).size ||
		!value.every((id) => typeof id === 'string' && Object.hasOwn(allowed, id))) {
		throw new TypeError('字段列表无效或含重复键');
	}
}

/** 仅包含非敏感配置的共享缓存键，格式变化时升级版本。 */
export const settingsKey = 'probe:v1:settings';

/** 本次上报合并读取的 KV 数据，以及异步回填方式。 */
export interface SettingsCache {
	raw: string | null;
	store: (raw: string) => void;
}

type SettingRow = { key: keyof Settings; value: string; revision: number };

function decode(rows: SettingRow[]) {
	if (!Array.isArray(rows)) throw new TypeError('无效的全局配置');
	const values = structuredClone(defaults);
	const revisions = { 'probe.offline_timeout_s': 0, 'probe.summary_fields': 0, 'probe.history_fields': 0 };
	for (const { key, value, revision } of rows) {
		if (typeof key !== 'string' || typeof value !== 'string' || !Number.isSafeInteger(revision) ||
			revision <= 0 || revisions[key] !== 0) throw new TypeError('无效的配置记录');
		const parsed: unknown = JSON.parse(value);
		validate(key, parsed);
		Object.assign(values, { [key]: parsed });
		revisions[key] = revision;
	}
	return { values, revisions };
}

/**
 * 读取全局设置和版本。缺行使用本地默认值和版本 0。
 * @param cache 仅上报计算可用，写入时必须原子核对配置版本。管理读取省略此项。
 */
export async function readSettings(db: D1Database, cache?: SettingsCache) {
	if (cache?.raw) {
		try {
			return decode(JSON.parse(cache.raw));
		} catch {
			// 损坏的缓存不影响上报，D1 中的错误仍应抛出。
		}
	}
	const { results } = await db.prepare('SELECT key, value, revision FROM board_settings').all<SettingRow>();
	const settings = decode(results);
	cache?.store(JSON.stringify(results));
	return settings;
}

/**
 * 保存全局设置。创建时传入版本 0，修改时传入上次读取的版本。
 * @param cache 管理端传入 KV 绑定，在 D1 提交后主动失效。失效失败时由上报版本检查兜底。
 * @returns 成功时为 true，版本冲突时为 false
 */
export async function saveSetting<K extends keyof Settings>(
	db: D1Database, key: K, value: Settings[K], revision: number, cache?: KVNamespace
) {
	validate(key, value);
	if (!Number.isSafeInteger(revision) || revision < 0) throw new RangeError('无效的配置版本');
	const write = revision === 0
		? db.prepare(`INSERT INTO board_settings(key,value,updated_at) VALUES (?1,?2,unixepoch())
			ON CONFLICT(key) DO NOTHING`).bind(key, JSON.stringify(value))
		: db.prepare(`UPDATE board_settings SET value=?2, revision=revision+1, updated_at=unixepoch()
			WHERE key=?1 AND revision=?3`).bind(key, JSON.stringify(value), revision);
	// 配置更改时清空旧摘要，同时阻止在途快照覆盖失效结果。
	const result = key === 'probe.summary_fields'
		? (await db.batch([write, db.prepare(`UPDATE probe_latest SET summary='{}',
			revision=revision+1 WHERE changes()=1 AND summary<>'{}'`)]))[0]
		: await write.run();
	if (result.meta.changes !== 1) return false;
	await cache?.delete(settingsKey).catch(() => {});
	return true;
}
