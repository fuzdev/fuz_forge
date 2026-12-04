/**
 * Every shipped `@fuzdev/fuz_app` cross suite the forge's capabilities admit,
 * in one `describe_spine_cross_suites` call, against both forge backends
 * (TS/Hono + Rust `fuz_forge_server`). A suite added upstream runs here
 * without a file of its own; one the forge can't run is excluded below with
 * its reason, and each forge difference from the spine defaults is an
 * override.
 *
 * **Surface source — inline TS, not the on-disk snapshot.** Built via the
 * same `create_fuz_forge_app_surface_spec` builder the in-process attack-
 * surface tests use; the cross-process-ness lives in the transport and the
 * per-test fixture, not the schema source.
 *
 * @module
 */

import { ROLE_ADMIN, ROLE_KEEPER } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { declare_skips } from '@fuzdev/fuz_app/testing/cross_backend/declared_skips.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import {
	describe_spine_cross_suites,
	type SpineCrossSuitesOptions,
	type SuiteOverrides
} from '@fuzdev/fuz_app/testing/cross_backend/spine_suites.ts';

import { FUZ_FORGE_SESSION_COOKIE_NAME } from '#lib/server/routes/account.ts';
import { fuz_forge_roles } from '#lib/server/fuz_forge_roles.ts';
import { create_fuz_forge_app_surface_spec } from '../server/routes/auth_attack_surface_helpers.ts';
import { fuz_forge_param_values } from '../server/routes/fuz_forge_test_helpers.ts';
import {
	FUZ_FORGE_ID_ACCESS_EXEMPTIONS,
	FUZ_FORGE_ID_ACCESS_OVERRIDES
} from './fuz_forge_id_access_tables.ts';
import { fuz_forge_rpc_endpoints } from './fuz_forge_rpc_mount.ts';

const handle = inject_backend_handle();

// The git advertisement and the internal callbacks answer git protocol bytes /
// raw payloads (not JSON-with-an-output-schema), so the generic round-trip
// validator can't drive them — skip by `'METHOD /path'` key. The `raw_body`
// routes (the pack POSTs, the file upload) the validator skips itself.
const GIT_SLUG = '/:slug_with_git{.+\\.git}';
const round_trip_skip_routes = [
	`GET ${GIT_SLUG}/info/refs`,
	'GET /internal/repo-config/:id',
	'POST /internal/repo-receive-callback',
	// The file delete: an `actor: 'required'` admin route with no acting-actor
	// input path for the generic validator to supply, so authorization answers
	// `actor_required` rather than a declared response. Driven by fuz_forge's
	// own file route tests.
	'DELETE /api/fuz_forge/files/:filename{.+}'
];

const exclude: SpineCrossSuitesOptions['exclude'] = {
	actor_lookup: 'the forge mounts no actor_lookup resolver',
	actor_search: 'the forge mounts no actor_search resolver',
	self_service_role:
		"the forge mounts no self_service_role_set, and its registry holds only the builtins, none of the spine's self-service or revoked_with roles"
};

const overrides: SuiteOverrides = {
	standard: { round_trip_skip_routes, param_values: fuz_forge_param_values }
};

// the gated skips both backends owe, each by what the forge lacks — a skip
// nobody listed here fails the run (`check_declared_skips`)
const NO_GATED_CREATE =
	"the forge's contribution authorizer reserves its own kinds, not the suite's gated-create test policy (cell_gated_create)";
const NO_ROOT_POLICY =
	"the spine's seeder stages through a review-gated root policy, which the forge's contribution authorizer refuses (cell_policy_unsupported); the forge stages a proposal only for a non-admin's edit of an admin-made repo/file contribution";
const NO_ROOMS = 'the forge mounts no room verbs (rooms)';
const NO_ROLE_GATED_WS =
	'the forge mounts no second, role-gated WS endpoint beside its admin-gated /api/ws (ws_role_gated)';
const CONFERRAL_IS_ADMIN =
	"the forge's registry holds only the builtins, so the conferral role is admin: global-only (no scoped case) and the audit stream's own gate (no other role to revoke)";

describe_spine_cross_suites(handle, {
	surface_source: create_fuz_forge_app_surface_spec(),
	session_cookie_name: FUZ_FORGE_SESSION_COOKIE_NAME,
	rpc_endpoints: fuz_forge_rpc_endpoints,
	roles: fuz_forge_roles,
	// the forge's `/api/ws` upgrade is admin-gated (`ws_role_gate`: roleless →
	// 403): the suites' socket accounts hold admin, and revoking it closes the
	// socket rather than delivering the frame
	ws_required_roles: [ROLE_ADMIN],
	// the forge's registry holds only the builtins: keeper for the role-shaped
	// cell grants (keeper reach is not admin reach), admin for the conferral
	suite_roles: { cell_grant: ROLE_KEEPER, conferral: ROLE_ADMIN },
	exclude,
	overrides,
	// every forge method with side effects declares a rate class on both
	// backends, and none is callable without an account
	rate_limit_exemptions: {},
	// `id_access_census.test.ts` runs the same census in-process
	id_access_exemptions: FUZ_FORGE_ID_ACCESS_EXEMPTIONS,
	id_access_overrides: FUZ_FORGE_ID_ACCESS_OVERRIDES,
	// the forge's own verbs are all admin-gated (`admin:role`), so it seeds none;
	// the spine's seeders for the spine methods it mounts are inherited
	id_seeders: {},
	id_seeding_skips: {
		cell_proposal_list: NO_ROOT_POLICY,
		cell_proposal_review: NO_ROOT_POLICY,
		cell_proposal_withdraw: NO_ROOT_POLICY
	},
	// one line per capability flag the forge lacks: every skip that flag
	// explains is declared by it (`check_declared_skips`)
	expected_capability_skips: {
		cell_gated_create: NO_GATED_CREATE,
		rooms: NO_ROOMS,
		ws_role_gated: NO_ROLE_GATED_WS
	},
	// the skips no capability flag explains
	expected_skips: {
		...declare_skips(CONFERRAL_IS_ADMIN, [
			'role_grant_offer WS notifications (cross-process) > a scoped revoke delivers its scope_kind and scope_id to the revokee WS',
			'role-gated participation conferral (success paths) > admin assigns a scoped admin grant that round-trips scope_kind',
			"role-gated participation conferral (success paths) > a scope's delete revokes its admin grants and supersedes its offers (scope_destroyed)",
			'cross-process sse > a revoke of a global grant of another role leaves the stream open'
		])
	}
});
