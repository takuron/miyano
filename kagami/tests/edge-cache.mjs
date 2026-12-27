import { edgeCache } from '../src/lib/server/storage/edge-cache.ts';

// 每个测试文件独立运行。保留原始 URL 和命名空间，避免不同主机的条目误命中。
export function memoryCache(origin = 'https://board.test') {
	const entries = new Map();
	const calls = [];
	const pending = [];
	const ctx = { waitUntil(promise) { pending.push(promise); } };
	const keyOf = url => {
		const prefix = origin + '/__kagami/backend/';
		return url.startsWith(prefix) ? decodeURIComponent(url.slice(prefix.length)) : url;
	};
	const api = {
		async match(url) {
			const key = keyOf(url);
			calls.push(['get', key]);
			if (entries.has(key)) return new Response(entries.get(key));
		},
		async put(url, response) {
			const key = keyOf(url);
			const ttl = /^max-age=(\d+)$/.exec(response.headers.get('Cache-Control'));
			calls.push(['put', key, Number(ttl[1])]);
			entries.set(key, await response.text());
		},
		async delete(url) {
			const key = keyOf(url);
			calls.push(['delete', key]);
			return entries.delete(key);
		}
	};
	globalThis.caches = { async open(name) {
		if (name !== 'kagami-backend-v1') throw Error('意外的缓存空间');
		return api;
	} };
	return { entries, calls, api, ctx, cache: edgeCache(origin), flush: () => Promise.all(pending.splice(0)) };
}
