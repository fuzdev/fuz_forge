/**
 * The forge's route and endpoint specs, shared by the server, the tests, and the
 * attack-surface generator.
 *
 * @module
 */

import type { AppServerContext } from '@fuzdev/fuz_app/server/app_server_context.ts';
import { prefix_route_specs, type RouteSpec } from '@fuzdev/fuz_app/http/route_spec.ts';
import type { RpcEndpointSpec } from '@fuzdev/fuz_app/http/surface.ts';
import type { RpcAction } from '@fuzdev/fuz_app/actions/action_types.ts';
import type { WsEndpointSpec } from '@fuzdev/fuz_app/actions/ws_endpoint_spec.ts';
import type { ConnectionRegistry } from '@fuzdev/fuz_app/actions/connection_registry.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import {
	create_health_route_spec,
	create_ready_route_spec,
	create_server_status_route_spec,
	load_expected_schema
} from '@fuzdev/fuz_app/http/common_routes.ts';
import {
	create_serve_cell_fact_route_spec,
	create_serve_fact_route_spec
} from '@fuzdev/fuz_app/server/serve_fact_route.ts';
import { create_account_route_specs } from '@fuzdev/fuz_app/auth/account_routes.ts';
import { create_signup_route_specs } from '@fuzdev/fuz_app/auth/signup_routes.ts';
import { create_standard_rpc_actions } from '@fuzdev/fuz_app/auth/standard_rpc_actions.ts';
import { peer_ping_action } from '@fuzdev/fuz_app/actions/peer_ping.ts';
import { create_cell_bundle_actions } from '../cell_bundle.ts';
import type { FinalRpcActionsFactory } from '../app_assembly.ts';
import {
	create_audit_log_route_specs,
	type AuditLogRouteOptions
} from '@fuzdev/fuz_app/auth/audit_log_routes.ts';

import { create_fuz_forge_repo_read_rpc_actions } from './fuz_forge_repo_read.ts';
import { create_fuz_forge_repo_write_rpc_actions } from './fuz_forge_repo_write.ts';
import { create_fuz_forge_token_rpc_actions } from './fuz_forge_token.ts';
import type { FuzForgeRoutesDeps } from './fuz_forge_repo_cell.ts';
import { create_file_route_specs, type FileRoutesDeps } from './files.ts';
import { create_db_route_specs } from './db.ts';
import { create_repo_git_route_specs, type RepoGitRoutesDeps } from './repo_git.ts';
import { create_repo_internal_route_specs, type RepoInternalRoutesDeps } from './repo_internal.ts';

/** The dependencies of the forge's routes that `AppServerContext` doesn't carry. */
export interface FuzForgeAppRouteDeps {
	fuz_forge: FuzForgeRoutesDeps;
	files: FileRoutesDeps;
	repo_git: RepoGitRoutesDeps;
	repo_internal: RepoInternalRoutesDeps;
	version: string;
	get_uptime_ms: () => number;
	/**
	 * Absolute path of the fact store's disk root, which the two fact routes stream from. It
	 * must be the directory the file store's `PgFactStore` writes to.
	 */
	facts_dir: string;
	/**
	 * The audit log stream behind `GET /api/admin/audit/stream`.
	 *
	 * Required, though fuz_app's `stream` is optional, because leaving it out drops the
	 * route without an error, from the server and from the generated attack surface alike. A
	 * caller that serves nobody passes an inert stub.
	 */
	audit_sse: NonNullable<AuditLogRouteOptions['stream']>;
}

/**
 * Build the forge's REST route specs.
 *
 * Three things `create_app_server` mounts itself are missing here: the bootstrap route,
 * `/api/rpc` (`build_rpc_endpoint_specs`) and `/api/ws` (`build_ws_endpoint_specs`).
 */
