/**
 * The TS server's Hono app, assembled without runtime-specific code. The entry
 * (`server/server_main.ts`) and the cross-process test binaries pass in their runtime's
 * pieces as `ServerDeps`.
 *
 * @module
 */

import { type Context, type Hono } from 'hono';
import type { UpgradeWebSocket } from 'hono/ws';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { Db } from '@fuzdev/fuz_app/db/db.ts';
import { type ServeStaticFactory } from '@fuzdev/fuz_app/server/static.ts';
import type { AppSurface } from '@fuzdev/fuz_app/http/surface.ts';
import { argon2_password_deps } from '@fuzdev/fuz_app/auth/password_argon2.ts';
import type { PasswordHashDeps } from '@fuzdev/fuz_app/auth/password.ts';
import { create_app_server, require_audit_sse } from '@fuzdev/fuz_app/server/app_server.ts';
import { create_app_backend } from '@fuzdev/fuz_app/server/app_backend.ts';
import {
	DEFAULT_AUTH_CLEANUP_INTERVAL_MS,
	default_audit_retention
} from '@fuzdev/fuz_app/auth/cleanup.ts';
import type { ShutdownDrainGivenUp } from '@fuzdev/fuz_app/server/shutdown_drain.ts';
import type { DaemonTokenState } from '@fuzdev/fuz_app/auth/daemon_token.ts';
import type { AppDeps } from '@fuzdev/fuz_app/auth/deps.ts';
import type { RpcAction } from '@fuzdev/fuz_app/actions/action_types.ts';
import { create_audit_emitter } from '@fuzdev/fuz_app/auth/audit_emitter.ts';
import { create_audit_log_config } from '@fuzdev/fuz_app/auth/audit_log_schema.ts';
import { cell_audit_events } from '@fuzdev/fuz_app/auth/cell_audit_events.ts';
import type { RuntimeDeps } from '@fuzdev/fuz_app/runtime/deps.ts';

import { ServerEnv } from './env/schema.ts';
import { FUZ_FORGE_SESSION_COOKIE_NAME } from './routes/account.ts';
import { fuz_forge_own_migration_namespaces } from './db/fuz_forge_schema.ts';
import {
	create_fuz_forge_app_route_specs,
	build_rpc_endpoint_specs,
	build_ws_endpoint_specs
} from './routes/fuz_forge_route_specs.ts';
import { VERSION } from '../fuz_forge/build_info.ts';
import type { SpawnStreaming, SpawnCollect } from './subprocess.ts';
import {
	resolve_server_config,
	create_ws_messaging,
	create_fact_store,
	create_testing_wiring,
	generic_body_cap_middleware,
	FUZ_FORGE_ORIGIN_CARVE_OUTS,
	type FinalRpcActionsFactory
} from './app_assembly.ts';

/** What the runtime supplies to `create_app`. */
export interface ServerDeps {
	runtime: RuntimeDeps;
	serve_static: ServeStaticFactory;
	/**
	 * The TCP peer's address, `undefined` when the runtime has none. Never answer from a
	 * forwarded header: the `/internal/*` callbacks admit only a loopback peer by it.
	 */
	get_connection_ip: (c: Context) => string | undefined;
	/**
	 * The runtime's Hono WebSocket upgrade helper, which `/api/ws` is mounted with. On
	 * Node, `serve()` must also be given the `ws` server that upgrades the sockets.
	 */
	upgrade_websocket: UpgradeWebSocket;
	/**
	 * Streaming subprocess primitive, for git push and fetch. Omitted, a git request that
	 * passes auth answers 503.
	 */
	spawn_streaming?: SpawnStreaming;
	/**
	 * Buffered subprocess primitive, for the repo actions that run git
	 * (`FuzForgeRoutesDeps.spawn_collect`). Omitted, they answer 503.
	 */
	spawn_collect?: SpawnCollect;
	/**
	 * Test-only assembly seams, **never set in production**. They swap in a fast password
	 * hasher, write a daemon-token file, add the `_testing_*` actions, await each
	 * response's pending effects, and turn every rate limiter off unless its env gate turns
	 * it on (`resolve_testing_login_rate_limiter_mode`,
	 * `resolve_testing_action_rate_limiters`).
	 */
	testing?: ServerTestingOptions;
}

/** The test-only seams of `ServerDeps.testing`. */
export interface ServerTestingOptions {
	/** A fast password hasher, so a test's bootstrap and login don't pay for Argon2. */
	password: PasswordHashDeps;
	/**
	 * Where to write the keeper's daemon token. The test harness reads it to call
	 * `_testing_reset`, which admits no other credential.
	 */
	daemon_token_path: string;
	/** Builds the `_testing_*` RPC actions, once the backend they close over exists. */
	extra_rpc_actions_factory: (
		deps: AppDeps,
		options: {
			daemon_token_state: DaemonTokenState | null;
			session_cookie_name: string;
		}
	) => ReadonlyArray<RpcAction>;
	/**
	 * Builds the test actions that report on the assembled mount, appended to it last. Twin
	 * of the Rust `RunAppOptions.final_action_specs_factory`.
	 */
	final_rpc_actions_factory: FinalRpcActionsFactory;
}

