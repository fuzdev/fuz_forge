<!--
@component
The header row of a tree or blob view: a path breadcrumb and a ref dropdown.
-->

<script lang="ts">
	import RepoBreadcrumb from './RepoBreadcrumb.svelte';
	import RefSelector from './RefSelector.svelte';

	const {
		id,
		ref,
		path,
		kind
	}: {
		id: string;
		ref: string;
		/** The path within the tree, empty for the root. */
		path: string;
		kind: 'tree' | 'blob';
	} = $props();

	const segments = $derived(path === '' ? [] : path.split('/'));
</script>

<div class="row gap_md mb_md" style:align-items="baseline">
	<RepoBreadcrumb {id} {ref} {segments} {kind} />
	<div class="flex:1"></div>
	<RefSelector {id} current_ref={ref} {path} {kind} />
</div>
