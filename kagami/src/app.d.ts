import type { D1Database, KVNamespace } from '@cloudflare/workers-types';

declare global {
	namespace App {
		interface Platform {
			env: {
				DB: D1Database;
				CACHE: KVNamespace;
				PROBE_PATH?: string;
				PSK_MASTER_KEY_V1?: string;
			};
		}
	}
}

export {};
