import { httpModules } from '../../src/lib/server/inspection/http-checks.ts';

// 仅供本地测量。模拟不同渠道的独立密文和 512 字公告，所有目标均使用保留域名。
const encoder = new TextEncoder();
const ids = [1, 2, 3, 4, 5, 6];
const http = httpModules('public').consumers[0];

export class Bench {
	constructor(state, env) {
		this.storage = state.storage;
		this.db = env.DB;
	}

	async init() {
		this.key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
		await this.db.exec(`CREATE TABLE channels(id INTEGER PRIMARY KEY, enabled INTEGER, rev INTEGER, iv BLOB, cipher BLOB);
CREATE TABLE bindings(id INTEGER PRIMARY KEY, enabled INTEGER, rev INTEGER, channel INTEGER);
CREATE TABLE events(id INTEGER PRIMARY KEY, message TEXT);
CREATE TABLE jobs(id INTEGER PRIMARY KEY, event INTEGER, channel INTEGER, binding INTEGER, channel_rev INTEGER, binding_rev INTEGER, state TEXT, due INTEGER, lease TEXT, UNIQUE(event,channel));
CREATE INDEX ready ON jobs(state,due);`);
		const setup = [];
		for (const id of ids) {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, encoder.encode('test-only'));
			setup.push(
				this.db.prepare('INSERT INTO channels VALUES (?,1,1,?,?)').bind(id, iv, cipher),
				this.db.prepare('INSERT INTO bindings VALUES (?,1,1,?)').bind(id, id),
				this.db.prepare('INSERT INTO events VALUES (?,?)').bind(id, '测'.repeat(512)),
				this.db.prepare("INSERT INTO jobs VALUES (?,?,?,?,1,1,'pending',0,NULL)").bind(id, id, id, id),
				this.db.prepare(`INSERT INTO http_checks(public_id,name,url,enabled,activated_ms,interval_s,style)
					VALUES (?,?,?,1,0,60,0)`).bind(String(id), 'test', `https://h${id}.example.com/`)
			);
		}
		await this.db.batch(setup);
		// 额外堆积 1000 条已到期待办，验证领取成本是否随队列深度增长。
		await this.db.prepare(`WITH RECURSIVE more(i) AS (VALUES(7) UNION ALL SELECT i+1 FROM more WHERE i<1006)
			INSERT INTO jobs SELECT i,i,1,1,1,1,'pending',0,NULL FROM more`).run();
	}

	// 夹具重置在计时区间外。直接准备 HTTP 就绪页，跳过排期。
	async reset(n, probes) {
		const batch = ids.slice(0, n);
		const jobs = ids.slice(0, probes).map(i => ['pending', { id: String(i), host: `h${i}.example.com`, revision: 1, at: Date.now() }]);
		await this.storage.put({
			'http:meta': { pages: 1, token: 'bench' }, 'http:page:0': JSON.stringify(jobs), send: batch
		});
		await this.db.batch([
			this.db.prepare('DELETE FROM http_check_logs'),
			this.db.prepare("UPDATE jobs SET state='pending', due=0, lease=NULL WHERE id<=6")
		]);
	}

	async probe(n) {
		const now = Date.now();
		const result = await http.consume(this.db, this.storage, now, n, n, 60000, {
			until: now + 45000, checkpoint: write => this.storage.transaction(write)
		});
		await this.storage.transaction(result.save);
		if (result.written !== n) throw Error('HTTP 对照未完整写入');
	}

	async send(mode, n) {
		const batch = (await this.storage.get('send')).slice(0, n);
		const token = crypto.randomUUID();
		const keys = JSON.stringify(batch);
		// 两次 D1 批量调用。领取和读取同批执行，按主键复核版本，事务外解密并并行发送。
		const claim = await this.db.batch([
			this.db.prepare(`UPDATE jobs ${mode === 'scan' ? '' : 'NOT INDEXED'} SET state='sending',lease=?,due=? WHERE state='pending' AND due<=?
				AND id IN (SELECT value FROM json_each(?))`).bind(token, Date.now() + 45000, Date.now(), keys),
			this.db.prepare(`SELECT j.id,e.message,c.iv,c.cipher FROM jobs j
				JOIN bindings b ON b.id=j.binding AND b.enabled=1 AND b.rev=j.binding_rev
				JOIN channels c ON c.id=b.channel AND c.id=j.channel AND c.enabled=1 AND c.rev=j.channel_rev
				JOIN events e ON e.id=j.event WHERE j.id IN (SELECT value FROM json_each(?)) AND j.lease=?`).bind(keys, token)
		]);
		const rows = claim[1].results;
		if (rows.length !== n) throw Error('领取数量错误');
		const outcomes = await Promise.all(rows.map(async row => {
			const key = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(row.iv) },
				this.key, new Uint8Array(row.cipher));
			if (new TextDecoder().decode(key) !== 'test-only') throw Error('解密失败');
			const email = mode === 'email' || (mode !== 'telegram' && row.id % 2 === 0);
			const body = email ? { from: 'from@example.com', to: 'to@example.com', subject: 'test', text: row.message }
				: { chat_id: 'test', text: row.message, link_preview_options: { is_disabled: true } };
			const res = await fetch('https://mock.example.com/' + (mode === 'retry' ? 'retry' : email ? 'mail' : 'bot'), {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
			});
			const data = await res.json();
			const retry = res.status === 429;
			if (retry !== (mode === 'retry') || (!retry && !(email ? data.queued?.length : data.ok))) throw Error('响应异常');
			return this.db.prepare(`UPDATE jobs SET state=?,due=?,lease=NULL WHERE id=? AND lease=?`)
				.bind(retry ? 'retry' : 'sent', retry ? Date.now() + 60000 : 0, row.id, token);
		}));
		const ack = await this.db.batch(outcomes);
		if (ack.some(r => r.meta.changes !== 1)) throw Error('确认失败');
		await this.storage.put('send', []);
		const metrics = [...claim, ...ack].map(r => r.meta);
		return {
			read: metrics.reduce((sum, m) => sum + m.rows_read, 0),
			written: metrics.reduce((sum, m) => sum + m.rows_written, 0)
		};
	}

	async fetch(request) {
		const [, mode, count, probes] = new URL(request.url).pathname.split('/');
		const n = Number(count);
		if (mode === 'init') await this.init();
		else if (mode === 'reset') await this.reset(n, Number(probes));
		else if (mode === 'http') await this.probe(n);
		else if (mode !== 'noop') {
			if (mode === 'mixed') await this.probe(Number(probes));
			return Response.json(await this.send(mode, n));
		}
		return Response.json({});
	}
}

export default {
	fetch(request, env) {
		return env.BENCH.getByName('bench').fetch(request);
	}
};
