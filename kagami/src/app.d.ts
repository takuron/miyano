import type { D1Database, DurableObjectNamespace, Fetcher } from '@cloudflare/workers-types';
import type { ApiClient } from './lib/server/api/router.ts';

declare global {
	namespace App {
		interface WorkerEnv {
			DB: D1Database;
			SCHEDULER: DurableObjectNamespace;
			ASSETS: Fetcher;
			PROBE_PATH?: string;
			HTTP_CHECK_ALLOWED_URLS?: string;
			PSK_MASTER_KEY_V1?: string;
			NOTIFICATION_MASTER_KEY_V1?: string;
			ADMIN_USERNAME?: string;
			ADMIN_PASSWORD_PHC?: string;
			ADMIN_JWT_SECRET?: string;
		}
		interface Platform {
			env: { ASSETS: Fetcher; api: ApiClient };
		}
	}
}

export {};
