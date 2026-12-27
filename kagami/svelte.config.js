import adapter from '@sveltejs/adapter-cloudflare';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	kit: {
		// 限制适配器初始化时进入 SvelteKit 私有环境的变量，开发页面也不注入后端绑定。
		env: { privatePrefix: 'SSR_' },
		adapter: {
			...adapter({
				config: 'wrangler.adapter.jsonc'
			}),
			emulate: undefined
		}
	}
};

export default config;
