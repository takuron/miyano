import { localClient } from './client.mjs';

const client = localClient();
const socket = client.connect();
const timer = setTimeout(() => socket.terminate(), 15000);
let accepted = false;
let reportedAt;
socket.on('open', () => {
	reportedAt = Math.floor(Date.now() / 1000);
	const data = [
		{ k: 'cpu.used_pct', v: '12.5' }, { k: 'agent.healthy', v: '1' },
		{ k: 'net.window_start', v: String(reportedAt - 60) },
		{ k: 'net.tx_bytes', v: '1024' }, { k: 'net.rx_bytes', v: '2048' }
	];
	socket.send(client.packet(JSON.stringify({ version: 1, status: 8, reported_at: reportedAt, data })));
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
