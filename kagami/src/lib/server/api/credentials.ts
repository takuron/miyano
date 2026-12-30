import { createHash, timingSafeEqual } from 'node:crypto';
import { base64url, decodeProtectedHeader, jwtVerify, SignJWT, errors } from 'jose';
import { ApiError } from './errors.ts';

const utf8 = new TextEncoder();
const issuer = 'miyanokagami';
const day = 86400;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const invalidConfig = () => new ApiError(503, 'AUTH_NOT_CONFIGURED');

/** 校验用户输入的 UTF-8 字节长度，拒绝未配对的代理项。 */
export function validText(value: unknown, max: number): value is string {
	return typeof value === 'string' && value.length > 0 &&
		!/[\ud800-\udfff]/u.test(value) && utf8.encode(value).length <= max;
}

function decode(text: string, padded = false) {
	const raw = atob(text);
	const canonical = btoa(raw);
	if (!raw || text !== (padded ? canonical : canonical.replace(/=+$/, ''))) throw invalidConfig();
	return Uint8Array.from(raw, c => c.charCodeAt(0));
}

function passwordParams(phc: string) {
	const parts = phc.split('$');
	if (parts.length !== 5 || parts[0] || parts[1] !== 'pbkdf2-sha256') throw invalidConfig();
	const params = new Map<string, number>();
	for (const pair of parts[2].split(',')) {
		const match = /^(i|l)=([1-9][0-9]*)$/.exec(pair);
		if (!match || params.has(match[1]) || Number(match[2]) > 0xffffffff) throw invalidConfig();
		params.set(match[1], Number(match[2]));
	}
	const iterations = params.get('i');
	const salt = decode(parts[3]);
	const digest = decode(parts[4]);
	if (!iterations || (params.has('l') && params.get('l') !== digest.length)) throw invalidConfig();
	return { iterations, salt, digest };
}

async function deriveCredentials(username: string, phc: string, secret: string) {
	const password = passwordParams(phc);
	const bytes = decode(secret, true);
	if (bytes.length !== 32) throw invalidConfig();
	const root = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
	const keys = new Map<string, Promise<CryptoKey>>();
	function key(...context: string[]) {
		const id = JSON.stringify([issuer, 'v1', ...context]);
		const hit = keys.get(id);
		if (hit) return hit;
		const info = utf8.encode(id);
		const pending = crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info },
			root, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']);
		// 并发请求共用同一次派生。旧任务失败时不能删掉已经替换的新条目。
		if (keys.size >= 16) keys.delete(keys.keys().next().value!);
		keys.set(id, pending);
		pending.catch(() => {
			if (keys.get(id) === pending) keys.delete(id);
		});
		return pending;
	}
	async function mac(label: string, value: string) {
		return base64url.encode(new Uint8Array(await crypto.subtle.sign('HMAC', await key(label), utf8.encode(value))));
	}
	const version = await mac('credential', JSON.stringify([username, phc]));
	return {
		username, version,
		source: (ip: string) => mac('source', ip),
		signingKey: (purpose: Purpose, kid: string) => key(purpose, version, kid),
		async matches(name: string, input: string) {
			try {
				// 即使用户名不匹配也执行派生和摘要比较。
				const { salt, iterations, digest } = password;
				const material = await crypto.subtle.importKey('raw', utf8.encode(input), 'PBKDF2', false, ['deriveBits']);
				const result = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
					material, digest.length * 8);
				return timingSafeEqual(new Uint8Array(result), digest) && name === username;
			} catch {
				throw invalidConfig();
			}
		}
	};
}

// 每个实例只保留一组配置的上下文，不用原始 Secret 作缓存键。
let cached: { fingerprint: string; value: ReturnType<typeof deriveCredentials> } | undefined;

