<!--
@component

The role grants offered to the signed-in account, to accept or decline. It fetches them when it
mounts, and shows nothing while there are none, or why the fetch failed.

Needs `fuz_forge_app_context` and `auth_state_context`.
-->
<script lang="ts">
	import { auth_state_context } from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';
	import { role_grant_offers_state_context } from '@fuzdev/fuz_app/ui/role_grant_offers_state.svelte.ts';
	import RoleGrantOfferInbox from '@fuzdev/fuz_app/ui/RoleGrantOfferInbox.svelte';
	import { fuz_app_texts_context } from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';
	import { format_request_error } from '@fuzdev/fuz_app/ui/request_error.ts';

	import { fuz_forge_app_context } from './fuz_forge_app.svelte.ts';
	import { create_role_grant_offers_state } from './role_grant_offers.ts';

	const { api } = fuz_forge_app_context.get();
	const auth_state = auth_state_context.get();
	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());

	const offers = role_grant_offers_state_context.set(
		create_role_grant_offers_state(api, auth_state)
	);

	void offers.fetch();
</script>

{#if offers.incoming_count > 0}
	<RoleGrantOfferInbox />
{:else if offers.load.error}
	<!-- the inbox would add that there are none, which a failed fetch doesn't know -->
	<section>
		<h2>{texts.pending_offers()}</h2>
		<p class="negative_60">{format_request_error(offers.load.error, texts)}</p>
	</section>
{/if}
