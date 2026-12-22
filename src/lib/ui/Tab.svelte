<!--
@component
One tab of a `Tabs` bar, a link marked `.selected` on its own page unless `selected` says
otherwise. On its own page it has `aria-current="page"` either way.
-->

<script lang="ts">
	import type { Snippet } from 'svelte';
	import MenuLink from '@fuzdev/fuz_ui/MenuLink.svelte';
	import type { ResolvedPathname } from '$app/types';

	const {
		href,
		selected,
		children
	}: {
		/**
		 * The link, already resolved. Give `resolve` the route id and its params
		 * (`resolve('/admin/repos/[id]/log', {id})`), so that the route is checked.
		 */
		href: ResolvedPathname;
		/**
		 * Whether the tab is marked selected. By default it is on the page its `href` names, and not
		 * on a page beneath it.
		 */
		selected?: boolean;
		children: Snippet;
	} = $props();
</script>

<MenuLink {href} exact {selected} class="tab">
	{@render children()}
</MenuLink>
