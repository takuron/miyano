import type * as Workers from '@cloudflare/workers-types';

// DO 绑定使用 Workers 的信号类型，与浏览器声明分开。
declare const AbortController: typeof Workers.AbortController;

/** 仅后端使用的固定调度器入口，离线工具不需要绑定。 */
export type SchedulerBinding = { SCHEDULER?: Workers.DurableObjectNamespace };

/** 通知当前环境的唯一调度器复核声明或读取只读健康快照。 */
export async function schedulerRequest(env: SchedulerBinding, action: 'check' | 'refresh' | 'health', time = Date.now()) {
	if (!env.SCHEDULER) throw new Error('缺少调度器绑定');
	const stub = env.SCHEDULER.getByName('global');
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 5000);
	try {
		const response = await stub.fetch('https://scheduler/' + action, action === 'health' ? { signal: controller.signal } : {
			method: 'POST', signal: controller.signal, body: String(time)
		});
		if (!response.ok) throw new Error('调度器暂不可用');
		return await response.json();
	} finally {
		clearTimeout(timeout);
	}
}

/** 业务配置已提交，调度提醒失败时交由下一次保底检查恢复。 */
export async function notifyScheduler(env: SchedulerBinding) {
	if (env.SCHEDULER) {
		try { await schedulerRequest(env, 'refresh'); }
		catch { console.warn('调度器配置提醒失败，等待定时校验'); }
	}
}
