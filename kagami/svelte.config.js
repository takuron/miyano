import adapter from '@sveltejs/adapter-cloudflare';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	kit: {
		adapter: adapter({
			config: "wrangler.adapter.jsonc",
			platformProxy: { persist: true, remoteBindings: false }
		})
	}
};

export default config;
