import type { ExportedHandler } from '@cloudflare/workers-types';
import { apiClient, apiRequest } from './lib/server/api/router.ts';
import { schedulerRequest } from './lib/server/inspection/client.ts';
import adapter from 'kagami-adapter';
import { probeRequest } from './lib/server/protocol/router.ts';

export { InspectionScheduler } from './lib/server/inspection/scheduler.ts';

// 在适配器规范化 URL 或生成页面响应前处理两个探针入口，保留原始请求体和升级响应。
export default {
	async scheduled(controller, env) {
		await schedulerRequest(env, 'check', controller.scheduledTime);
	},
	fetch(request, env, ctx) {
		return apiRequest(request, env) ?? probeRequest(request, env, ctx) ??
			adapter.fetch(request, { ASSETS: env.ASSETS, api: apiClient(request, env) }, ctx);
	}
} satisfies ExportedHandler<App.WorkerEnv>;
