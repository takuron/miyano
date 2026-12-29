import { catalog, type Fields } from './catalog.ts';

/** 业务字段无效，拒绝整份报告且不占配额。不得在错误信息中包含原始字段值。 */
export class InvalidReport extends Error {}

function numeric(raw: string, format: 'count' | 'percent' | 'measure') {
	const pattern = format === 'count' ? /^(0|[1-9]\d*)$/ : /^(0|[1-9]\d*)(?:\.\d{1,8})?$/;
	if (!pattern.test(raw)) throw new InvalidReport('数值格式错误');
	// 在转浮点数之前判界，防止上界外的小数被舍入到上界。
	const [integer, fraction = ''] = raw.split('.');
	const max = format === 'percent' ? '100' : '9007199254740991';
	if (integer.length > max.length || (integer.length === max.length && integer > max) ||
		(integer === max && /[1-9]/.test(fraction))) throw new InvalidReport('数值超出范围');
	return Number(raw);
}

function isPrivateIP(raw: string) {
	if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(raw)) {
		const parts = raw.split('.');
		return parts.length === 4 && parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
	}
	// 限定 ULA 前缀和地址字符，再由 URL 解析器校验完整 IPv6 语法。
	return /^f[cd][0-9a-f]{2}:[0-9a-f:.]+$/i.test(raw) && URL.canParse('http://[' + raw + ']/');
}

/** 检查单行纯文本，供探针值和接入观测共用。 */
export function isPlainText(raw: unknown): raw is string {
	return typeof raw === 'string' && raw.length > 0 && [...raw].length <= 512 &&
		!/[<>\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff\ufeff]/u.test(raw);
}

function parseValue(format: typeof catalog[string][1], raw: string): Fields[string] {
	switch (format) {
		case 'count':
		case 'percent':
		case 'measure':
			return numeric(raw, format);
		case 'load': {
			const parts = raw.split(',');
			if (parts.length !== 3) throw new InvalidReport('负载必须包含三个分量');
			return [numeric(parts[0], 'measure'), numeric(parts[1], 'measure'), numeric(parts[2], 'measure')];
		}
		case 'bool01':
			if (raw === '0' || raw === '1') return raw === '1';
			break;
		case 'plainText':
			// 512 个合法 Unicode 标量的 UTF-8 编码至多 2048 字节。
			if (isPlainText(raw)) {
				return raw;
			}
			break;
		case 'privateIP':
			if (isPrivateIP(raw)) return raw;
	}
	throw new InvalidReport('字段格式错误');
}

/** 校验所有条目及重复键，跳过未知和 Board 专属值，转换受支持的 Agent 字段。 */
export function parseFields(data: readonly { k: string; v: string }[]): Fields {
	if (!Array.isArray(data)) throw new InvalidReport('缺少字段数组');
	const seen = new Set<string>();
	const fields: Fields = {};
	for (const item of data) {
		if (!item || typeof item.k !== 'string' || !item.k || typeof item.v !== 'string' ||
			Object.keys(item).length !== 2 || seen.has(item.k)) throw new InvalidReport('条目无效或重复');
		const { k, v } = item;
		seen.add(k);
		if (!Object.hasOwn(catalog, k) || catalog[k][1] === 'board') continue;
		fields[k] = parseValue(catalog[k][1], v);
	}
	return fields;
}
