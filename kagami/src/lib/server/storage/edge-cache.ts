/**
 * 为当前请求创建后端专用的本地缓存。不可用时按未命中处理，写入和失效均为尽力操作。
 * @param origin 当前 Worker 请求的 URL.origin，不含探针路径、查询参数或请求头
 */
export function edgeCache(origin: string) {
	let opened: Promise<Cache> | undefined;
	const open = () => opened ??= caches.open('kagami-backend-v1');
	const url = (key: string) => origin + '/__kagami/backend/' + encodeURIComponent(key);
	return {
		async get(key: string) {
			try {
				const hit = await (await open()).match(url(key));
				if (hit?.status === 200) return await hit.text();
			} catch {
				// 打开、查找和读取响应体失败都必须允许回源。
			}
			return null;
		},
		async put(key: string, value: string, ttl: number) {
			try {
				await (await open()).put(url(key), new Response(value, {
					headers: { 'Cache-Control': 'max-age=' + ttl }
				}));
			} catch {
				// 缓存故障不影响已确认的 D1 结果。
			}
		},
		async delete(key: string) {
			try {
				await (await open()).delete(url(key));
			} catch {
				// 删除仅作用于当前数据中心，提交仍须检查 D1 版本。
			}
		}
	};
}

/** 后端配置与限流操作的请求上下文。离线工具可省略缓存并直接使用 D1。 */
export type StorageContext = Pick<App.WorkerEnv, 'DB'> & Partial<Pick<App.WorkerEnv, 'SCHEDULER'>> & { cache?: ReturnType<typeof edgeCache> };
