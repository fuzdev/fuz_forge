/**
 * The forge's non-RPC surfaces, and the rule for what authorizes an API token on one.
 *
 * A token can carry two controls:
 *
 * - **Its policy** (`policy_check`) names repos and files. `fuz_forge_token_create_scoped`
 *   stores one for every template but `admin`.
 * - **Its scope** (`api_token.scope`, the spine's) names RPC methods. On the surfaces below
 *   it is all or nothing: only a `full` scope is admitted.
 *
 * **The policy governs a token that has one, and the scope governs a token that doesn't.**
 * The other arrangements fail:
 *
 * - Requiring the scope of a token with a policy would refuse every token the policy
 *   templates mint, since the mint gives them a scope that reaches no non-RPC surface.
 * - Checking only the policy would let a token that the spine's `account_token_create`
 *   narrowed to a few RPC methods reach every file and repo. It has no policy, and a `null`
 *   policy passes `policy_check`.
 *
 * The file store and git apply the rule per request (`token_scope_admits_forge_surface`),
 * because it depends on a database row. No template mints a token for the table browser, so
 * `server/routes/db.ts` declares its surface on the route instead, as `required_scope`.
 *
 * A surface's name decides nothing. It labels a refusal.
 *
 * @module
 */

import { token_scope_admits_non_rpc, type TokenScope } from '@fuzdev/fuz_app/auth/token_scope.ts';

import type { FuzForgeTokenPolicy } from './fuz_forge_token_policy_schema.ts';

/**
 * The table browser (`/api/db/*`), under the spine's own name for it. Its routes admit only
 * sessions, so the declared scope refuses nothing today; it would still refuse a narrowed
 * token if they came to admit tokens.
 */
export const SURFACE_DB_ADMIN = 'surface:db_admin';

/** The file store (`/api/fuz_forge/files/*`). */
export const SURFACE_FILE_STORE = 'surface:file_store';

/**
 * Git smart-HTTP (`/<slug>.git/*`). This name shows only in the server log, because the
 * git routes answer every auth refusal with the same 401.
 */
export const SURFACE_GIT_HTTP = 'surface:git_http';

/**
 * Every `SURFACE_*` name. A new non-RPC surface that admits API tokens needs a name here
 * and a gate that uses it.
 */
export const FUZ_FORGE_TOKEN_SURFACES = [
	SURFACE_DB_ADMIN,
	SURFACE_FILE_STORE,
	SURFACE_GIT_HTTP
] as const;

export type FuzForgeTokenSurface = (typeof FUZ_FORGE_TOKEN_SURFACES)[number];

/**
 * Whether a credential may go on to the capability check on a forge surface. One with a
 * policy may, and `policy_check` then decides; one without needs a `full` scope.
 *
 * @param policy - `null` when the credential has no policy row
 * @param scope - `full` for a session or a daemon token, and `null` for an anonymous
 * caller, who passes and is left to the role gate
 */
export const token_scope_admits_forge_surface = (
	policy: FuzForgeTokenPolicy | null,
	scope: TokenScope | null
): boolean => {
	if (policy !== null) return true;
	if (scope === null) return true;
	return token_scope_admits_non_rpc(scope);
};
