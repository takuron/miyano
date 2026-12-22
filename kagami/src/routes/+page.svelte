<script lang="ts">
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
</script>

<svelte:head>
	<title>MiyaNoKagami</title>
</svelte:head>

<h1>MiyaNoKagami</h1>
<p>miyano 监控面板</p>
{#if data.localBindingsReady}
	<p>本地 D1 和 KV 读取测试通过。</p>
{/if}
