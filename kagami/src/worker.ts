import type { ExportedHandler } from '@cloudflare/workers-types';
import adapter from 'kagami-adapter';
import { probeRequest } from './lib/server/protocol/socket.ts';

// 在适配器规范化 URL 或生成页面响应前处理探针连接，避免丢失 101 的 WebSocket。
export default {
	fetch(request, env, ctx) {
		return probeRequest(request, env, ctx) ?? adapter.fetch(request, env, ctx);
	}
} satisfies ExportedHandler<App.Platform['env']>;
