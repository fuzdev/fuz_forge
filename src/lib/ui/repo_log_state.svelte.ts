/**
 * Reactive state for the per-repo log view: the commits loaded so far, and the filters the
 * next fetch sends. The first page and the next have an `AsyncSlot` each, so a failed "load
 * more" keeps the rows already shown.
 *
 * @module
 */

import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';

import type {
	FuzForgeRepoCommitSummary,
	FuzForgeRepoLogInput,
	FuzForgeRepoLogOutput
} from '../action_specs.ts';
import type { FrontendActionsApi } from '../action_metatypes.ts';

const PAGE_LIMIT = 50;

export interface RepoLogFilters {
	ref: string;
	author: string;
	since: string;
	path: string;
}

export class RepoLogState {
	readonly #api: ThrowingApi<FrontendActionsApi>;

	readonly first_page = new AsyncSlot<FuzForgeRepoLogOutput>();
	readonly next_page = new AsyncSlot<FuzForgeRepoLogOutput>();

	commits: Array<FuzForgeRepoCommitSummary> = $state.raw([]);
	next_cursor: string | null = $state.raw(null);
	/** The ref the log is of, which is the default branch when the filters name none. */
	active_ref: string = $state.raw('');

	#id: string = '';
	#applied: RepoLogFilters = { ref: '', author: '', since: '', path: '' };

	constructor(options: { api: ThrowingApi<FrontendActionsApi> }) {
		this.#api = options.api;
	}

	/** Clears the log when the id changes, and fetches nothing: call `fetch_first_page` after. */
	set_id(id: string): void {
		if (id === this.#id) return;
		this.#id = id;
		this.#clear();
	}

	/**
	 * Drops the rows, the cursor and any fetch in flight. Call it whenever the query changes: a
	 * cursor belongs to the query it came from, and a failed fetch would leave the old rows up.
	 */
	#clear(): void {
		this.first_page.reset();
		this.next_page.reset();
		this.commits = [];
		this.next_cursor = null;
		this.active_ref = '';
	}

	#build_params(cursor: string | undefined): FuzForgeRepoLogInput {
		const params: FuzForgeRepoLogInput = { id: this.#id, limit: PAGE_LIMIT };
		if (this.#applied.ref.length > 0) params.ref = this.#applied.ref;
		if (this.#applied.author.length > 0) params.author = this.#applied.author;
		if (this.#applied.since.length > 0) params.since = this.#applied.since;
		if (this.#applied.path.length > 0) params.path = this.#applied.path;
		if (cursor !== undefined) params.cursor = cursor;
		return params;
	}

	async fetch_first_page(): Promise<void> {
		// Drop any in-flight pagination — its accumulated cursor refers to
		// the list we're about to replace, so a late next-page result would
		// append stale rows onto the refreshed first page. Its last error goes too.
		this.next_page.reset();
		const result = await this.first_page.run((signal) =>
			this.#api.fuz_forge_repo_log(this.#build_params(undefined), { signal })
		);
		if (!result) return; // failure or supersession — slot carries error
		this.commits = result.commits;
		this.next_cursor = result.next_cursor;
		this.active_ref = result.ref;
	}

	/** Appends the next page. Does nothing without one, or while the first page loads. */
	async load_more(): Promise<void> {
		// Pagination is only valid while the base list is settled; the
		// cursor would be stale by the time we appended otherwise.
		if (this.first_page.loading) return;
		if (this.next_cursor === null) return;
		const cursor = this.next_cursor;
		const result = await this.next_page.run((signal) =>
			this.#api.fuz_forge_repo_log(this.#build_params(cursor), { signal })
		);
		if (!result) return;
		this.commits = [...this.commits, ...result.commits];
		this.next_cursor = result.next_cursor;
	}

	/** Sets the filters and fetches the first page. Changed ones clear the old rows first. */
	apply_filters(filters: RepoLogFilters): void {
		const applied = this.#applied;
		this.#applied = filters;
		if (
			filters.ref !== applied.ref ||
			filters.author !== applied.author ||
			filters.since !== applied.since ||
			filters.path !== applied.path
		) {
			this.#clear();
		}
		void this.fetch_first_page();
	}
}
