import { readFile, readdir } from 'node:fs/promises';

// 临时 D1 与部署使用同一组迁移。
export async function migrate(db) {
	const directory = new URL('../migrations/', import.meta.url);
	for (const file of (await readdir(directory)).sort()) {
		if (!file.endsWith('.sql')) continue;
		const sql = await readFile(new URL(file, directory), 'utf8');
		// 触发器体内的分号属于同一条建表语句。
		await db.batch(sql.split(/;(?!\s*END;)/i).filter(s => s.trim()).map(s => db.prepare(s)));
	}
}
