<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { resolve } from '$app/paths';
	import PendingAnimation from '@fuzdev/fuz_ui/PendingAnimation.svelte';
	import ColumnLayout from '@fuzdev/fuz_ui/ColumnLayout.svelte';
	import MenuLink from '@fuzdev/fuz_ui/MenuLink.svelte';
	import { fuz_app_texts_context } from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';
	import { format_request_error } from '@fuzdev/fuz_app/ui/request_error.ts';

	import { DbTablesState } from '#lib/ui/db_tables_state.svelte.ts';

	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());

	const { children }: { children: Snippet } = $props();

	const tables_state = new DbTablesState();

	onMount(() => {
		void tables_state.fetch();
	});
</script>

<ColumnLayout toggle_label="tables">
	{#snippet aside()}
		<nav aria-label="tables">
			<MenuLink href={resolve('/admin/db')} exact class="menuitem flex:1 font_size_lg">
				tables
			</MenuLink>
			<button type="button" class="plain" onclick={() => tables_state.fetch()} title="refresh">
				refresh
				{#if tables_state.load.loading}<PendingAnimation />{/if}
			</button>
			{#if tables_state.load.error}
				<p class="negative_60">{format_request_error(tables_state.load.error, texts)}</p>
			{:else if tables_state.tables.length === 0}
				<p class="text_50">No tables found.</p>
			{:else}
				<div class="column">
					{#each tables_state.tables as table (table.name)}
						<MenuLink href={resolve('/admin/db/[table]', { table: table.name })} class="menuitem">
							{table.name}
							<span class="font_size_sm text_50">({table.row_count})</span>
						</MenuLink>
					{/each}
				</div>
			{/if}
		</nav>
	{/snippet}
	<div class="p_lg">
		{@render children()}
	</div>
</ColumnLayout>
