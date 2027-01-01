import { edgeCache } from './edge-cache.ts';
import type { Defer } from './series-cache.ts';

type Identity = { public_id: string; revision: number };

/** 为已鉴权的展示查询创建缓存。按 UUID、配置版本和窗口隔离，只允许写入可公开的派生数据。 */
export function httpCache(origin: string, now: number, defer?: Defer) {
	const cache = edgeCache(origin);
	return (row: Identity, variant: string, ttl: number) => {
		const key = `http:v1:${row.public_id}:${row.revision}:${variant}`;
		return {
			async get<T>(): Promise<T | null> {
				const raw = await cache.get(key);
				if (!raw) return null;
				try {
					const entry = JSON.parse(raw);
					if (entry.key === key && Number.isSafeInteger(entry.at) && entry.at <= now &&
						now < entry.at + ttl && Number.isSafeInteger(entry.until) && now < entry.until) return entry.value;
				} catch {
					// 损坏的缓存不影响本次读表。
				}
				return null;
			},
			async put(value: unknown, until = now + ttl) {
				const lifetime = Math.min(ttl, until - now);
				if (lifetime <= 0) return;
				const write = cache.put(key, JSON.stringify({ key, at: now, until, value }), lifetime);
				if (defer) defer(write);
				else await write;
			}
		};
	};
}

/** HTTP 列表、详情、散点和统计共用的请求级缓存入口。 */
export type HttpCache = ReturnType<typeof httpCache>;
