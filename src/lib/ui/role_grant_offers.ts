/**
 * The role-grant offers made to the signed-in account, over the forge's RPC client.
 *
 * @module
 */

import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { AuthState } from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';
import { ThrownRequestError } from '@fuzdev/fuz_app/ui/request_error.ts';
import { RoleGrantOffersState } from '@fuzdev/fuz_app/ui/role_grant_offers_state.svelte.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';

/**
 * An offer state for the account `auth_state` holds. A successful accept also reads the session
 * again before `submit_accept` resolves, so `auth_state` has the new role grant. If the server
 * can't say whether the session is live, the account stays signed in as it was, and the offer
 * stays listed with a connection error; accepting it again answers with the same grant and
 * reads the session again. Nothing is fetched until the caller calls `fetch`, and no
 * notification reaches the state.
 */
export const create_role_grant_offers_state = (
	api: ThrowingApi<FrontendActionsApi>,
	auth_state: AuthState
): RoleGrantOffersState =>
	new RoleGrantOffersState({
		rpc: {
			find: (params) => api.role_grant_offer_find(params),
			history: (params) => api.role_grant_offer_history(params),
			create: (params) => api.role_grant_offer_create(params),
			accept: async (params) => {
				const accepted = await api.role_grant_offer_accept(params);
				if ((await auth_state.recheck_session()) === 'unknown') {
					throw new ThrownRequestError({ kind: 'connection', message: null });
				}
				return accepted;
			},
			decline: (params) => api.role_grant_offer_decline(params),
			retract: (params) => api.role_grant_offer_retract(params)
		},
		account_id: () => auth_state.account?.id ?? null,
		actor_id: () => auth_state.actor?.id ?? null
	});
