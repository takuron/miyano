import type { D1Database } from '@cloudflare/workers-types';
import { categories, type CollectionPolicy, type Peer, type Groups } from '../ingest/catalog.ts';
import { buildSnapshot, prepareSnapshot, validateEdge, type EdgeObservation, type Snapshot } from '../ingest/snapshot.ts';
import type { TrafficRow } from '../ingest/traffic.ts';
import { readProbeSettings, type SettingsCache } from './settings.ts';

const slots = 30 * 24 * 60;
const windowMs = 60000;
const guardMs = 1000;
const stateColumns = `revision, reported_at, received_ms, traffic_state, tx_total_bytes, rx_total_bytes,
	edge_at_ms, edge_source, json_extract(sys, '$.message') AS announcement, json_extract(latency, '$."edge.rtt_ms"') AS rtt`;

/** 只有 stored 和 ignored 可供传输层签发成功 ACK。 */
export type Decision = 'stored' | 'ignored' | 'interval' | 'rate' | 'unauthorized' | 'busy';

interface State extends TrafficRow {
	announcement: string | null;
	revision: number;
	reported_at: number | null;
	received_ms: number | null;
	edge_at_ms: number | null;
	edge_source: 'upgrade' | 'post' | null;
	rtt: number | null;
}

function credentialGuard(matchNonce = false) {
	// 即使连接复用快照，提交时仍须从设备主表核对启用状态。
	return `EXISTS (
		SELECT 1 FROM probe_credentials c JOIN probe_devices d USING (device_uuid)
		WHERE c.device_uuid=probe_latest.device_uuid AND d.enabled=1
		AND c.revision=?${matchNonce ? ' AND c.nonce=?' : ''}
	)`;
}

function encode(groups: Groups) {
	return categories.map((key) => {
		const values = groups[key];
		return values && Object.keys(values).length ? JSON.stringify(values) : null;
	});
}

function insertHistory(db: D1Database, uuid: string, token: string, revision: number, groups: Groups) {
	// 两个新报告至少相隔 60 秒，同一分钟的旧点只能是补点。提交标记不匹配时不写历史。
	return db.prepare(`INSERT INTO probe_history(device_uuid,slot,reported_at,status,${categories.join(',')})
		SELECT device_uuid,(reported_at/60)%${slots},reported_at,status,${categories.map(() => '?').join(',')}
		FROM probe_latest WHERE device_uuid=? AND revision=? AND write_token=?
			AND reported_at/60 > unixepoch()/60 - ${slots}
		ON CONFLICT(device_uuid,slot) DO UPDATE SET reported_at=excluded.reported_at,
			status=excluded.status,${categories.map((name) => `${name}=excluded.${name}`).join(',')}
		WHERE excluded.reported_at/60 >= probe_history.reported_at/60`)
		.bind(...encode(groups), uuid, revision, token);
}

// 分钟只用于定位历史槽位。接收间隔按原始汇报秒判断，允许任意起始秒和周期。
function classify(latest: number | null, time: number) {
	if (latest === null) return 'stored';
	if (time <= latest) return 'ignored';
	return time - latest < 60 ? 'interval' : 'stored';
}

/**
 * 仅在可信的满额截止时间还剩超过一秒时提前拒绝。
 * @param untilMs 缓存的绝对解禁时间，Unix 毫秒
 * @param nowMs 完成业务校验后 Worker 的 Unix 毫秒
 */
export function canRejectFromCache(untilMs: number, nowMs: number) {
	const remaining = untilMs - nowMs;
	return Number.isSafeInteger(untilMs) && remaining > guardMs && remaining <= windowMs;
}

/** 每条 WSS 连接独享。只复用已提交的计算状态，跨设备或凭证变更后失效。 */
export interface ReportSession {
	/** 同一握手的对端属性，后续报告仍按当时生效的黑名单筛选。 */
	peer?: { uuid: string; nonce: Uint8Array; peer: Peer };
	/** 暂存本连接的握手观测，仅供相同设备及凭证的首次 stored 使用。 */
	pending?: {
		uuid: string;
		revision: number;
		nonce: Uint8Array;
		edge: EdgeObservation & { source: 'upgrade' };
	};
	last?: { uuid: string; nonce: Uint8Array; state: State };
}

