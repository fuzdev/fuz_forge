import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import {
	resolved_auth_api_token_id,
	resolved_auth_scope,
	type ResolvedAuth
} from '@fuzdev/fuz_app/auth/resolved_auth.ts';
import type { TokenScope } from '@fuzdev/fuz_app/auth/token_scope.ts';
import { is_db_unavailable_error } from '@fuzdev/fuz_app/db/pg_error.ts';
import { REST_TOKEN_SCOPE_REQUIRED, rest_error } from '@fuzdev/fuz_app/http/error_schemas.ts';
import { route_fail, type RouteFailOf } from '@fuzdev/fuz_app/http/route_result.ts';
import { string } from '@fuzdev/fuz_schema/schema.ts';

import { query_token_policy_by_id } from './db/fuz_forge_api_token_policy_queries.ts';
import {
	capability_string,
	policy_check,
	type FuzForgeCapability
} from './fuz_forge_token_policy.ts';
import type { FuzForgeTokenPolicy } from './fuz_forge_token_policy_schema.ts';
import {
	token_scope_admits_forge_surface,
	type FuzForgeTokenSurface
} from './fuz_forge_token_surfaces.ts';

/** Dependencies for reading a request's policy. */
export interface HydratePolicyDeps {
	query_deps: QueryDeps;
	log: Pick<Logger, 'error'>;
}

/**
 * Read the scoped-token policy of a request's credential. It is `null` when the credential
 * is not an API token (no read is made) or when the token has no policy row. A row that
 * doesn't parse is `DENY_ALL_POLICY`.
 *
 * A read that fails because the database is unavailable is rethrown, and the request
 * answers 503. Any other failure is logged and answers `null`, as if the token had no
 * policy. That widens nothing: the mint gives every token with a policy a `methods` scope,
 * and a token without a policy is held to its scope (`token_scope_admits_forge_surface`). A
 * token with both a policy and a `full` scope would be widened, so the mint must never make
 * one.
 *
 * Twin of the Rust `hydrate_policy` (`token_policy/hydrate.rs`).
 *
 * @throws Error when the read fails with an `is_db_unavailable_error`
 */
export const hydrate_policy = async (
	deps: HydratePolicyDeps,
	credential: ResolvedAuth | null
): Promise<FuzForgeTokenPolicy | null> => {
	const api_token_id = resolved_auth_api_token_id(credential);
	if (api_token_id === null) return null;
	try {
		const row = await query_token_policy_by_id({ ...deps.query_deps, log: deps.log }, api_token_id);
		return row?.policy ?? null;
	} catch (err) {
		if (is_db_unavailable_error(err)) throw err;
		deps.log.error('hydrate_policy: policy lookup failed', err);
		return null;
	}
};

/**
 * A request's authority over the forge surfaces: its credential's spine
 * scope (`null` for an anonymous caller) and its scoped-token policy.
 */
export interface RequestAuthority {
	scope: TokenScope | null;
	policy: FuzForgeTokenPolicy | null;
}

/**
 * Resolve a request's authority over the forge surfaces.
 *
 * @throws Error as `hydrate_policy` does
 */
export const load_request_authority = async (
	deps: HydratePolicyDeps,
	credential: ResolvedAuth | null
): Promise<RequestAuthority> => ({
	scope: resolved_auth_scope(credential),
	policy: await hydrate_policy(deps, credential)
});

/** The code of a resource-bound capability denial, `enforce_capability`'s. */
export const ERROR_FORBIDDEN = 'forbidden';

/**
 * Refuse a forge surface to a credential that `token_scope_admits_forge_surface` doesn't
 * admit. An anonymous caller passes, so the route's `auth` must refuse it.
 *
 * Alone, it is for a route that filters by `policy_check` rather than refusing, as the file
 * list does. A route on one resource calls `enforce_capability`, which includes it.
 *
 * @param surface - named in the refusal as `required_scope`
 * @returns `null` to proceed, or the 403 `token_scope_required`
 */
export const enforce_surface = (
	authority: RequestAuthority,
	surface: FuzForgeTokenSurface
): RouteFailOf<typeof REST_TOKEN_SCOPE_REQUIRED> | null => {
	if (token_scope_admits_forge_surface(authority.policy, authority.scope)) return null;
	return route_fail(REST_TOKEN_SCOPE_REQUIRED, { required_scope: surface });
};

/**
 * Refuse a request whose credential doesn't have `capability`. An anonymous caller passes,
 * so the route's `auth` must refuse it.
 *
 * A token with a policy is answered by the policy, with a 403 `forbidden` that names the
 * capability in `required`. Any other credential is answered by its scope, through
 * `enforce_surface`. `server/fuz_forge_token_surfaces.ts` says why it splits that way. The
 * git routes apply the same rule in `check_repo_capability`.
 *
 * @param surface - the surface the capability belongs to
 * @returns `null` to proceed, or the 403
 */
export const enforce_capability = (
	authority: RequestAuthority,
	capability: FuzForgeCapability,
	surface: FuzForgeTokenSurface
): RouteFailOf<typeof REST_TOKEN_SCOPE_REQUIRED | typeof REST_FORBIDDEN> | null => {
	const denied = enforce_surface(authority, surface);
	if (denied) return denied;
	if (policy_check(authority.policy, capability)) return null;
	return route_fail(REST_FORBIDDEN, { required: capability_string(capability) });
};

/**
 * The resource-bound capability denial, at 403: a scoped token's policy does
 * not grant the capability, named in `required` (`files.read:<filename>`).
 */
export const REST_FORBIDDEN = rest_error(403, ERROR_FORBIDDEN, { required: string });
