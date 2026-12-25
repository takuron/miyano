import { localClient } from './client.mjs';

const client = localClient();

function report() {
	const reportedAt = Math.floor(Date.now() / 1000);
	const data = [
		{ k: 'cpu.used_pct', v: '12.5' }, { k: 'agent.healthy', v: '1' },
		{ k: 'net.window_start', v: String(reportedAt - 60) },
		{ k: 'net.tx_bytes', v: '1024' }, { k: 'net.rx_bytes', v: '2048' }
	];
	const packet = client.packet(JSON.stringify({ version: 1, status: 8, reported_at: reportedAt, data }));
	return { packet, reportedAt };
}

if (process.argv[2] === '--post') {
	try {
		const { packet, reportedAt } = report();
		const { status, body, headers } = await client.post(packet);
		if (status === 200) console.log('已验证 ACK', client.ack(body, reportedAt));
		else {
			const error = ['interval', 'rate'].find(s => headers['x-probe-error'] === s);
			console.error('上报未确认', status, error ?? '');
			process.exitCode = 1;
		}
	} catch {
		console.error('本地 HTTPS 请求或 ACK 验证失败。');
		process.exitCode = 1;
	}
} else {
	const socket = client.connect();
	const timer = setTimeout(() => socket.terminate(), 15000);
	let accepted = false;
	let reportedAt;
	socket.on('open', () => {
		const sample = report();
		reportedAt = sample.reportedAt;
		socket.send(sample.packet);
	});
	socket.on('message', (data, binary) => {
		if (!binary) return socket.terminate();
		try {
			console.log('已验证 ACK', client.ack(data, reportedAt));
			accepted = true;
			socket.close(1000);
		} catch {
			socket.terminate();
		}
	});
	socket.on('error', () => console.error('本地 WSS 连接失败，请检查服务、证书和临时设备。'));
	socket.on('close', (code, reason) => {
		clearTimeout(timer);
		if (!accepted) {
			const error = ['interval', 'rate', 'busy'].find(s => reason.toString() === s);
			console.error('上报未确认', code, error ?? '');
			process.exitCode = 1;
		}
	});
}