/** 验签时得到的凭证标识与缓存。只有 D1 可以批准提交。 */
export interface ReportHints {
	nonce: Uint8Array;
	limitedUntilMs: number;
	settings?: SettingsCache;
	/** POST 通过认证和时序检查后，按本轮配置读取允许的对端属性。 */
	observe?: (settings: CollectionPolicy) => { peer: Peer; edge?: EdgeObservation & { source: 'post' } };
	/** POST 到达时由 Board 独立取得的延迟，时间和读数均为毫秒。 */
	postEdge?: EdgeObservation & { source: 'post' };
	/** 仅在有效提交产生新事件时请求异步复核。 */
	onEvent?: () => void;
	onFull: (untilMs: number) => void;
}

/**
 * 校验业务字段，原子裁决并保存快照。调用方先校验原始包、签名、封装与时序边界。
 * @param credentialRevision 本次验签时取得的凭证修订号
 * @param session 同一连接的计算状态，断线即丢弃
 * @throws InvalidReport 表示无效载荷，数据库故障另行抛出。提交结果未知时调用方必须按 busy 处理，禁止签发 ACK
 */
export async function commitReport(
	db: D1Database, uuid: string, credentialRevision: number, input: Snapshot,
	hints?: ReportHints, session?: ReportSession
): Promise<Decision> {
	const report = prepareSnapshot(input);
	// 先验签和校验业务值。命中只拒绝，不占名额、不回写缓存，也不签发 ACK。
	if (hints && canRejectFromCache(hints.limitedUntilMs, Date.now())) return 'rate';

	// 缓存可能来自旧登记，即使版本号相同也必须同时匹配凭证的随机 IV。
	const auth = credentialGuard(!!hints);
	const credentials = hints ? [credentialRevision, hints.nonce] : [credentialRevision];
	const matches = (entry: { uuid: string; nonce: Uint8Array }) => entry.uuid === uuid && hints &&
		entry.nonce.length === hints.nonce.length && entry.nonce.every((v, i) => v === hints.nonce[i]);
	const last = session?.last;
	let previous = last && matches(last) ? last.state : null;
	const pending = session?.pending;
	const sameCredential = pending && matches(pending) && pending.revision === credentialRevision;
	const peer = session?.peer && matches(session.peer) ? session.peer.peer : undefined;
	let cache = hints?.settings;
	for (let attempt = 0; attempt < 4; attempt++) {
		// 仅首轮使用缓存。冲突后重读设备和配置，避免反复命中同一份旧数据。
		const state = previous ?? await db.prepare(`SELECT ${stateColumns}
			FROM probe_latest WHERE device_uuid=? AND ${auth}`)
			.bind(uuid, ...credentials).first<State>();
		if (!state) return 'unauthorized';

		const decision = classify(state.reported_at, report.reported_at);
		const token = crypto.randomUUID();
		const values: (string | number | null)[] = [token];
		let assignments = '';
		let configGuard = '';
		const guardValues = [...credentials, state.revision];
		const statements = [];
		let announced = false;

		if (decision === 'stored') {
			const settings = await readProbeSettings(db, cache);
			const post = hints?.observe?.(settings.values);
			const observed = sameCredential ? pending.edge : post?.edge ?? hints?.postEdge;
			const blockRtt = settings.values.collection_blacklist.includes('edge.rtt_ms');
			let edge: EdgeObservation | null = !blockRtt && state.edge_at_ms !== null && state.edge_source && state.rtt !== null
				? { at: state.edge_at_ms, source: state.edge_source, rtt: state.rtt } : null;
			// 每次冲突重试都与最新观测比较。仅随 stored 提交较新的读数。
			if (!blockRtt && observed && (!edge || observed.at > edge.at)) {
				validateEdge(observed);
				edge = observed;
			}
			const { latest, history, summary, traffic } = buildSnapshot(report, state, settings.values, edge, post?.peer ?? peer);
			assignments = `, reported_at=?, received_ms=?, status=?, edge_at_ms=?, edge_source=?, summary=?, traffic_state=?,
				tx_total_bytes=?, rx_total_bytes=?, ${categories.map((key) => key + '=?').join(',')}`;
			values.push(report.reported_at, report.received_ms, report.status, edge?.at ?? null, edge?.source ?? null,
				JSON.stringify(summary),
				traffic.traffic_state, traffic.tx_total_bytes, traffic.rx_total_bytes, ...encode(latest));
			// 旧缓存不得绕过采集黑名单或写回过期的摘要、历史。
			configGuard = ` AND coalesce((SELECT revision FROM board_settings WHERE category='probe' AND key='summary_fields'),0)=?
				AND coalesce((SELECT revision FROM board_settings WHERE category='probe' AND key='history_fields'),0)=?
				AND coalesce((SELECT revision FROM board_settings WHERE category='probe' AND key='collection_categories'),0)=?
				AND coalesce((SELECT revision FROM board_settings WHERE category='probe' AND key='collection_blacklist'),0)=?`;
			guardValues.push(settings.revisions.summary_fields, settings.revisions.history_fields,
				settings.revisions.collection_categories, settings.revisions.collection_blacklist);
			statements.push(insertHistory(db, uuid, token, state.revision + 1, history));
			// 公告独立于历史曲线，先过滤再比较，仅允许本次成功更新的快照生成事件。
			const message = latest.sys?.message;
			if (typeof message === 'string' && message !== state.announcement) {
				announced = true;
				statements.push(db.prepare(`INSERT INTO event_input(target_uuid,event_type,message)
					SELECT device_uuid,107,? FROM probe_latest WHERE device_uuid=? AND write_token=? AND revision=?`)
					.bind(message, uuid, token, state.revision + 1));
			}
		}

		// 在同一 SQL 语句中取一次毫秒时钟，按旧值移动三个名额。
		const guard = `device_uuid=? AND ${auth} AND revision=?${configGuard}`;
		const update = db.prepare(`WITH clock(ms) AS MATERIALIZED (
			SELECT CAST(round(unixepoch('subsec') * 1000) AS INTEGER)
		)
		UPDATE probe_latest SET t3=t2, t2=t1, t1=clock.ms, revision=revision+1, write_token=?
			${assignments} FROM clock WHERE ${guard}
			AND (t1 IS NULL OR t1<=clock.ms) AND (t3 IS NULL OR clock.ms-t3>=${windowMs})
			RETURNING t1, t3, last_logged_status, ${session ? stateColumns : 'revision'}`).bind(...values, uuid, ...guardValues);

		// 未命中时区分版本变化和配额已满，绝不单凭更新零行判为限流。
		const check = db.prepare(`SELECT t1, t3, CAST(round(unixepoch('subsec') * 1000) AS INTEGER) AS ms
			FROM probe_latest WHERE ${guard}`).bind(uuid, ...guardValues);
		const results = await db.batch([update, ...statements, check]);
		const admitted = results[0].results[0] as (State & { t1: number; t3: number | null; last_logged_status: number | null }) | undefined;
		if (admitted) {
			// 整批提交成功才更新连接缓存，绝不缓存未通过版本检查的候选值。
			const { t1, t3, last_logged_status, ...committed } = admitted;
			if (announced || (decision === 'stored' && results[1].meta.changes &&
				last_logged_status !== null && last_logged_status !== report.status)) hints?.onEvent?.();
			if (session && hints) {
				session.last = { uuid, nonce: hints.nonce, state: committed };
				// 身份以 D1 裁决为准，避免回源重验或事务回滚前丢失观测。
				if (decision === 'stored' || !sameCredential) delete session.pending;
			}
			if (t3 !== null && t1 - t3 < windowMs) hints?.onFull(t3 + windowMs);
			return decision;
		}
		const current = results[results.length - 1].results[0] as
			{ t1: number | null; t3: number | null; ms: number } | undefined;
		previous = null;
		if (cache) cache = { ...cache, raw: null };
		if (!current) continue;
		if (current.t1 !== null && current.ms < current.t1) return 'busy';
		if (current.t3 !== null && current.ms - current.t3 < windowMs) return 'rate';
	}
	return 'busy';
}
