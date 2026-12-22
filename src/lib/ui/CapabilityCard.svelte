<script lang="ts">
	import type { Snippet } from 'svelte';
	import { fuz_app_texts_context } from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';
	import { format_request_error, type RequestError } from '@fuzdev/fuz_app/ui/request_error.ts';

	/**
	 * The part of an `AsyncSlot` this card reads. It is structural so that a slot of any payload
	 * fits, and so that the card can't write to one.
	 */
	interface CapabilityStatus {
		readonly succeeded: boolean;
		readonly failed: boolean;
		readonly loading: boolean;
		readonly error: RequestError | null;
	}

	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());

	const {
		name,
		capability,
		checked_at,
		subtitle,
		description,
		onrefresh,
		children
	}: {
		name: string;
		capability: CapabilityStatus;
		/** When the probe last settled, in epoch milliseconds, or `null` before its first run. */
		checked_at: number | null;
		subtitle?: string;
		description?: string;
		onrefresh?: () => void;
		children?: Snippet;
	} = $props();

	const status_label = $derived(
		capability.succeeded
			? 'available'
			: capability.failed
				? 'unavailable'
				: capability.loading
					? 'checking...'
					: 'not checked'
	);

	const checked_label = $derived(checked_at ? new Date(checked_at).toLocaleTimeString() : null);
</script>

<div class="panel p_lg">
	<div class="row gap_md" style:justify-content="space-between" style:align-items="flex-start">
		<div class="mb_lg">
			<h3 class="mt_0 mb_xs">{name}</h3>
			{#if subtitle}
				<p class="text_50 font_family_mono mb_lg" style:font-size="var(--font_size_sm)">
					{subtitle}
				</p>
			{/if}
			<p class={['chip', capability.succeeded && 'palette_b', capability.failed && 'palette_c']}>
				{status_label}
			</p>
		</div>
		{#if onrefresh}
			<button type="button" class="plain" onclick={onrefresh} disabled={capability.loading}>
				refresh
			</button>
		{/if}
	</div>

	{#if capability.error}
		<p class="negative_60">
			{format_request_error(capability.error, texts)}
		</p>
	{/if}

	{#if children}
		<div class="mb_lg">
			{@render children()}
		</div>
	{/if}

	{#if description}
		<p class="text_50">{description}</p>
	{/if}

	{#if checked_label}
		<p class="text_50">
			<small>last checked: {checked_label}</small>
		</p>
	{/if}
</div>
