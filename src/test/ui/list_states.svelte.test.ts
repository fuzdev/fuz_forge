/**
 * The state classes that hold a fetched list: only the latest fetch writes the list, however
 * the responses are ordered.
 *
 * @module
 */

import { afterEach, assert, describe, test, vi } from 'vitest';

import { DbTablesState } from '#lib/ui/db_tables_state.svelte.ts';
import { FilesState } from '#lib/ui/files_state.svelte.ts';
import { ReposState } from '#lib/ui/repos_state.svelte.ts';

afterEach(() => {
	vi.unstubAllGlobals();
});

/** Answers each call with the next deferred, so that a test picks the order. */
const create_queue = <T>(): { calls: Array<PromiseWithResolvers<T>>; next: () => Promise<T> } => {
	const calls: Array<PromiseWithResolvers<T>> = [];
	return {
		calls,
		next: () => {
			const deferred = Promise.withResolvers<T>();
			calls.push(deferred);
			return deferred.promise;
		}
	};
};

const assert_latest_wins = async (
	state: { fetch: () => Promise<void> },
	resolve: (index: number, name: string) => void,
	read: () => unknown
): Promise<void> => {
	const older = state.fetch();
	const newer = state.fetch();
	resolve(1, 'newer');
	await newer;
	assert.deepStrictEqual(read(), [{ name: 'newer' }]);
	resolve(0, 'older');
	await older;
	assert.deepStrictEqual(read(), [{ name: 'newer' }]);
};

describe('an older response that lands last is dropped', () => {
	test('ReposState', async () => {
		const queue = create_queue<{ repos: Array<unknown> }>();
		const state = new ReposState({ fuz_forge_repo_find: queue.next } as any);
		await assert_latest_wins(
			state,
			(index, name) => queue.calls[index]!.resolve({ repos: [{ name }] }),
			() => state.repos
		);
	});

	test.each([
		['FilesState', 'files'],
		['DbTablesState', 'tables']
	])('%s', async (class_name, key) => {
		const queue = create_queue<Response>();
		vi.stubGlobal('fetch', queue.next);
		const state = class_name === 'FilesState' ? new FilesState() : new DbTablesState();
		await assert_latest_wins(
			state,
			(index, name) => queue.calls[index]!.resolve(Response.json({ [key]: [{ name }] })),
			() => (state instanceof FilesState ? state.files : state.tables)
		);
	});
});
