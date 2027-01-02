import type * as Workers from '@cloudflare/workers-types';

// DO 绑定使用 Workers 的信号类型，与浏览器声明分开。
declare const AbortController: typeof Workers.AbortController;

/** 仅后端使用的固定调度器入口，离线工具不需要绑定。 */
export type SchedulerBinding = { SCHEDULER?: Workers.DurableObjectNamespace };

/** 通知唯一调度器复核声明或读取健康快照。time 为 UTC 毫秒，刷新可指定发生变更的设备或 HTTP 目标 UUID。 */
export async function schedulerRequest(env: SchedulerBinding, action: 'check' | 'refresh' | 'health' | 'events', time = Date.now(), target?: string, kind: 'device' | 'http' = 'device') {
	if (!env.SCHEDULER) throw new Error('缺少调度器绑定');
	const stub = env.SCHEDULER.getByName('global');
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 5000);
	try {
		const response = await stub.fetch('https://scheduler/' + action, action === 'health' ? { signal: controller.signal } : {
			method: 'POST', headers: target ? { [kind === 'device' ? 'X-Inspection-Device' : 'X-Inspection-Http-Check']: target } : undefined,
			signal: controller.signal, body: String(time)
		});
		if (!response.ok) throw new Error('调度器暂不可用');
		return await response.json();
	} finally {
		clearTimeout(timeout);
	}
}

/** 配置提交后可指定需复查的设备或 HTTP 目标 UUID。提醒失败时交由下一次保底检查恢复。 */
export async function notifyScheduler(env: SchedulerBinding, target?: string, kind: 'device' | 'http' = 'device') {
	if (env.SCHEDULER) {
		try { await schedulerRequest(env, 'refresh', Date.now(), target, kind); }
		catch { console.warn('调度器配置提醒失败，等待定时校验'); }
	}
}
