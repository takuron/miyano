import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { getPlatformProxy } from 'wrangler';
import { masterKey } from '../src/lib/server/storage/devices.ts';
import { registerDevice, readCredential, deleteDevice } from '../src/lib/server/storage/index.ts';

process.umask(0o077);
const dir = '.local-debug';
const agentFile = dir + '/agent.json';
const key = () => randomBytes(32).toString('base64');
const write = (path, value) => writeFileSync(path, value, { flag: 'wx', mode: 0o600 });

function initialize() {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const vars = existsSync('.dev.vars') ? parseEnv(readFileSync('.dev.vars', 'utf8')) : {};
	const missing = [];
	if (!vars.PROBE_PATH) missing.push('PROBE_PATH=/' + randomBytes(24).toString('base64url'));
	if (!vars.PSK_MASTER_KEY_V1) missing.push('PSK_MASTER_KEY_V1=' + key());
	if (missing.length) {
		writeFileSync('.dev.vars', '\n' + missing.join('\n') + '\n', { flag: 'a', mode: 0o600 });
	}
	const { PROBE_PATH: path } = parseEnv(readFileSync('.dev.vars', 'utf8'));
	if (/^\/api(?:\/|$)/.test(path) || !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(path)) throw Error('Invalid local PROBE_PATH');
	const base_url = 'https://127.0.0.1:8787' + path.replace(/\/?$/, '/');
	if (!existsSync(agentFile)) {
		write(agentFile, JSON.stringify({ base_url, device_uuid: randomUUID(), psk_base64: key() }, null, 2) + '\n');
	}
	if (!existsSync(dir + '/key.pem') && !existsSync(dir + '/cert.pem')) {
		execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '90',
			'-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
			'-keyout', dir + '/key.pem', '-out', dir + '/cert.pem'], { stdio: 'ignore' });
	}
	console.log('本地参数已就绪，见 .dev.vars 和 .local-debug/agent.json。');
}

async function provision(action) {
	const { device_uuid: uuid, psk_base64 } = JSON.parse(readFileSync(agentFile, 'utf8'));
	const proxy = await getPlatformProxy({ configPath: 'wrangler.storage.jsonc', persist: { path: dir + '/state/v3' }, remoteBindings: false });
	try {
		const { DB, PSK_MASTER_KEY_V1 } = proxy.env;
		const bytes = masterKey({ PSK_MASTER_KEY_V1 }, 1);
		const psk = Buffer.from(psk_base64, 'base64');
		const credential = await readCredential(DB, uuid, (v) => {
			if (v !== 1) throw Error('未知主密钥版本');
			return bytes;
		});
		if (credential) {
			// 仅处理本地调试设备，拒绝覆盖或清理其他身份。
			const local = await crypto.subtle.importKey('raw', psk, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
			const nonce = randomBytes(32);
			const tag = await crypto.subtle.sign('HMAC', local, nonce);
			if (!await crypto.subtle.verify('HMAC', credential.hmac, tag, nonce)) throw Error('本地设备凭证不匹配');
			if (action === 'clear') await deleteDevice(DB, uuid);
		} else if (action === 'seed') {
			await registerDevice(DB, uuid, psk, { bytes, version: 1 });
		}
		console.log(action === 'seed' ? '本地调试设备已就绪。' : '本地调试设备清理完成。');
	} finally {
		await proxy.dispose();
	}
}

const action = process.argv[2];
if (action === 'init') initialize();
else if (action === 'seed' || action === 'clear') await provision(action);
else throw Error('未知调试操作');
