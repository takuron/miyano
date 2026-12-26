import { readFile, readdir } from 'node:fs/promises';

// 临时 D1 与部署使用同一组迁移，可单独执行某一版验证旧数据升级。
export async function migrate(db, version) {
	const directory = new URL('../migrations/', import.meta.url);
	for (const file of (await readdir(directory)).sort()) {
		if (!file.endsWith('.sql') || (version && !file.startsWith(version + '_'))) continue;
		const sql = await readFile(new URL(file, directory), 'utf8');
		await db.batch(sql.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
	}
}
