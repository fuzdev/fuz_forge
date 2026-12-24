import { assert, describe, test } from 'vitest';

import { AccountTokensState } from '#lib/ui/account_tokens_state.svelte.ts';

interface FakeToken {
	id: string;
	scope: string;
}

interface FakePolicy {
	api_token_id: string;
	template: string;
}

/** A state over an in-memory account, whose revoke deletes the token unless told to fail. */
const create_fake = (
	tokens: Array<FakeToken>,
	policies: Array<FakePolicy> = [],
	fail_revoke = false
): AccountTokensState => {
	let current = tokens;
	return new AccountTokensState({
		api: {
			account_token_find: async () => ({ tokens: current }),
			fuz_forge_token_policy_find: async () => ({ policies }),
			account_token_revoke: async ({ token_id }: { token_id: string }) => {
				if (fail_revoke) throw new Error('refused');
				current = current.filter((t) => t.id !== token_id);
				return { ok: true, revoked: true };
			}
		} as any
	});
};

const token_ids = (state: AccountTokensState): Array<string> => state.tokens.map((t) => t.id);

describe('submit_revoke', () => {
	test('refetches, so the revoked token leaves the list', async () => {
		const state = create_fake([
			{ id: 'tok_a', scope: 'full' },
			{ id: 'tok_b', scope: 'full' }
		]);
		await state.fetch();
		await state.submit_revoke('tok_a');
		assert.deepStrictEqual(token_ids(state), ['tok_b']);
	});

	test('a refused revoke keeps the token, with its error', async () => {
		const state = create_fake([{ id: 'tok_a', scope: 'full' }], [], true);
		await state.fetch();
		await state.submit_revoke('tok_a');
		assert.deepStrictEqual(token_ids(state), ['tok_a']);
		assert.isNotNull(state.revoke.error('tok_a'));
	});
});

describe('template_for', () => {
	test.each([
		['a full scope reads as admin', 'full', null, 'admin'],
		['a narrowed scope is shown as itself', '2 methods', null, '2 methods'],
		[
			'a grandfathered scope is shown as itself',
			'full (grandfathered)',
			null,
			'full (grandfathered)'
		],
		['a template wins over the scope', '0 methods', 'files_read', 'files_read']
	])('%s', async (_title, scope, template, expected) => {
		const state = create_fake(
			[{ id: 'tok_a', scope }],
			template === null ? [] : [{ api_token_id: 'tok_a', template }]
		);
		await state.fetch();
		assert.strictEqual(state.template_for('tok_a'), expected);
	});
});

test('an older response that lands last is dropped, its templates too', async () => {
	const calls: Array<PromiseWithResolvers<{ tokens: Array<FakeToken> }>> = [];
	let fetches = 0;
	const state = new AccountTokensState({
		api: {
			account_token_find: () => {
				const deferred = Promise.withResolvers<{ tokens: Array<FakeToken> }>();
				calls.push(deferred);
				return deferred.promise;
			},
			fuz_forge_token_policy_find: async () => ({
				policies: [{ api_token_id: 'tok_a', template: `from_fetch_${++fetches}` }]
			})
		} as any
	});
	const older = state.fetch();
	const newer = state.fetch();
	calls[1]!.resolve({ tokens: [{ id: 'tok_a', scope: '0 methods' }] });
	await newer;
	calls[0]!.resolve({ tokens: [] });
	await older;
	assert.deepStrictEqual(token_ids(state), ['tok_a']);
	assert.strictEqual(state.template_for('tok_a'), 'from_fetch_2');
});
