import type { Request } from '@cloudflare/workers-types';
import { isIP } from 'node:net';
import { allowsPeerField, type CollectionPolicy, type Peer } from './catalog.ts';
import { isPlainText } from './fields.ts';

// 在格式校验后排除私网、回环、链路本地、运营商共享及组播保留地址。
function isPublicV4(ip: string) {
	const [a, b] = ip.split('.').map(Number);
	return a > 0 && a < 224 && a !== 10 && a !== 127 &&
		!(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
		!(a === 192 && b === 168) && !(a === 100 && b >= 64 && b <= 127);
}

/** 从 POST 或 Upgrade 请求提取接入信息。无效字段单独省略，RTT 单位为毫秒。 */
export function observePeer(request: Request, settings: CollectionPolicy) {
	const cf = request.cf;
	const peer: Peer = {};
	const allowed = (id: keyof Peer) => allowsPeerField(id, settings);
	const rtt = settings.collection_blacklist.includes('edge.rtt_ms') ? undefined : cf?.clientTcpRtt ?? cf?.clientQuicRtt;
	if (cf && settings.collection_categories.length) {
		const country = allowed('location.country') ? cf.country : undefined;
		const region = allowed('location.region') ? cf.region : undefined;
		const city = allowed('location.city') ? cf.city : undefined;
		const asn = allowed('network.asn') ? cf.asn : undefined;
		const asOrganization = allowed('network.as_name') ? cf.asOrganization : undefined;
		if (typeof country === 'string' && /^[A-Z]{2}$/.test(country) && country !== 'XX') {
			peer['location.country'] = country;
		}
		if (isPlainText(region)) peer['location.region'] = region;
		if (isPlainText(city)) peer['location.city'] = city;
		if (isPlainText(asOrganization)) peer['network.as_name'] = asOrganization;
		if (typeof asn === 'number' && Number.isInteger(asn) && asn > 0 && asn <= 0xffffffff) {
			peer['network.asn'] = asn;
		}

		// 仅使用平台提供的连接地址，排除本地调试地址、私网和带作用域的 IPv6。
		const v4 = allowed('network.ipv4');
		const v6 = allowed('network.ipv6');
		const ip = (v4 || v6) && request.headers.get('CF-Connecting-IP');
		if (v4 && ip && isIP(ip) === 4 && isPublicV4(ip)) peer['network.ipv4'] = ip;
		if (v6 && ip && /^[23][0-9a-f]{3}:/i.test(ip) && !ip.includes('%') && isIP(ip) === 6) peer['network.ipv6'] = ip;
	}
	return { peer, rtt: typeof rtt === 'number' && Number.isFinite(rtt) && rtt >= 0 ? rtt : undefined };
}
