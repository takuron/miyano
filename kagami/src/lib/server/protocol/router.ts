import type * as CF from '@cloudflare/workers-types';
import { postReport } from './http.ts';
import { upgrade } from './socket.ts';

declare const Response: typeof CF.Response;

/** 精确分派同一 HTTPS 父路径下的 ws 和 report，普通页面请求返回 null。 */
export function probeRequest(request: CF.Request, env: App.Platform['env'], ctx: CF.ExecutionContext) {
	const url = new URL(request.url);
	const path = env.PROBE_PATH;
	const base = path && /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(path)
		? path.replace(/\/?$/, '/') : null;
	if (base && url.protocol === 'https:' && !request.url.includes('?') && !request.url.includes('#')) {
		if (url.pathname === base + 'ws') return upgrade(request, env, ctx);
		if (url.pathname === base + 'report') return postReport(request, env, ctx);
	}
	if (request.headers.has('Upgrade') || (base && url.pathname.startsWith(base))) {
		return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
	}
	return null;
}