/** The assembled server. */
export interface ServerApp {
	app: Hono;
	env: ServerEnv;
	/** The server's database, which `close` closes. */
	db: Db;
	/** The attack surface, generated from the mounted specs. */
	surface: AppSurface;
	/**
	 * Shut the app down: stop the orphan-temp sweep, remove the test mode's daemon-token
	 * file, then close the app server, which ends every WebSocket and audit stream, waits
	 * for work in flight up to its drain bound, and closes the database.
	 *
	 * Stop the listener from accepting before calling this, but wait for the listener to
	 * drain only afterward, since open sockets hold that drain.
	 *
	 * It resolves what the drain gave up on, every count `0` when it finished everything
	 * (`shutdown_gave_up` tells them apart). It rejects when the token file can't be
	 * removed, after closing the app server all the same, or when the app server's close
	 * fails. Calling it again is safe.
	 */
	close: () => Promise<ShutdownDrainGivenUp>;
}

/**
 * Create the server's app: connect and migrate the database, prepare the fact store, and
 * mount every route. The caller serves the app and handles signals.
 *
 * The env is validated first (`resolve_server_config`), so an invalid one throws or exits
 * the process before the database is touched.
 */
export const create_app = async (deps: ServerDeps): Promise<ServerApp> => {
	const {
		runtime,
		serve_static,
		get_connection_ip,
		upgrade_websocket,
		spawn_streaming,
		spawn_collect,
		testing
	} = deps;
	const password = testing?.password ?? argon2_password_deps;

	const { env, keyring, allowed_origins, allow_origin_wildcards, bootstrap_options } =
		resolve_server_config(runtime);

	const server_log = new Logger('server');
	const started_at = Date.now();

	const { connection_registry, broadcast_api } = create_ws_messaging(server_log);

	// Pre-init backend: runs the whole migration chain, returns deps with db.
	const backend = await create_app_backend({
		database_url: env.DATABASE_URL,
		keyring,
		password,
		log: server_log,
		// after auth, which the backend runs first
		migration_namespaces: fuz_forge_own_migration_namespaces,
		// the pool checkout bounds — a failed checkout answers 503, audit pool
		// writes wait longer (inert on a `memory://` / `file://` database)
		db_checkout_timeout_ms: env.FUZ_DB_CHECKOUT_TIMEOUT_MS,
		db_audit_checkout_timeout_ms: env.FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS,
		// Register the cell-domain audit events so the mounted cell handlers'
		// `deps.audit.emit(...)` calls validate against a known event type.
		audit_factory: ({ db, log }) =>
			create_audit_emitter({
				db,
				log,
				audit_log_config: create_audit_log_config({ extra_events: cell_audit_events })
			})
	});

	const { fact_store, fact_store_path, upload_semaphore, stop_sweep } = await create_fact_store(
		runtime,
		env,
		backend.deps,
		server_log
	);

	const fuz_forge_route_deps = {
		runtime,
		query_deps: backend.deps,
		spawn_collect,
		seed_from_allow_private_hosts: env.FUZ_FORGE_SEED_FROM_ALLOW_PRIVATE_HOSTS,
		log: backend.deps.log
	};

	const {
		rate_limiters,
		daemon_token_state,
		extra_rpc_actions,
		final_rpc_actions_factory,
		action_ip_rate_limiter,
		action_account_rate_limiter,
		action_mutation_rate_limiter,
		await_pending_effects,
		stop: stop_testing
	} = await create_testing_wiring(testing, runtime, backend.deps);

	const {
		app,
		surface_spec,
		close: close_app_server
	} = await create_app_server({
		backend,
		audit_log_sse: true,
		// Schedule the spine's auth cleanup beside the server — a pass at
		// assembly, then one per interval: expired sessions deleted and the
		// sockets and audit streams they opened closed through
		// `backend.deps.connection_closer`, expired role-grant offers audited
		// once, audit rows past their outcome's retention deleted.
		// `close_app_server` stops the schedule and waits for a pass in
		// progress within its drain bound, before it closes the pool. On in
		// every posture, the test binary included, as the Rust twin's `run_app`
		// schedules `fuz_auth::AuthCleanup` (the router's serve duties) for
		// `fuzfd` and `testing_fuzfd` alike.
		auth_cleanup: {
			every_ms: DEFAULT_AUTH_CLEANUP_INTERVAL_MS,
			audit_retention: default_audit_retention
		},
		session_cookie_name: FUZ_FORGE_SESSION_COOKIE_NAME,
		allowed_origins,
		// the operator's `FUZ_ALLOW_ORIGIN_WILDCARDS` — without it a wildcard entry refuses to boot
		allow_origin_wildcards,
		// every path is origin-checked but `/internal/*`, as on the Rust stack
		origin_carve_outs: [...FUZ_FORGE_ORIGIN_CARVE_OUTS],
		// off: `generic_body_cap_middleware`, below, caps every path but the file store and git
		max_body_size: null,
		proxy: {
			trusted_proxies: ['127.0.0.1', '::1'],
			get_connection_ip
		},
		rate_limiters,
		// `undefined` in production — the spine defaults under `'enforced'`
		action_ip_rate_limiter,
		action_account_rate_limiter,
		action_mutation_rate_limiter,
		daemon_token_state,
		// Await fire-and-forget effects before each HTTP response returns so a
		// mutation's audit emits are durable by response time. Test mode only.
		// WS replies don't wait on it — a socket message's effects flush after
		// its reply — so the barrier for those is `_testing_drain_effects`
		// awaiting every request's effect flush and the audit emitter's
		// in-flight writes.
		await_pending_effects,
		bootstrap: bootstrap_options,
		transform_middleware: (api_middleware) => [
			// first, so that the cap answers before the origin check and auth
			generic_body_cap_middleware(),
			...api_middleware
		],
		create_route_specs: (ctx) =>
			create_fuz_forge_app_route_specs(ctx, {
				audit_sse: require_audit_sse(ctx),
				fuz_forge: fuz_forge_route_deps,
				files: {
					query_deps: backend.deps,
					max_upload_bytes: env.FUZ_FORGE_FILE_STORE_MAX_BYTES,
					fact_store,
					disk_root: fact_store_path,
					free_space_margin_bytes: env.FUZ_FORGE_FILE_STORE_FREE_SPACE_MARGIN_BYTES,
					upload_semaphore,
					log: server_log
				},
				repo_git: {
					runtime,
					query_deps: backend.deps,
					spawn_streaming,
					log: server_log
				},
				repo_internal: {
					query_deps: backend.deps,
					broadcast: broadcast_api,
					log: server_log
				},
				version: VERSION,
				get_uptime_ms: () => Date.now() - started_at,
				// The fact-serving routes stream external facts from the same disk
				// root the file store's `PgFactStore` writes into.
				facts_dir: fact_store_path
			}),
		rpc_endpoints: (ctx) =>
			build_rpc_endpoint_specs(ctx, {
				fuz_forge_deps: fuz_forge_route_deps,
				extra_actions: extra_rpc_actions,
				final_actions_factory: final_rpc_actions_factory
			}),
		// Mounted ahead of `post_route_middleware` and static serving, with the
		// server's action rate limiters (one budget per caller across both
		// transports) and `allowed_origins`, serving the `/api/rpc` action set
		// above — the testing server's extras included, matching the Rust
		// backend's single registry. `create_app_server` adds `connection_registry` to
		// `backend.deps.connection_closer` — so a revocation over HTTP RPC, REST,
		// or the socket itself closes the sockets opened here once its
		// transaction commits — and registers its revocation guard on that
		// closer, which repeats that close when the audit row is announced
		// (covering a revocation emitted by code holding no closer). Twin of the
		// Rust `fuz_auth::register_revocation_guard`.
		ws_endpoints: build_ws_endpoint_specs(connection_registry),
		upgrade_websocket,
		env_schema: ServerEnv,
		env_values: env,
		static_serving: { serve_static, spa_fallback: '/200.html' },
		on_effect_error: (error, ctx) => {
			console.error(`[server] Pending effect failed (${ctx.method} ${ctx.path}):`, error);
		}
	});

	console.log(`[server] Database initialized (${backend.db_type}: ${backend.db_name})`);

	const close = async (): Promise<ShutdownDrainGivenUp> => {
		// ends the sweep schedule and waits for a pass in progress
		await stop_sweep();
		// a failed test-wiring stop (the daemon-token file not removed) still
		// closes the app server, then rejects with what failed
		let stop_failure: { error: unknown } | null = null;
		try {
			await stop_testing();
		} catch (error) {
			stop_failure = { error };
		}
		if (!stop_failure) return close_app_server();
		try {
			await close_app_server();
		} catch (close_error) {
			throw new AggregateError(
				[stop_failure.error, close_error],
				'server close: the test wiring stop and the app server close both failed'
			);
		}
		throw stop_failure.error;
	};

	return { app, env, db: backend.deps.db, surface: surface_spec.surface, close };
};
