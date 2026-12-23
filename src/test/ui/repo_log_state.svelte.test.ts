import { assert, beforeEach, describe, test } from 'vitest';

import type { FuzForgeRepoLogInput, FuzForgeRepoLogOutput } from '#lib/action_specs.ts';
import { RepoLogState, type RepoLogFilters } from '#lib/ui/repo_log_state.svelte.ts';

const NO_FILTERS: RepoLogFilters = { ref: '', author: '', since: '', path: '' };

const page = (sha: string, next_cursor: string | null): FuzForgeRepoLogOutput =>
	({ commits: [{ sha }], next_cursor, ref: 'main' }) as any;

let inputs: Array<FuzForgeRepoLogInput>;
let respond: (input: FuzForgeRepoLogInput) => Promise<FuzForgeRepoLogOutput>;
let state: RepoLogState;

const shas = (): Array<string> => state.commits.map((c) => c.sha);

/** Lets the fetch that `apply_filters` starts settle. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
	inputs = [];
	respond = async (input) => page(`${input.id}_1`, 'cursor_1');
	state = new RepoLogState({
		api: {
			fuz_forge_repo_log: (input: FuzForgeRepoLogInput) => {
				inputs.push(input);
				return respond(input);
			}
		} as any
	});
	state.set_id('repo_a');
	await state.fetch_first_page();
	assert.deepStrictEqual(shas(), ['repo_a_1']);
});

const assert_cleared = async (): Promise<void> => {
	assert.isTrue(state.first_page.failed);
	assert.deepStrictEqual(shas(), []);
	assert.isNull(state.next_cursor);
	assert.strictEqual(state.active_ref, '');
	const count = inputs.length;
	await state.load_more();
	assert.strictEqual(inputs.length, count, 'no request pairs the new query with the old cursor');
};

describe('a failed load of another query leaves none of the old rows', () => {
	test('another repo', async () => {
		respond = () => Promise.reject(new Error('unavailable'));
		state.set_id('repo_b');
		await state.fetch_first_page();
		await assert_cleared();
	});

	test.each(['ref', 'author', 'since', 'path'] as const)('another %s', async (key) => {
		respond = () => Promise.reject(new Error('unavailable'));
		state.apply_filters({ ...NO_FILTERS, [key]: 'x' });
		await settle();
		await assert_cleared();
	});
});

test('a failed refresh of the same query keeps the rows and the cursor', async () => {
	respond = () => Promise.reject(new Error('unavailable'));
	state.set_id('repo_a');
	await state.fetch_first_page();
	state.apply_filters({ ...NO_FILTERS });
	await settle();
	assert.isTrue(state.first_page.failed);
	assert.deepStrictEqual(shas(), ['repo_a_1']);
	assert.strictEqual(state.next_cursor, 'cursor_1');
});

test('set_id drops the pages of the repo before that are still loading', async () => {
	const first = Promise.withResolvers<FuzForgeRepoLogOutput>();
	const next = Promise.withResolvers<FuzForgeRepoLogOutput>();
	respond = (input) => (input.cursor === undefined ? first.promise : next.promise);
	const loading_next = state.load_more();
	state.set_id('repo_b');
	next.resolve(page('repo_a_2', null));
	await loading_next;
	assert.deepStrictEqual(shas(), []);
	const loading_first = state.fetch_first_page();
	state.set_id('repo_c');
	first.resolve(page('repo_b_1', null));
	await loading_first;
	assert.deepStrictEqual(shas(), []);
});
