import { InvalidReport } from '../ingest/fields.ts';
import type { Snapshot } from '../ingest/snapshot.ts';

// 长度包含固定包头和 32 字节认证标签。
/** v1 完整业务包的最小字节数。 */
export const minPacketBytes = 60;
/** v1 完整业务包的最大字节数。 */
export const maxPacketBytes = 65536;

const utf8 = new TextEncoder();
const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

/** 传输层可公开的拒绝码。内部错误统一映射为 busy。 */
export class Rejected extends Error {
	code: number;
	constructor(code: number) {
		super('拒绝探针消息');
		this.code = code;
	}
}

function concat(a: Uint8Array, b: Uint8Array) {
	const bytes = new Uint8Array(a.length + b.length);
	bytes.set(a);
	bytes.set(b, a.length);
	return bytes;
}

function uuidBytes(uuid: string) {
	return Uint8Array.from(uuid.replaceAll('-', '').match(/../g)!, (pair) => parseInt(pair, 16));
}

function identity(uuid: string, seconds: number) {
	const buf = new Uint8Array(24);
	buf.set(uuidBytes(uuid));
	new DataView(buf.buffer).setBigUint64(16, BigInt(seconds));
	return buf;
}

function checkTime(seconds: number, receivedMs: number) {
	const now = Math.floor(receivedMs / 1000);
	if (!Number.isSafeInteger(seconds) || seconds < now - 30 || seconds > now + 5) throw new Rejected(1008);
}

/** 读取唯一的三个认证头，构造握手验签材料。重复头合并后的逗号不符合格式。 */
export function handshake(headers: Pick<Headers, 'get'>, receivedMs: number) {
	const uuid = headers.get('X-Agent-UUID') ?? '';
	const time = headers.get('X-Timestamp') ?? '';
	const signature = headers.get('X-Signature') ?? '';
	if (!uuidPattern.test(uuid) || !/^(0|[1-9]\d{0,19})$/.test(time) ||
		!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(signature)) throw new Rejected(1008);
	checkTime(Number(time), receivedMs);
	const tag = Uint8Array.from(atob(signature.replaceAll('-', '+').replaceAll('_', '/') + '='), c => c.charCodeAt(0));
	return { uuid, tag, signed: concat(utf8.encode('probe/v1/ws-upgrade'), identity(uuid, Number(time))) };
}

/** 从包头读取设备身份。WSS 额外核对握手 UUID，POST 传入 undefined。 */
export function envelope(packet: ArrayBuffer, boundUuid: string | undefined, receivedMs: number) {
	const bytes = new Uint8Array(packet);
	if (bytes.length > maxPacketBytes) throw new Rejected(1009);
	if (bytes.length < minPacketBytes || bytes[0] !== 1 || bytes[1] !== 1) throw new Rejected(1002);
	const hex = Array.from(bytes.subarray(2, 18), byte => byte.toString(16).padStart(2, '0')).join('');
	const uuid = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
	if (boundUuid !== undefined && boundUuid !== uuid) throw new Rejected(1008);
	const seconds = Number(new DataView(packet).getBigUint64(18));
	checkTime(seconds, receivedMs);
	return {
		uuid, seconds, receivedMs, tag: bytes.subarray(-32), payload: bytes.subarray(26, -32),
		signed: concat(utf8.encode('probe/v1/agent-report'), bytes.subarray(0, -32))
	};
}

// JSON.parse 已验证语法。跳过字符串内的转义对，避免把内容当成成员或数字语法。
function validSyntax(text: string, entries: number) {
	let quoted = false;
	let members = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') quoted = !quoted;
		else if (quoted) {
			if (c === '\\') i++;
		} else if (c === ':') members++;
		else if (c === '.' || c === 'e' || c === 'E') return false;
	}
	// 包括被覆盖的同名成员、转义别名和子树。
	return members === 4 + 2 * entries;
}

/** 只在 HMAC 验证成功后解码严格 UTF-8 和 v1 封装，拒绝重复对象成员。 */
export function decodeReport(input: ReturnType<typeof envelope>): Snapshot {
	const invalid = new InvalidReport('无效的 Report 封装');
	let text: string;
	let value;
	try {
		// 保留 BOM 交给 JSON.parse 拒绝。
		text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input.payload);
		value = JSON.parse(text);
	} catch {
		throw invalid;
	}
	if (!value || Object.keys(value).length !== 4 || value.version !== 1 ||
		![0, 4, 8].includes(value.status) || !Number.isSafeInteger(value.reported_at) ||
		value.reported_at < 1 || value.reported_at > input.seconds || !Array.isArray(value.data)) throw invalid;
	for (const entry of value.data) {
		if (!entry || Object.keys(entry).length !== 2 || typeof entry.k !== 'string' ||
			typeof entry.v !== 'string' || /[\ud800-\udfff]/u.test(entry.k) || /[\ud800-\udfff]/u.test(entry.v)) throw invalid;
	}
	if (!validSyntax(text, value.data.length)) throw invalid;
	return { status: value.status, reported_at: value.reported_at, received_ms: input.receivedMs, data: value.data };
}

/** 对 D1 已确认的结果签发二进制 ACK，回显本次请求的汇报秒。 */
export async function signAck(
	key: CryptoKey, uuid: string, reportedAt: number, status: 'stored' | 'ignored',
	signedAt = Math.floor(Date.now() / 1000)
) {
	const header = concat(new Uint8Array([1, 0x81]), identity(uuid, signedAt));
	const body = concat(header, utf8.encode(JSON.stringify({ reported_at: reportedAt, status })));
	const tag = await crypto.subtle.sign('HMAC', key, concat(utf8.encode('probe/v1/board-ack'), body));
	return concat(body, new Uint8Array(tag));
}
