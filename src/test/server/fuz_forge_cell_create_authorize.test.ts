/**
 * Tests for the forge's contribution authorizer — the reserved-kind predicate and its
 * wiring over the caller's global `admin` grant.
 *
 * @module
 */

import { assert, test, describe } from 'vitest';
import type { RequestActorContext } from '@fuzdev/fuz_app/auth/request_context.ts';
import type {
	CellContributionAuthorizeInput,
	CellContributionOp
} from '@fuzdev/fuz_app/auth/cell_contribution_authorize.ts';
import type { ActionContext } from '@fuzdev/fuz_app/actions/action_types.ts';

import {
	cell_create_admits,
	RESERVED_CELL_KINDS,
	reserved_kind_create_authorize
} from '#lib/server/fuz_forge_cell_create_authorize.ts';
import {
	load_parity_fixture,
	parity_bool,
	parity_rows,
	parity_string
} from '../fixtures/parity/load.ts';

const FIXTURE = load_parity_fixture('cell_create_reserved_kinds');

describe('cell_create_admits', () => {
	// Asserted against `src/test/fixtures/parity/cell_create_reserved_kinds.json`,
	// which the Rust twin's `cell_create_authorize` tests read too.
	for (const row of parity_rows(FIXTURE, 'cases')) {
		const [kind, is_admin] = row.args as [string | null, boolean];
		const accepted = parity_bool(row, 'accepted');
		test(`${accepted ? 'admits' : 'refuses'}: kind ${JSON.stringify(kind)}, admin ${is_admin}`, () => {
			assert.strictEqual(cell_create_admits(kind, is_admin), accepted);
		});
	}

	test('the reserved kinds are the constants table', () => {
		assert.deepStrictEqual(
			parity_rows(FIXTURE, 'reserved').map((row) => parity_string(row, 'name')),
			[...RESERVED_CELL_KINDS]
		);
	});
});

describe('reserved_kind_create_authorize', () => {
	/** A context holding `grants`; the authorizer reads `role_grants` alone. */
	const context = (grants: Array<{ role: string; scope_id: string | null }>): RequestActorContext =>
		({
			role_grants: grants.map((g) => ({ expires_at: null, revoked_at: null, ...g }))
		}) as unknown as RequestActorContext;

	const input = (
		kind: string | null,
		op: CellContributionOp = 'create'
	): CellContributionAuthorizeInput => ({
		op,
		kind,
		data: {},
		parent_id: null,
		parent_kind: null,
		root_id: null,
		root_policy: null
	});

	const ctx = {} as ActionContext;

	test('a global admin creates a reserved kind', async () => {
		const auth = context([{ role: 'admin', scope_id: null }]);
		assert.deepStrictEqual(
			await reserved_kind_create_authorize.authorize(auth, input('repo'), ctx),
			{
				allow: true,
				review_required: false
			}
		);
	});

	// A revoked or expired grant never reaches the authorizer: the snapshot's
	// load leaves it out, and a mutation's pre-commit reconfirm refuses one
	// revoked since.
	test('a scoped admin grant is no admin here', async () => {
		const verdict = await reserved_kind_create_authorize.authorize(
			context([{ role: 'admin', scope_id: '00000000-0000-4000-8000-000000000001' }]),
			input('file'),
			ctx
		);
		assert.deepStrictEqual(verdict, { allow: false });
	});

	test('a roleless caller creates any other kind, unreviewed', async () => {
		assert.deepStrictEqual(
			await reserved_kind_create_authorize.authorize(context([]), input('note'), ctx),
			{ allow: true, review_required: false }
		);
		assert.deepStrictEqual(
			await reserved_kind_create_authorize.authorize(context([]), input('repo'), ctx),
			{ allow: false }
		);
	});

	test('an edit is answered as a create of the same kind', async () => {
		for (const [grants, kind] of [
			[[{ role: 'admin', scope_id: null }], 'repo'],
			[[], 'note'],
			[[], 'repo'],
			[[], null]
		] as const) {
			const auth = context([...grants]);
			assert.deepStrictEqual(
				await reserved_kind_create_authorize.authorize(auth, input(kind, 'edit'), ctx),
				await reserved_kind_create_authorize.authorize(auth, input(kind, 'create'), ctx),
				JSON.stringify({ grants, kind })
			);
		}
	});
});
