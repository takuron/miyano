import { clearDatabase, prepareClear } from '../storage/maintenance.ts';
import { edgeCache } from '../storage/edge-cache.ts';
import packageInfo from '../../../../package.json' with { type: 'json' };
import type { Request } from '@cloudflare/workers-types';
import { notifyScheduler, schedulerRequest } from '../inspection/client.ts';
import { httpCheckPolicy } from '../inspection/http-probe.ts';
import { notificationKeyStatus } from '../notification/provider.ts';
import { probeBase } from '../protocol/router.ts';
import { masterKey } from '../storage/devices.ts';
import { queryScope } from './auth.ts';
import { ApiError, stored } from './errors.ts';

const tables = ['probe_devices','probe_credentials','probe_latest','probe_history','board_settings',
	'http_checks','http_check_logs','internal_events','notification_channels','notification_bindings','notification_outbox'];

async function systemHealth(env: App.WorkerEnv) {
	const components: Record<string, string> = {
		database: 'unknown', schema: 'unknown', probe_ingestion: 'unknown', scheduler: 'unknown',
		notification: await notificationKeyStatus(env),
		http_checks: httpCheckPolicy(env.HTTP_CHECK_ALLOWED_URLS).mode === 'disabled' ? 'disabled' : 'ok'
	};
	try {
		const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{ name: string }>();
		components.database = 'ok';
		components.schema = tables.every(name => results.some(row => row.name === name)) ? 'ok' : 'error';
	} catch { components.database = 'error'; }
	try {
		masterKey(env, 1).fill(0);
		components.probe_ingestion = probeBase(env.PROBE_PATH) ? 'ok' : 'error';
	} catch { components.probe_ingestion = env.PSK_MASTER_KEY_V1 || env.PROBE_PATH ? 'error' : 'disabled'; }
	try {
		const snapshot = await schedulerRequest(env, 'health') as { status: string };
		if (['idle','ok','unknown','degraded','stalled'].includes(snapshot.status)) components.scheduler = snapshot.status;
	} catch { components.scheduler = 'error'; }
	const warnings = Object.keys(components).filter(k => !['ok','disabled','idle'].includes(components[k]));
	return { observed_at: Math.floor(Date.now() / 1000), version: packageInfo.version, api_version: 'v1', protocol_version: 1,
		components, warnings, status: warnings.length ? 'degraded' : 'ok' };
}

async function notificationHealth(env: App.WorkerEnv) {
	const [states, info, metrics] = await env.DB.batch<Record<string, unknown>>([
		env.DB.prepare('SELECT state,count(*) AS n,min(due_ms) AS due FROM notification_outbox GROUP BY state'),
		env.DB.prepare(`SELECT (SELECT count(*) FROM notification_channels WHERE enabled=1) AS enabled_channels,
			(SELECT min(event_at) FROM notification_outbox j JOIN internal_events e ON e.id=j.event_id
				WHERE j.due_ms IS NOT NULL) AS oldest_pending_event_at,
			(SELECT count(*) FROM internal_events WHERE id>coalesce((SELECT CAST(value AS INTEGER) FROM board_settings
			WHERE category='notification' AND key='cursor'),0)) AS unmatched_events`),
		env.DB.prepare(`SELECT key,updated_at,revision FROM board_settings WHERE category='notification_metrics'`)
	]);
	const counts: Record<string, number> = { pending: 0, sending: 0, retry: 0, failed: 0, cancelled: 0 };
	let next: number | null = null;
	for (const { state, n, due } of states.results as { state: string; n: number; due: number | null }[]) {
		counts[state] = n;
		if (due !== null && (next === null || next > due)) next = due;
	}
	const last = (key: string) => metrics.results.find(row => row.key === key) as { revision: number; updated_at: number } | undefined;
	const key = await notificationKeyStatus(env);
	return { ...info.results[0], key_status: key, dispatch_configured: key === 'ok', counts,
		earliest_due_ms: next, last_accepted_at: last('accepted')?.updated_at ?? null,
		accepted_count: last('accepted')?.revision ?? 0, last_failure_at: last('failure')?.updated_at ?? null };
}

/** 仅向已认证管理员提供脱敏运行状态，GET 不触发收包、排期或试发。 */
export async function operations(request: Request, env: App.WorkerEnv, action: 'prepare' | 'clear' | 'system' | 'notification', body: Record<string, unknown>) {
	if (await queryScope(request, env) !== 'admin') throw new ApiError(401, 'AUTH_REQUIRED');
	if (action === 'prepare' || action === 'clear') {
		const { scope, token, confirm } = body;
		if (scope !== 'history' && scope !== 'all') throw new ApiError(400, 'INVALID_REQUEST');
		if (action === 'prepare' && Object.keys(body).length === 1) return stored(prepareClear(env.DB, scope));
		if (action !== 'clear' || Object.keys(body).length !== 3 || typeof token !== 'string' ||
			confirm !== (scope === 'all' ? 'CLEAR ALL' : 'CLEAR HISTORY')) throw new ApiError(400, 'INVALID_REQUEST');
		if (!await stored(clearDatabase(env.DB, scope, token))) throw new ApiError(409, 'CLEAR_CONFLICT');
		if (scope === 'all') await edgeCache(new URL(request.url).origin).delete('settings:v2:probe');
		await notifyScheduler(env);
		return { scope, cleared: true };
	}
	return action === 'system' ? stored(systemHealth(env)) : stored(notificationHealth(env));
}
