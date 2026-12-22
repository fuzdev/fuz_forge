/**
 * The db-admin browser's routes: fuz_app's generic db routes behind the forge's own gate.
 *
 * fuz_app's default gate admits only the `keeper` role over a daemon token. The forge's
 * dashboard drives these routes with an admin's session cookie, so each spec's `auth` is
 * replaced with `admin` over a session.
 *
 * Session-only keeps out every API token, one with full authority included, because the
 * browsable rows hold server-only values such as each repo's `hook_secret_hash` in
 * `cell.data`. `required_scope` is a second check behind it: if `credential_types` is ever
 * widened, narrowed tokens are still refused.
 *
 * @module
 */

import type { DbType } from '@fuzdev/fuz_app/db/db.ts';
import type { RouteSpec } from '@fuzdev/fuz_app/http/route_spec.ts';
import {
	create_db_route_specs as create_db_route_specs_base,
	type DbRouteDeps
} from '@fuzdev/fuz_app/http/db_routes.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';

import { SURFACE_DB_ADMIN } from '../fuz_forge_token_surfaces.ts';

/**
 * The tables the db-admin browser exposes, listed by name so that a table added by a later
 * migration stays hidden until it is named here. The credential tables
 * (`NON_BROWSABLE_TABLES` in fuz_app) stay hidden even if named.
 *
 * Must match `FUZ_FORGE_BROWSABLE_TABLES` in `crates/fuz_forge_server/src/router.rs`.
 */
export const FUZ_FORGE_BROWSABLE_TABLES: ReadonlyArray<string> = [
	// auth domain (non-credential)
	'actor',
	'role_grant',
	'role_grant_offer',
	'invite',
	'audit_log',
	'app_settings',
	'schema_version',
	// cell substrate
	'cell',
	'cell_grant',
	'cell_field',
	'cell_member',
	// fact substrate
	'fact',
	'fact_ref',
	'fact_holder',
	'memo',
	// forge domain
	'fuz_forge_api_token_policy'
];

export interface DbRoutesOptions {
	db_type: DbType;
	db_name: string;
}

/**
 * Create the db-admin route specs, gated as the module doc says.
 *
 * @param deps - `ctx.deps` satisfies it; it writes the audit row of a row `DELETE`
 */
export const create_db_route_specs = (
	deps: DbRouteDeps,
	config: DbRoutesOptions
): Array<RouteSpec> => {
	const specs = create_db_route_specs_base(deps, {
		...config,
		browsable_tables: FUZ_FORGE_BROWSABLE_TABLES
	});
	return specs.map((spec) => ({
		...spec,
		auth: {
			account: 'required',
			actor: 'required',
			roles: [ROLE_ADMIN],
			credential_types: ['session'],
			required_scope: SURFACE_DB_ADMIN
		}
	}));
};
