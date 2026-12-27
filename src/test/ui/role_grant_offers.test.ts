/**
 * The role-grant offers of an account without the admin role, answered over the forge's own
 * RPC client with its socket never connected, around a real `AuthState`. `fetch` is stubbed,
 * so whether a backend lets such an account call the actions isn't covered here.
 *
 * @module
 */

import { afterEach, assert, beforeEach, describe, test, vi } from 'vitest';
import { ACCOUNT_STATUS_PATH, AuthState } from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import type { RoleGrantOfferJson } from '@fuzdev/fuz_app/auth/role_grant_offer_schema.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { expect_logged_error } from '@fuzdev/fuz_app/testing/logged_errors.ts';

import { create_fuz_forge_app } from '#lib/ui/fuz_forge_app.svelte.ts';
import { create_role_grant_offers_state } from '#lib/ui/role_grant_offers.ts';

import { create_role_grant_offer } from './role_grant_offer_test_helpers.ts';

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001' as Uuid;
const ROLE_GRANT_ID = '00000000-0000-4000-8000-000000000003' as Uuid;
const DECIDED_AT = '2026-01-02T00:00:00Z';

/** What the server holds. */
let offer: RoleGrantOfferJson;
let is_admin: boolean;
/** Whether the server refuses an accept, as it does once the offer was withdrawn. */
let refuses_accept: boolean;
/** Whether the server can't answer a status read. */
let fails_status: boolean;
/** Each request in order: `status`, or the HTTP method and the RPC method. */
let calls: Array<string>;

const read_status = (): Response =>
	Response.json({
		account: {
			id: ACCOUNT_ID,
			username: 'ada',
			email: null,
			email_verified: false,
			created_at: '2026-01-01T00:00:00Z'
		},
		actor: { id: '00000000-0000-4000-8000-000000000002', name: 'ada' },
		role_grants: is_admin
			? [
					{
						id: ROLE_GRANT_ID,
						role: ROLE_ADMIN,
						scope_kind: null,
						scope_id: null,
						created_at: DECIDED_AT,
						expires_at: null,
						granted_by: null
					}
				]
			: []
	});

const answer_rpc = (id: unknown, method: string): Response => {
	const answer = (result: unknown): Response => Response.json({ jsonrpc: '2.0', id, result });
	switch (method) {
		case 'role_grant_offer_find':
			return answer({ offers: [offer] });
		case 'role_grant_offer_accept':
			if (refuses_accept) {
				return Response.json(
					{
						jsonrpc: '2.0',
						id,
						error: {
							code: -32600,
							message: 'invalid request',
							data: { reason: 'role_grant_offer_terminal' }
						}
					},
					{ status: 400 }
				);
			}
			is_admin = true;
			return answer({
				role_grant_id: ROLE_GRANT_ID,
				offer: { ...offer, accepted_at: DECIDED_AT, resulting_role_grant_id: ROLE_GRANT_ID },
				superseded_offer_ids: []
			});
		case 'role_grant_offer_decline':
			return answer({ offer: { ...offer, declined_at: DECIDED_AT } });
		default:
			throw new Error(`unexpected method: ${method}`);
	}
};

beforeEach(() => {
	offer = create_role_grant_offer({ to_account_id: ACCOUNT_ID, message: null });
	is_admin = false;
	refuses_accept = false;
	fails_status = false;
	calls = [];
	vi.stubGlobal('fetch', async (input: string, init?: RequestInit): Promise<Response> => {
		if (input === ACCOUNT_STATUS_PATH) {
			calls.push('status');
			return fails_status ? new Response(null, { status: 502 }) : read_status();
		}
		const url = new URL(input, 'http://localhost');
		assert.strictEqual(url.pathname, '/api/rpc');
		const { id, method } =
			init?.method === 'GET'
				? { id: url.searchParams.get('id'), method: url.searchParams.get('method')! }
				: JSON.parse(init!.body as string);
		calls.push(`${init?.method} ${method}`);
		return answer_rpc(id, method);
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

/** The offer state of a signed-in account, its offers fetched and the requests so far forgotten. */
const create_fetched_offers = async () => {
	const auth_state = new AuthState();
	await auth_state.check_session();
	const app = create_fuz_forge_app();
	const offers = create_role_grant_offers_state(app.api, auth_state);
	await offers.fetch();
	assert.isNull(offers.load.error);
	assert.isFalse(auth_state.is_admin);
	assert.deepEqual(
		offers.incoming.map((o) => o.id),
		[offer.id]
	);
	assert.deepEqual(calls, ['status', 'GET role_grant_offer_find']);
	calls = [];
	return { auth_state, offers };
};

describe('create_role_grant_offers_state', () => {
	test('an accept reads the session again, which makes the account an admin', async () => {
		const { auth_state, offers } = await create_fetched_offers();

		await offers.submit_accept(offer.id);

		assert.isNull(offers.accept.error(offer.id));
		assert.deepEqual(calls, ['POST role_grant_offer_accept', 'status']);
		assert.isTrue(auth_state.is_admin);
		assert.strictEqual(offers.incoming_count, 0);
	});

	test('a status read that fails after an accept keeps the tab signed in and the offer listed', async () => {
		const { auth_state, offers } = await create_fetched_offers();
		fails_status = true;

		await offers.submit_accept(offer.id);

		assert.isTrue(auth_state.verified);
		assert.isFalse(auth_state.is_admin);
		assert.deepEqual(offers.accept.error(offer.id), { kind: 'connection', message: null });
		assert.strictEqual(offers.incoming_count, 1);
		assert.deepEqual(calls, ['POST role_grant_offer_accept', 'status']);

		// the server answers a second accept of the same offer with the same grant
		fails_status = false;
		await offers.submit_accept(offer.id);

		assert.isNull(offers.accept.error(offer.id));
		assert.isTrue(auth_state.is_admin);
		assert.strictEqual(offers.incoming_count, 0);
	});

	test('a refused accept keeps the offer and its reason, and reads no session', async () => {
		const { auth_state, offers } = await create_fetched_offers();
		refuses_accept = true;
		expect_logged_error('send request failed: role_grant_offer_accept');

		await offers.submit_accept(offer.id);

		assert.include(offers.accept.error(offer.id), { code: 'role_grant_offer_terminal' });
		assert.deepEqual(calls, ['POST role_grant_offer_accept']);
		assert.isFalse(auth_state.is_admin);
		assert.strictEqual(offers.incoming_count, 1);
	});

	test('a decline removes the offer and reads no session', async () => {
		const { auth_state, offers } = await create_fetched_offers();

		await offers.submit_decline(offer.id, null);

		assert.isNull(offers.decline.error(offer.id));
		assert.deepEqual(calls, ['POST role_grant_offer_decline']);
		assert.isFalse(auth_state.is_admin);
		assert.strictEqual(offers.incoming_count, 0);
	});
});
