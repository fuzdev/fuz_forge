<!--
@component
A bar of `Tab` links between routes, styled by `.tabs` in `src/routes/style.css`.

It is a plain `<nav>` and not a `role="tablist"`, since ARIA tabs switch content in place and
each of these goes to a route.
-->

<script lang="ts">
	import type { Snippet } from 'svelte';

	const { children, label }: { children: Snippet; label?: string } = $props();
</script>

<nav class="tabs mb_md" aria-label={label}>
	{@render children()}
</nav>
