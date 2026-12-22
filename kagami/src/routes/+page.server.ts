import { dev } from '$app/environment';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ platform }) => {
	// Only the Vite development page probes local storage.
	if (!dev) return {};
	if (!platform) throw new Error('Cloudflare bindings are unavailable');

	const { DB, CACHE } = platform.env;
	await Promise.all([DB.prepare('SELECT 1').first(), CACHE.get('kagami:health')]);
	return { localBindingsReady: true };
};
