/**
 * The forge's find-paging census table, read by the in-process census
 * (`find_paging_census.test.ts`). The Rust server keeps an identical table
 * (`FUZ_FORGE_FIND_PAGING` in its `router/action_registry.rs`).
 *
 * @module
 */

import type { FindPagingEntry } from '@fuzdev/fuz_app/testing/cross_backend/find_paging_census.ts';

/** The forge's own finds and how each pages; the spine's are inherited. */
export const FUZ_FORGE_FIND_PAGING: Readonly<Record<string, FindPagingEntry>> = {
	fuz_forge_repo_find: { shape: 'unbounded', reason: 'every repo the filters admit' },
	fuz_forge_token_policy_find: {
		shape: 'bounded',
		reason:
			'at most one row per API token of the account, capped at DEFAULT_MAX_TOKENS at every mint'
	}
};