/** 按完整部署配置复用不可导出的工作密钥，凭证变化或初始化失败时重新派生。 */
export async function credentials(env: App.WorkerEnv) {
	const { ADMIN_USERNAME: username, ADMIN_PASSWORD_PHC: phc, ADMIN_JWT_SECRET: secret } = env;
	if (!validText(username, 128) || !phc || !secret) throw invalidConfig();
	const fingerprint = createHash('sha256').update(JSON.stringify([username, phc, secret])).digest('hex');
	if (cached?.fingerprint !== fingerprint) {
		cached = { fingerprint, value: deriveCredentials(username, phc, secret) };
	}
	const entry = cached;
	try {
		return await entry.value;
	} catch {
		if (cached === entry) cached = undefined;
		throw invalidConfig();
	}
}

/** 当前请求使用的凭证版本和校验操作。 */
export type Credentials = Awaited<ReturnType<typeof credentials>>;
type Purpose = 'access' | 'refresh';
const types = {
	access: { typ: 'at+jwt', aud: 'miyanokagami-api', lifetime: 3600 },
	refresh: { typ: 'rt+jwt', aud: 'miyanokagami-refresh', lifetime: 7 * day }
};

/** 以原始紧凑 JWT 字节计算 D1 刷新凭证摘要。 */
export async function tokenHash(token: string) {
	return base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(token))));
}

/** 签发同一会话的凭证，省略代数时仅签发 Access。时间单位为 Unix 秒。 */
export async function issue(auth: Credentials, sid: string, now: number, end: number, generation?: number) {
	const kid = String(Math.floor(now / day));
	const accessEnd = Math.min(now + types.access.lifetime, end);
	async function sign(purpose: Purpose, exp: number) {
		const { typ, aud } = types[purpose];
		return new SignJWT(purpose === 'refresh' ? { sid, generation } : { sid })
			.setProtectedHeader({ alg: 'HS256', typ, kid }).setIssuer(issuer).setAudience(aud)
			.setSubject('admin').setJti(crypto.randomUUID()).setIssuedAt(now).setExpirationTime(exp)
			.sign(await auth.signingKey(purpose, kid));
	}
	const access = await sign('access', accessEnd);
	const refresh = generation === undefined ? undefined : await sign('refresh', end);
	return { access, accessEnd, refresh };
}

/** 按调用方指定的用途限制候选周期，再验签并检查声明。 */
export async function verify(auth: Credentials, token: string, purpose: Purpose) {
	const { typ, aud, lifetime } = types[purpose];
	const now = Math.floor(Date.now() / 1000);
	const invalid = new ApiError(401, 'INVALID_TOKEN');
	if (token.length > 2048 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw invalid;
	try {
		// 拒绝签名末位填充比特不同的非规范别名。
		const signature = token.slice(token.lastIndexOf('.') + 1);
		if (signature.length !== 43 || base64url.encode(base64url.decode(signature)) !== signature) throw invalid;
		const header = decodeProtectedHeader(token);
		const { kid } = header;
		const age = Math.floor(now / day) - Number(kid);
		if (header.typ !== typ || header.alg !== 'HS256' || Object.keys(header).length !== 3 ||
			typeof kid !== 'string' || !/^(0|[1-9]\d*)$/.test(kid) ||
			age < 0 || age > Math.ceil(lifetime / day)) throw invalid;
		const { payload } = await jwtVerify(token, await auth.signingKey(purpose, kid), {
			algorithms: ['HS256'], issuer, subject: 'admin', audience: aud, typ,
			requiredClaims: ['iat', 'exp', 'jti', 'sid'], currentDate: new Date(now * 1000)
		});
		const { sid, jti, iat, exp, generation } = payload;
		if (payload.aud !== aud || typeof sid !== 'string' || !uuid.test(sid) || typeof jti !== 'string' || !uuid.test(jti) ||
			typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat > now ||
			Math.floor(iat / day) !== Number(kid) || typeof exp !== 'number' || !Number.isSafeInteger(exp) ||
			exp <= iat || exp - iat > lifetime || (purpose === 'refresh'
				? typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0
				: generation !== undefined)) throw invalid;
		return { sid, exp, generation };
	} catch (error) {
		if (error instanceof errors.JWTExpired) {
			throw new ApiError(401, purpose === 'access' ? 'ACCESS_EXPIRED' : 'SESSION_EXPIRED');
		}
		throw invalid;
	}
}
