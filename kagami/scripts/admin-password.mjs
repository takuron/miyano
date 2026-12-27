import { randomBytes, pbkdf2Sync } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

const iterations = Number(process.argv[2] ?? 10000);
if (process.argv.length > 3 || !Number.isInteger(iterations) || iterations < 10000 || iterations > 0x7fffffff) {
	console.error('迭代次数须为 10000 至 2147483647 的整数。');
	process.exit(1);
}
if (!process.stdin.isTTY) {
	console.error('请在本机交互终端输入密码。');
	process.exit(1);
}

// 终端编辑和回显均由 readline 接管，输出丢弃。提示走 stderr，stdout 只返回 PHC。
const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
const terminal = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
terminal.on('SIGINT', () => terminal.close());
try {
	process.stderr.write('管理员密码（不回显） ');
	const password = await terminal.question('');
	process.stderr.write('\n再次输入 ');
	const confirm = await terminal.question('');
	process.stderr.write('\n');
	if (password !== confirm || !password || Buffer.byteLength(password) > 1024) {
		console.error('密码不一致或长度超出 1～1024 字节。');
		process.exitCode = 1;
	} else {
		const salt = randomBytes(16);
		const digest = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
		const encode = bytes => bytes.toString('base64').replace(/=+$/, '');
		console.log(`$pbkdf2-sha256$i=${iterations},l=32$${encode(salt)}$${encode(digest)}`);
	}
} finally {
	terminal.close();
}
