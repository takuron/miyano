// 适配器在构建后生成 Worker，类型检查也应能在首次构建前运行。
declare module 'kagami-adapter' {
	import type { ExportedHandlerFetchHandler } from '@cloudflare/workers-types';
	const adapter: { fetch: ExportedHandlerFetchHandler<App.Platform['env']> };
	export default adapter;
}
