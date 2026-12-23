/**
 * Reactive state for the list of forge-hosted repos. A push doesn't refetch it: the caller
 * subscribes to `fuz_forge_repo_updated` and calls `fetch`.
 *
 * @module
 */

import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';

import type { FuzForgeRepoOutput } from '../action_specs.ts';
import type { FrontendActionsApi } from '../action_metatypes.ts';

export class ReposState {
	readonly #api: ThrowingApi<FrontendActionsApi>;

	readonly list = new AsyncSlot<Array<FuzForgeRepoOutput>>();

	repos: Array<FuzForgeRepoOutput> = $state.raw([]);

	constructor(api: ThrowingApi<FrontendActionsApi>) {
		this.#api = api;
	}

	async fetch(): Promise<void> {
		const repos = await this.list.run(async () => (await this.#api.fuz_forge_repo_list()).repos);
		if (repos) this.repos = repos;
	}
}
