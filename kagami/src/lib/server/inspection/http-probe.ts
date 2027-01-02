import { httpCheckDefaults } from '../storage/settings.ts';

const agent = 'MiyaNoKagami-HTTP-Probe/1.0';
const limit = 16 * 1024;

/** 仅允许固定 HTTPS 地址。部署者还须保证域名可信且出站网络仅能访问公网。 */
export function publicUrl(value: unknown): string | null {
	if (typeof value !== 'string' || !/^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[^\s\\?#]*)?$/i.test(value) ||
		/[\u0000-\u001f\u007f]|(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(value)) return null;
	try {
		const url = new URL(value);
		const host = url.hostname.replace(/\.$/, '');
		// URL 已将整数、八进制和十六进制 IPv4 规范化为点分十进制，末段全数字的检查也会拒绝这些写法。
		if (host.length > 253 || !host.includes('.') || !host.split('.').every(label =>
			/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
			/\.(?:\d+|localhost|internal|local|lan|home|arpa|onion)$/.test(host)) return null;
		url.hostname = host;
		return url.href;
	} catch {
		return null;
	}
}

/** 任一地址无效时关闭整份许可，避免部分应用错误配置。 */
export function allowedUrls(raw?: string) {
	const urls = new Set<string>();
	try {
		const list: unknown = JSON.parse(raw ?? '[]');
		if (Array.isArray(list)) for (const entry of list) {
			const url = publicUrl(entry);
			if (!url) return new Set<string>();
			urls.add(url);
		}
	} catch {
		return new Set<string>();
	}
	return urls;
}

/** 统一登记、排期与实际出站的地址策略。只有显式 public 放开逐项许可，配置错误时关闭。 */
export function httpCheckPolicy(raw?: string) {
	const urls = raw === 'public' ? new Set<string>() : allowedUrls(raw);
	const mode = raw === 'public' ? 'public' : urls.size ? 'allowlist' : 'disabled';
	return {
		mode, urls,
		allows(address: string) {
			// 调度器从 D1 取出的地址也须是已规范化的合规地址。
			return mode === 'public' ? publicUrl(address) === address : urls.has(address);
		}
	};
}

function matches(text: string, style: number) {
	const value = JSON.parse(text);
	if (!value || Array.isArray(value) || !Object.hasOwn(value, 'status') ||
		value.status !== (style === 101 ? 0 : 'ok')) return false;
	// 语法已校验。逐个跳过字符串，只统计顶层键，包含 Unicode 转义别名。
	let depth = 0, keys = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '{' || c === '[') depth++;
		else if (c === '}' || c === ']') depth--;
		else if (c === '"') {
			const start = i++;
			while (text[i] !== '"') {
				if (text[i] === '\\') i++;
				i++;
			}
			if (depth === 1) {
				let after = i + 1;
				while (/\s/.test(text.charAt(after))) after++;
				if (text[after] === ':' && JSON.parse(text.slice(start, i + 1)) === 'status') {
					if (++keys > 1) return false;
					// 非零极小数经浮点解析可能下溢成 0，再核对原始尾数。
					if (style === 101 && !/^\s*-?0(?:\.0+)?(?:[eE][+-]?\d+)?\s*[,}]/.test(text.slice(after + 1))) return false;
				}
			}
		}
	}
	return keys === 1;
}

async function checkBody(body: ReadableStream<Uint8Array>, style: number) {
	const reader = body.getReader();
	const bytes = new Uint8Array(limit);
	let length = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (length + value.length > limit) return false;
			bytes.set(value, length);
			length += value.length;
		}
		return matches(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)), style);
	} finally {
		reader.releaseLock();
	}
}

function retryAfter(header: string | null, now: number) {
	if (header && /^\d+$/.test(header)) {
		const until = now + Number(header) * 1000;
		if (!Number.isSafeInteger(until)) {
			console.warn('HTTP 探测主机冷却时间溢出，已暂停');
			return Number.MAX_SAFE_INTEGER;
		}
		if (until > now) return until;
	}
	const date = header && /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)
		? Date.parse(header) : NaN;
	return date > now ? date : now + 60000;
}

/** 实际发起时间为毫秒。冷却截止时间和响应码只在后端使用。 */
export type Observation = { started: number; status: 0 | 4 | 8; code: number | null; until: number };

/** 响应头和必要正文共用毫秒阈值。达到超时记 0，否则达到降级阈值的成功响应记 4。 */
export async function probeHttp(url: string, style: number, thresholds = httpCheckDefaults): Promise<Observation> {
	const controller = new AbortController();
	let response: Response | undefined;
	const timer = setTimeout(() => controller.abort(), thresholds.timeout_ms);
	const result: Observation = { started: Date.now(), status: 4, code: null, until: 0 };
	try {
		response = await fetch(url, {
			method: 'GET', redirect: 'manual', cache: 'no-store', signal: controller.signal,
			headers: { 'User-Agent': agent }
		});
		result.code = response.status;
		if (response.status === 429) result.until = retryAfter(response.headers.get('Retry-After'), Date.now());
		if (response.ok && (style === 0 || (response.body && await checkBody(response.body, style)))) {
			result.status = 8;
		}
	} catch {
		// 网络、解码和 JSON 错误只记降级，不保存地址、异常或响应内容。
	} finally {
		const elapsed = Date.now() - result.started;
		if (controller.signal.aborted || elapsed >= thresholds.timeout_ms) result.status = 0;
		else if (elapsed >= thresholds.degrade_ms) result.status = 4;
		clearTimeout(timer);
		void response?.body?.cancel().catch(() => {});
	}
	return result;
}