export const create_fuz_forge_app_route_specs = (
	ctx: AppServerContext,
	fuz_forge_deps: FuzForgeAppRouteDeps
): Array<RouteSpec> => [
	create_health_route_spec(),
	// public: answers 503 when the live schema lacks a column of the committed map, or the
	// database is unreachable, so that a deploy can wait on it
	create_ready_route_spec({
		expected: load_expected_schema(new URL('../expected_schema.json', import.meta.url)),
		log: ctx.deps.log
	}),
	...prefix_route_specs('/api/account', [
		...create_account_route_specs(ctx.deps, {
			session_cookie_name: ctx.session_cookie_name,
			login_ip_rate_limiter: ctx.login_ip_rate_limiter,
			login_account_rate_limiter: ctx.login_account_rate_limiter,
			login_success_rate_limiter: ctx.login_success_rate_limiter,
			// read by the `/status` route, which is one of these
			bootstrap_status: ctx.bootstrap_status
		}),
		// needs an invite unless `open_signup` is on, which it is not by default
		...create_signup_route_specs(ctx.deps, {
			session_cookie_name: ctx.session_cookie_name,
			signup_ip_rate_limiter: ctx.signup_ip_rate_limiter,
			signup_account_rate_limiter: ctx.signup_account_rate_limiter
		})
	]),
	create_server_status_route_spec({
		version: fuz_forge_deps.version,
		get_uptime_ms: fuz_forge_deps.get_uptime_ms
	}),
	...prefix_route_specs('/api/fuz_forge/files', create_file_route_specs(fuz_forge_deps.files)),
	// `GET /api/cells/:cell_id/facts/:hash`, for whoever can view the cell, and
	// `GET /api/facts/:hash`, for admins. Both specs carry their full path.
	//
	// Without an `x_accel` option the server streams the bytes itself. Passing one takes a
	// validated `XAccelConfig`, whose nginx location must be `internal;`, or it would serve
	// facts past the cell check.
	create_serve_cell_fact_route_spec({
		facts_dir: fuz_forge_deps.facts_dir,
		log: ctx.deps.log
	}),
	create_serve_fact_route_spec({
		facts_dir: fuz_forge_deps.facts_dir,
		log: ctx.deps.log
	}),
	// at the app root, where no auth middleware runs: the handlers authenticate
	...create_repo_git_route_specs(fuz_forge_deps.repo_git),
	// as above, for callers on this host
	...create_repo_internal_route_specs(fuz_forge_deps.repo_internal),
	...prefix_route_specs(
		'/api/admin',
		create_audit_log_route_specs({ stream: fuz_forge_deps.audit_sse })
	),
	...prefix_route_specs(
		'/api/db',
		create_db_route_specs(ctx.deps, {
			db_type: ctx.backend.db_type,
			db_name: ctx.backend.db_name
		})
	)
];

export interface BuildRpcEndpointSpecsOptions {
	fuz_forge_deps: FuzForgeRoutesDeps;
	/**
	 * Actions added after the standard set, such as a test server's `_testing_*` ones.
	 * Production passes `[]`.
	 */
	extra_actions: ReadonlyArray<RpcAction>;
	/**
	 * Builds actions from the assembled list, appended last, for an action that has to
	 * enumerate the endpoint it is on. Production passes `null`.
	 */
	final_actions_factory: FinalRpcActionsFactory | null;
}

/**
 * The actions that both `/api/rpc` and `/api/ws` serve, in the order the generated attack
 * surface lists them.
 */
const create_fuz_forge_mount_actions = (
	ctx: AppServerContext,
	fuz_forge_deps: FuzForgeRoutesDeps,
	extra_actions: ReadonlyArray<RpcAction>
): Array<RpcAction> => [
	...create_fuz_forge_repo_read_rpc_actions(fuz_forge_deps),
	...create_fuz_forge_repo_write_rpc_actions(fuz_forge_deps),
	...create_fuz_forge_token_rpc_actions(ctx.deps),
	...create_standard_rpc_actions(ctx.deps, {
		login_account_rate_limiter: ctx.login_account_rate_limiter
	}),
	// the spine's generic cell actions
	...create_cell_bundle_actions(ctx.deps),
	...extra_actions
];

/** Build the `/api/rpc` endpoint spec, whose actions `/api/ws` serves too. */
export const build_rpc_endpoint_specs = (
	ctx: AppServerContext,
	options: BuildRpcEndpointSpecsOptions
): Array<RpcEndpointSpec> => {
	const { fuz_forge_deps, extra_actions, final_actions_factory } = options;
	const actions = [
		...create_fuz_forge_mount_actions(ctx, fuz_forge_deps, extra_actions),
		// The other protocol actions, `heartbeat` and `cancel`, are for the WebSocket alone. A
		// ping asks the server to call back, which HTTP can't do, so its handler refuses there
		// with `peer_no_transport`. Without it here, HTTP would answer `method_not_found`. The
		// WebSocket registers it once (`to_ws_actions`).
		peer_ping_action
	];
	return [
		{
			path: '/api/rpc',
			actions: final_actions_factory ? [...actions, ...final_actions_factory(actions)] : actions
		}
	];
};

/**
 * Build the `/api/ws` endpoint spec. It names no actions, so `create_app_server` serves
 * those of `/api/rpc` over the socket.
 *
 * Only an admin can open the socket, and that is what keeps the `fuz_forge_repo_updated`
 * broadcast to admins: it has no `should_deliver` check of its own. Each message still
 * passes its action's own auth.
 *
 * @param registry - the registry the broadcast API already holds. `create_app_server` also
 *   adds it to `AppDeps.connection_closer`, so that a revocation closes its sockets, and
 *   to `AppDeps.notification_sender`
 */
export const build_ws_endpoint_specs = (registry: ConnectionRegistry): Array<WsEndpointSpec> => [
	{ path: '/api/ws', required_roles: [ROLE_ADMIN], registry }
];
