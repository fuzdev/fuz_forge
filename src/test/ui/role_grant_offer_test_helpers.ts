/**
 * Role-grant offers as the server lists them, for the tests that stub the offer actions.
 *
 * @module
 */

import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import type { RoleGrantOfferJson } from '@fuzdev/fuz_app/auth/role_grant_offer_schema.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

/** A pending offer of the global `admin` role, with an id of its own. */
export const create_role_grant_offer = (options: {
	to_account_id: Uuid;
	message: string | null;
}): RoleGrantOfferJson => ({
	id: crypto.randomUUID() as Uuid,
	from_actor_id: '00000000-0000-4000-8000-0000000000a1' as Uuid,
	to_account_id: options.to_account_id,
	to_actor_id: null,
	role: ROLE_ADMIN,
	scope_kind: null,
	scope_id: null,
	message: options.message,
	created_at: '2026-01-01T00:00:00Z',
	expires_at: '2999-01-01T00:00:00Z',
	accepted_at: null,
	declined_at: null,
	decline_reason: null,
	retracted_at: null,
	superseded_at: null,
	resulting_role_grant_id: null
});
