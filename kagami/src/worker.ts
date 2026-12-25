import type { ExportedHandler } from '@cloudflare/workers-types';
import adapter from 'kagami-adapter';
import { probeRequest } from './lib/server/protocol/router.ts';

// 在适配器规范化 URL 或生成页面响应前处理两个探针入口，保留原始请求体和升级响应。
export default {
	fetch(request, env, ctx) {
		return probeRequest(request, env, ctx) ?? adapter.fetch(request, env, ctx);
	}
} satisfies ExportedHandler<App.Platform['env']>;
