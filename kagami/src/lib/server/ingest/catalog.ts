/** 两张快照表固定的 JSON 分类列。SQL 列名只能取自此列表。 */
export const categories = [
	'sys', 'platform', 'agent', 'cpu', 'mem', 'disk', 'net', 'latency', 'gpu',
	'power', 'runtime', 'service', 'virt', 'web', 'data_services', 'ops', 'extra'
] as const;

/** 业务层已校验并转换类型的快照指标，缺项不传键。 */
export type Fields = Record<string, number | string | boolean | [number, number, number]>;

/** 分类 JSON，未提供指标的分类省略。 */
export type Groups = Partial<Record<typeof categories[number], Fields>>;

type Format = 'count' | 'measure' | 'percent' | 'load' | 'bool01' | 'plainText' | 'privateIP' | 'board';

// 接入属性只取当前连接，RTT 另有独立的观测时刻和合并规则。
const peerCatalog = {
	'location.country': ['platform', 'board'],
	'location.region': ['platform', 'board'],
	'location.city': ['platform', 'board'],
	'network.asn': ['platform', 'board'],
	'network.as_name': ['platform', 'board'],
	'network.ipv4': ['net', 'board'],
	'network.ipv6': ['net', 'board'],
} satisfies Record<string, [keyof Groups, 'board']>;

/** 当前连接可补入的对端属性，不包含独立维护的 RTT。 */
export type Peer = Partial<Record<keyof typeof peerCatalog, string | number>>;

/** 首版支持的字段与存储分类，按字段总表修订 10 维护。 */
export const catalog: Record<string, [keyof Groups, Format]> = {
	'response_ms': ['latency', 'measure'],
	'edge.rtt_ms': ['latency', 'board'],
	...peerCatalog,
	'message': ['sys', 'plainText'],
	'os.family': ['sys', 'plainText'],
	'os.name': ['sys', 'plainText'],
	'os.version': ['sys', 'plainText'],
	'os.kernel': ['sys', 'plainText'],
	'uptime_s': ['sys', 'count'],
	'system.hostname': ['sys', 'plainText'],
	'agent.healthy': ['agent', 'bool01'],
	'agent.heartbeat_rtt_ms': ['latency', 'measure'],
	'agent.version': ['agent', 'plainText'],
	'agent.uptime_s': ['agent', 'count'],
	'agent.interval_s': ['agent', 'count'],
	'agent.sampled_at': ['agent', 'count'],
	'agent.collection_ms': ['agent', 'measure'],
	'agent.rss_bytes': ['agent', 'count'],
	'agent.threads': ['agent', 'count'],
	'cpu.used_pct': ['cpu', 'percent'],
	'cpu.arch': ['cpu', 'plainText'],
	'cpu.model': ['cpu', 'plainText'],
	'cpu.cores': ['cpu', 'count'],
	'cpu.online_threads': ['cpu', 'count'],
	'cpu.user_pct': ['cpu', 'percent'],
	'cpu.system_pct': ['cpu', 'percent'],
	'cpu.iowait_pct': ['cpu', 'percent'],
	'cpu.steal_pct': ['cpu', 'percent'],
	'cpu.context_switches_per_s': ['cpu', 'measure'],
	'load.avg': ['cpu', 'load'],
	'load.running_tasks': ['cpu', 'count'],
	'load.blocked_tasks': ['cpu', 'count'],
	'mem.used_pct': ['mem', 'percent'],
	'mem.used_bytes': ['mem', 'count'],
	'mem.available_bytes': ['mem', 'count'],
	'mem.total_bytes': ['mem', 'count'],
	'mem.cached_bytes': ['mem', 'count'],
	'mem.dirty_bytes': ['mem', 'count'],
	'swap.used_pct': ['mem', 'percent'],
	'swap.used_bytes': ['mem', 'count'],
	'swap.available_bytes': ['mem', 'count'],
	'swap.total_bytes': ['mem', 'count'],
	'swap.in_bytes_per_s': ['mem', 'measure'],
	'swap.out_bytes_per_s': ['mem', 'measure'],
	'pressure.cpu_some_pct': ['runtime', 'percent'],
	'pressure.mem_some_pct': ['runtime', 'percent'],
	'pressure.io_some_pct': ['runtime', 'percent'],
	'disk.used_pct': ['disk', 'percent'],
	'disk.inode_used_pct': ['disk', 'percent'],
	'disk.used_bytes': ['disk', 'count'],
	'disk.available_bytes': ['disk', 'count'],
	'disk.total_bytes': ['disk', 'count'],
	'disk.read_bytes_per_s': ['disk', 'measure'],
	'disk.write_bytes_per_s': ['disk', 'measure'],
	'disk.read_iops': ['disk', 'measure'],
	'disk.write_iops': ['disk', 'measure'],
	'disk.await_ms': ['disk', 'measure'],
	'net.tx_bytes_per_s': ['net', 'measure'],
	'net.rx_bytes_per_s': ['net', 'measure'],
	'net.window_start': ['net', 'count'],
	'net.tx_bytes': ['net', 'count'],
	'net.rx_bytes': ['net', 'count'],
	'net.tx_total_bytes': ['net', 'board'],
	'net.rx_total_bytes': ['net', 'board'],
	'net.tx_packets_per_s': ['net', 'measure'],
	'net.rx_packets_per_s': ['net', 'measure'],
	'net.tx_errors': ['net', 'count'],
	'net.rx_errors': ['net', 'count'],
	'net.tx_dropped': ['net', 'count'],
	'net.rx_dropped': ['net', 'count'],
	'network.private_ip': ['net', 'privateIP'],
	'cgroup.cpu_limit_cores': ['virt', 'measure'],
	'cgroup.mem_limit_bytes': ['virt', 'count'],
	'cgroup.mem_used_bytes': ['virt', 'count'],
	'cgroup.mem_used_pct': ['virt', 'percent'],
};

/** 可选的对端属性大类。延迟独立控制，不参与大类选择。 */
export const collectionCategories = new Set<string>(Object.values(peerCatalog).map(([group]) => group));

/** 可逐项禁用的对端属性与三种连接延迟。 */
export const collectionIds = new Set([
	...Object.keys(peerCatalog), 'edge.rtt_ms', 'agent.heartbeat_rtt_ms', 'response_ms'
]);

/** 面板按大类启用对端属性，再按完整字段 ID 排除采集项。 */
export type CollectionPolicy = {
	/** 显式启用的对端属性大类，默认空列表。 */
	collection_categories: string[];
	/** 额外排除的对端属性或连接延迟完整 ID。 */
	collection_blacklist: string[];
};

/** 判断当前配置是否允许读取或写入指定的对端属性，拒绝非对端字段。 */
export function allowsPeerField(id: string, settings: CollectionPolicy) {
	return Object.hasOwn(peerCatalog, id) && settings.collection_categories.includes(catalog[id][0])
		&& !settings.collection_blacklist.includes(id);
}

/** 可选历史曲线的列内短键，累计流量独立生成。 */
export const curves: Record<string, string> = {
	'cpu.used_pct': 'c', 'cpu.steal_pct': 'w', 'load.avg': 'l',
	'mem.used_pct': 'm', 'swap.used_pct': 's', 'disk.used_pct': 'd',
	'disk.read_bytes_per_s': 'i', 'disk.write_bytes_per_s': 'o',
	'net.rx_bytes_per_s': 'r', 'net.tx_bytes_per_s': 't',
	'response_ms': 'a', 'agent.heartbeat_rtt_ms': 'h', 'edge.rtt_ms': 'e'
};
