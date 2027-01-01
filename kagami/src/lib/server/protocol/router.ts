import type * as CF from '@cloudflare/workers-types';
import { postReport } from './http.ts';
import { upgrade } from './socket.ts';

declare const Response: typeof CF.Response;

let warnedInvalidPath = false;

/** 验证探针父路径并统一末尾斜杠，缺失或占用 API 命名空间时返回 null。 */
export function probeBase(path?: string) {
	return path && !/^\/api(?:\/|$)/.test(path) && /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(path)
		? path.replace(/\/?$/, '/') : null;
}

/** 精确分派同一 HTTPS 父路径下的 ws 和 report，普通页面请求返回 null。 */
export function probeRequest(request: CF.Request, env: App.WorkerEnv, ctx: CF.ExecutionContext) {
	const url = new URL(request.url);
	const path = env.PROBE_PATH;
	const base = probeBase(path);
	if (path !== undefined && !base && !warnedInvalidPath) {
		warnedInvalidPath = true;
		console.warn('PROBE_PATH 格式无效，探针入口已关闭。不得占用 /api，每段仅允许英文字母、数字、下划线和短横线。');
	}
	// 核对 Worker 收到的路径原文，拒绝 URL 解析时被折叠的点段、反斜杠及空查询串等别名。
	const rawPath = request.url.slice(request.url.indexOf('/', url.protocol.length + 2));
	if (base && url.protocol === 'https:' && rawPath === url.pathname && !request.url.includes('\\')) {
		if (url.pathname === base + 'ws') return upgrade(request, env, ctx);
		if (url.pathname === base + 'report') return postReport(request, env, ctx);
	}
	if (request.headers.has('Upgrade') || (base && (url.pathname.startsWith(base) || rawPath.startsWith(base)))) {
		return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
	}
	return null;
}
