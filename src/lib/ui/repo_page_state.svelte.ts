/**
 * The repo that the `/admin/repos/[id]/*` pages share. Their `+layout.svelte` owns the one
 * `RepoPageState`, provides it on `repo_page_state_context`, and fetches it when the `id`
 * changes and on a push.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import type { RequestError } from '@fuzdev/fuz_app/ui/request_error.ts';
import type { FuzForgeApp } from './fuz_forge_app.svelte.ts';
import type { FuzForgeRepoOutput } from '../action_specs.ts';

export class RepoPageState {
	#fuz_forge_app: FuzForgeApp;

	/** The latest fetch, superseding the one before it. */
	readonly #slot = new AsyncSlot<FuzForgeRepoOutput>();

	id: string = $state.raw('');
	/** The repo last fetched, `null` before the first and after a failure. */
	repo: FuzForgeRepoOutput | null = $state.raw(null);
	readonly loading: boolean = $derived(this.#slot.loading);
	readonly error: RequestError | null = $derived(this.#slot.error);

	constructor(options: { fuz_forge_app: FuzForgeApp }) {
		this.#fuz_forge_app = options.fuz_forge_app;
	}

	/** Sets the `id` that the next `fetch` reads, and leaves `repo` as it was. */
	set_id(next_id: string): void {
		this.id = next_id;
	}

	async fetch(): Promise<void> {
		const { id } = this;
		if (!id) return;
		const repo = await this.#slot.run(
			async (signal) => (await this.#fuz_forge_app.api.fuz_forge_repo_get({ id }, { signal })).repo
		);
		if (repo) this.repo = repo;
		else if (this.#slot.failed) this.repo = null;
	}
}

export const repo_page_state_context = create_context<RepoPageState>();
