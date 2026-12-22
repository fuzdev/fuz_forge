/**
 * The setup stages of `create_app` (`server/server.ts`): the configuration, the WebSocket
 * messaging, the fact store and the test wiring, with the body cap and the origin
 * carve-outs.
 *
 * @module
 */

import { Logger } from '@fuzdev/fuz_util/log.ts';
import { AsyncSemaphore } from '@fuzdev/fuz_util/async.ts';
import { parse } from '@fuzdev/fuz_schema/schema.ts';
import { validate_server_env } from '@fuzdev/fuz_app/server/env.ts';
import { EnvStringbool } from '@fuzdev/fuz_app/env/env_schemas.ts';
import type { BootstrapServerOptions } from '@fuzdev/fuz_app/server/app_server.ts';
import { create_file_bootstrap_token_store } from '@fuzdev/fuz_app/auth/bootstrap_token_store.ts';
import {
	default_action_account_rate_limit,
	default_action_ip_rate_limit,
	default_action_mutation_rate_limit,
	RateLimiter,
	type RateLimiterMode,
	type RateLimiterOptions
} from '@fuzdev/fuz_app/rate_limiter.ts';
import type { DaemonTokenState } from '@fuzdev/fuz_app/auth/daemon_token.ts';
import type { DaemonTokenFile } from '@fuzdev/fuz_app/testing/daemon_token_file.ts';
import type { AppDeps } from '@fuzdev/fuz_app/auth/deps.ts';
import type { RpcAction } from '@fuzdev/fuz_app/actions/action_types.ts';
import { ConnectionRegistry } from '@fuzdev/fuz_app/actions/connection_registry.ts';
import type { EnvDeps, RuntimeDeps } from '@fuzdev/fuz_app/runtime/deps.ts';
import { PgFactStore } from '@fuzdev/fuz_app/db/fact_store.ts';
import { sweep_orphan_temps } from '@fuzdev/fuz_app/db/fact_disk_storage.ts';
import { start_periodic } from '@fuzdev/fuz_app/periodic.ts';
import { create_body_limit_middleware } from '@fuzdev/fuz_app/http/body_limit.ts';
import {
	REST_INVALID_CONTENT_LENGTH,
	REST_PAYLOAD_TOO_LARGE
} from '@fuzdev/fuz_app/http/error_schemas.ts';
import type { MiddlewareCarveOut, MiddlewareSpec } from '@fuzdev/fuz_app/http/middleware_spec.ts';

import { fuz_forge_home, resolve_tilde } from '../runtime/path.ts';
import type { ServerEnv } from './env/schema.ts';
import { load_env } from './env/load.ts';
import { FUZ_FORGE_SESSION_COOKIE_NAME } from './routes/account.ts';
import { create_backend_actions_api } from './backend_actions_api.ts';
import { GIT_SMART_HTTP_ROUTE_PATHS } from './routes/repo_git.ts';
// Type-only — `server.ts` imports the values back, so this edge is erased at
// runtime (no module cycle).
import type { ServerTestingOptions } from './server.ts';

/**
 * How often, start to start, the fact store's `.tmp/` is swept of files a hard crash left
 * mid-upload. Twin of the Rust `fuz_fact::ORPHAN_TEMP_SWEEP_INTERVAL`.
 */
const FACT_TMP_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The body cap of every path but the file store's and git's. It equals fuz_app's
 * `DEFAULT_BODY_LIMIT_BYTES`, which is also the Rust server's cap on the same paths.
 */
const GENERIC_BODY_CAP_BYTES = 1024 * 1024;

/**
 * The file-store routes' mount prefix, which must match the mount in
 * `server/routes/fuz_forge_route_specs.ts`.
 */
const FILE_STORE_PATH_PREFIX = '/api/fuz_forge/files';

/**
 * The git smart-HTTP paths. Exactly two segments come before the suffix, as in the Rust
 * router, which sends any other count to its capped fallback.
 */
const GIT_SMART_HTTP_PATH = /^\/[^/]+\/[^/]+\/(?:info\/refs|git-upload-pack|git-receive-pack)$/;

/**
 * Whether the generic body cap applies to `path`: to every path but the file store's and
 * git's, unrouted ones included. The file-store prefix with only a slash after it is
 * capped, as on the Rust server, which has no route there.
 */
const is_generic_body_cap_path = (path: string): boolean =>
	!(
		path === FILE_STORE_PATH_PREFIX ||
		(path.startsWith(`${FILE_STORE_PATH_PREFIX}/`) &&
			path.length > FILE_STORE_PATH_PREFIX.length + 1)
	) && !GIT_SMART_HTTP_PATH.test(path);

/**
 * The 1 MiB body cap over every path but the file store's, which streams and has a cap of
 * its own, and git's, where a pack routinely exceeds 1 MiB. It stands in for the cap
 * `create_app_server` puts on every path, which the forge turns off with
 * `max_body_size: null`.
 *
 * Mount it first, ahead of the origin check and auth, so that an over-cap body from a
 * refused origin answers 413 and not 403, as on the Rust server.
 *
 * The servers differ on a `Content-Length` repeated with the same value. Node's parser
 * refuses it with a 400 before the app sees the request, and the Rust server's parser
 * accepts it as one.
 */
export const generic_body_cap_middleware = (): MiddlewareSpec => {
	const body_limit = create_body_limit_middleware(GENERIC_BODY_CAP_BYTES);
	return {
		name: 'generic_body_cap',
		path: '*',
		errors: [REST_PAYLOAD_TOO_LARGE, REST_INVALID_CONTENT_LENGTH],
		// the surface's half of `is_generic_body_cap_path`: the file store and the
		// git routes answer neither error of the cap. The git templates also match
		// one- and three-segment slugs, which the runtime caps; those are refused
		// 401 (TS) or 404 (Rust) and never reach git.
		carve_outs: [
			{
				path: `${FILE_STORE_PATH_PREFIX}/*`,
				reason: 'the file store streams and caps its own uploads'
			},
			...GIT_SMART_HTTP_ROUTE_PATHS.map((path) => ({
				path,
				reason: 'git http-backend owns pack limits'
			}))
		],
		// the handler-owned groups (file store, git smart-HTTP) pass straight
		// through — they stream + cap in-handler
		handler: (c, next) => (is_generic_body_cap_path(c.req.path) ? body_limit(c, next) : next())
	};
};

/**
 * The paths fuz_app's origin check skips. The hook callbacks refuse any `Origin` or
 * `Referer` themselves, along with any peer that isn't loopback and any request without the
 * repo's secret. The Rust stack carves out the same group (`router/compose.rs`).
 */
export const FUZ_FORGE_ORIGIN_CARVE_OUTS: ReadonlyArray<MiddlewareCarveOut> = [
	{
		path: '/internal/*',
		reason: 'loopback-only hook callbacks; refuse any Origin/Referer in-handler'
	}
];

/** The validated (`ok: true`) branch of `validate_server_env`. */
type ValidatedServerEnv = Extract<ReturnType<typeof validate_server_env>, { ok: true }>;

/** Resolved, validated configuration the app factory needs before assembly. */
export interface ServerConfig {
	env: ServerEnv;
	keyring: ValidatedServerEnv['keyring'];
	allowed_origins: ValidatedServerEnv['allowed_origins'];
	/** `FUZ_ALLOW_ORIGIN_WILDCARDS=true` — admits a wildcard `allowed_origins` entry. */
	allow_origin_wildcards: ValidatedServerEnv['allow_origin_wildcards'];
	bootstrap_options: BootstrapServerOptions;
}

/**
 * Load and validate the server env, and derive from it what assembly needs. An invalid env
 * never boots: a value `ServerEnv` refuses throws, and cookie keys or allowed origins that
 * `validate_server_env` refuses exit the process with `1`.
 *
 * @throws EnvValidationError when the env doesn't match `ServerEnv`
 */
export const resolve_server_config = (runtime: RuntimeDeps): ServerConfig => {
	const env = load_env(runtime);

	const env_config = validate_server_env(env, runtime.env_get('HOME'));
	if (!env_config.ok) {
		console.error(`[server] ERROR: Invalid ${env_config.field}:`);
		for (const err of env_config.errors) console.error(`[server]   ${err}`);
		if (env_config.field === 'SECRET_FUZ_COOKIE_KEYS') {
			console.error('[server] Generate with: openssl rand -hex 32');
		}
		runtime.exit(1);
		throw new Error('unreachable'); // satisfy type checker after exit
	}
	const { keyring, allowed_origins, allow_origin_wildcards } = env_config;
	console.log('[server] Cookie signing keyring initialized');
	console.log(`[server] Origin verification enabled: ${allowed_origins.length} pattern(s)`);

	// The bootstrap token path, `~` already expanded by `validate_server_env`.
	// Conditionally construct `bootstrap` so an unset env var lands on `{mode: 'disabled'}`
	// — a conscious deployment decision rather than a permanently-403 route
	// in the surface.
	const { bootstrap_token_path } = env_config;
	const bootstrap_options: BootstrapServerOptions = bootstrap_token_path
		? {
				mode: 'live',
				token_store: create_file_bootstrap_token_store(runtime, bootstrap_token_path)
			}
		: { mode: 'disabled' };

	return { env, keyring, allowed_origins, allow_origin_wildcards, bootstrap_options };
};

/** The WebSocket connection registry and broadcast API. */
export interface WsMessaging {
	connection_registry: ConnectionRegistry;
	broadcast_api: ReturnType<typeof create_backend_actions_api>;
}

/**
 * Create the WebSocket connection registry and the broadcast API over it. The registry
 * comes before the server's assembly because the broadcast API and the `/api/ws` endpoint
 * must hold the same one (`build_ws_endpoint_specs`).
 */
export const create_ws_messaging = (log: Logger): WsMessaging => {
	const connection_registry = new ConnectionRegistry();
	const broadcast_api = create_backend_actions_api({ registry: connection_registry, log });
	return { connection_registry, broadcast_api };
};

/** The fact store, its disk root, the upload semaphore, and the sweep stopper. */
export interface FactStoreBundle {
	fact_store: PgFactStore;
	fact_store_path: string;
	upload_semaphore: AsyncSemaphore;
	/**
	 * Ends the orphan-temp sweep schedule and resolves once a pass in progress
	 * has finished; never rejects. Composed into the app's `close()`.
	 */
	stop_sweep: () => Promise<void>;
}

/**
 * Create the fact store and its disk root, the upload semaphore, and the orphan-temp sweep,
 * whose first pass starts here.
 *
 * The root is created here so that one that can't be fails the boot, not the first upload
 * that needs the disk. A root that exists but isn't writable still boots.
 */
export const create_fact_store = async (
	runtime: RuntimeDeps,
	env: ServerEnv,
	deps: AppDeps,
	log: Logger
): Promise<FactStoreBundle> => {
	const fact_store_path = env.FUZ_FORGE_FACT_STORE_PATH
		? resolve_tilde(env.FUZ_FORGE_FACT_STORE_PATH, runtime.env_get('HOME'))
		: `${fuz_forge_home(runtime)}/facts`;
	await runtime.mkdir(fact_store_path, { recursive: true });
	const fact_store = new PgFactStore({ deps, disk_root: fact_store_path, fs: runtime, log });
	console.log(`[server] Fact store disk root: ${fact_store_path}`);

	// Bound concurrent streaming uploads (a permit held across `put_stream`) so
	// excess uploads wait rather than racing to fill the disk — caps aggregate
	// in-flight temp churn on top of the per-request free-space preflight.
	const upload_semaphore = new AsyncSemaphore(env.FUZ_FORGE_FILE_STORE_MAX_CONCURRENT_UPLOADS);

	// Reap stale `.tmp/*` orphans left by a hard crash mid-stream — a pass at
	// boot, then one per interval. Mirrors the Rust `sweep_orphan_temps`.
	// Best-effort: the loop logs a failed pass at `warn` and retries on the next
	// interval, so a sweep failure never crashes the server, and its timer is
	// unref'd, so it never holds the process open.
	const orphan_sweep = start_periodic(
		'orphan-temp sweep',
		FACT_TMP_SWEEP_INTERVAL_MS,
		async () => {
			const removed = await sweep_orphan_temps(runtime, fact_store_path, { log });
			if (removed > 0) console.log(`[server] Swept ${removed} orphan fact temp file(s)`);
		},
		log
	);

	return {
		fact_store,
		fact_store_path,
		upload_semaphore,
		stop_sweep: orphan_sweep.stop
	};
};

/**
 * The env var that turns the auth rate limiters on in test mode.
 *
 * fuz_app owns this name and the two below. They are spelled again here because the modules
 * that export them throw on import outside a development environment.
 */
const LOGIN_RATE_LIMIT_ENABLED_ENV = 'FUZ_LOGIN_RATE_LIMIT_ENABLED';

/** The env var that turns the action rate limiters on in test mode. */
const ACTION_RATE_LIMIT_ENABLED_ENV = 'FUZ_ACTION_RATE_LIMIT_ENABLED';

/** The env var that replaces each action limiter's `max_attempts` in test mode. */
const ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV = 'FUZ_ACTION_RATE_LIMIT_MAX_ATTEMPTS';

/** `u32::MAX` — the largest cap the Rust test binary's `u32` parse accepts. */
const U32_MAX = 0xffff_ffff;

/**
 * Builds RPC actions from an assembled mount, to be appended to it.
 * `_testing_action_manifest` needs this because it reports the methods mounted, so it can
 * only be built after them.
 */
export type FinalRpcActionsFactory = (
	mounted: ReadonlyArray<RpcAction>
) => ReadonlyArray<RpcAction>;

/**
 * What the test mode changes in `create_app_server`, inert in production.
 *
 * Production passes no limiter of its own, so every rate limit is fuz_app's default, which
 * is what keeps them equal to the Rust server's. Passing a tuned limiter would break that
 * with `src/test/server/action_rate_limit_bounds.test.ts` still green, since the test
 * checks fuz_app's defaults and not what is passed.
 */
export interface TestingWiring {
	/** Daemon-token state for `create_app_server` (`undefined` in production). */
	daemon_token_state: DaemonTokenState | undefined;
	/** Injected `_testing_*` RPC actions (empty in production). */
	extra_rpc_actions: ReadonlyArray<RpcAction>;
	/** `ServerTestingOptions.final_rpc_actions_factory`, `null` in production. */
	final_rpc_actions_factory: FinalRpcActionsFactory | null;
	/**
	 * `'enforced'` in production. In test mode it decides only the auth limiters (login,
	 * signup and bootstrap), since the three action limiters are always passed there.
	 */
	rate_limiters: RateLimiterMode;
	/**
	 * `undefined` in production, which means fuz_app's default. In test mode `null` turns
	 * it off.
	 */
	action_ip_rate_limiter: RateLimiter | null | undefined;
	/** As `action_ip_rate_limiter`. */
	action_account_rate_limiter: RateLimiter | null | undefined;
	/** As `action_ip_rate_limiter`. */
	action_mutation_rate_limiter: RateLimiter | null | undefined;
	/** Whether `create_app_server` awaits pending effects per response (test-only). */
	await_pending_effects: boolean;
	/**
	 * Disposes the action limiters and removes the daemon-token file; a no-op in production.
	 * Composed into the app's `close()`.
	 */
	stop: () => Promise<void>;
}

/**
 * Read a test-mode limiter gate, `false` when unset. The Rust test binary accepts the same
 * values, so one setting means the same on both backends.
 *
 * @throws Error when the value isn't one `EnvStringbool` accepts, the empty string included
 */
const parse_testing_gate = (runtime: EnvDeps, name: string): boolean => {
	const raw = runtime.env_get(name);
	if (raw === undefined) return false;
	const parsed = parse(EnvStringbool, raw);
	if (!parsed.ok) {
		throw new Error(`${name}: expected a boolean, got ${JSON.stringify(raw)}`);
	}
	return parsed.value;
};

/**
 * The mode of the auth rate limiters (login, signup and bootstrap) in test mode:
 * `'enforced'` when `FUZ_LOGIN_RATE_LIMIT_ENABLED` is on, else `'disabled_for_testing'`, so
 * a suite can log in hundreds of times from one host. Twin of
 * `resolve_login_rate_limiter_mode` in the Rust `testing_fuz_forge_server`.
 *
 * @throws Error when the variable isn't a boolean
 */
export const resolve_testing_login_rate_limiter_mode = (runtime: EnvDeps): RateLimiterMode =>
	parse_testing_gate(runtime, LOGIN_RATE_LIMIT_ENABLED_ENV) ? 'enforced' : 'disabled_for_testing';

/** The action rate limiters of a test-mode server, each `null` when off. */
export interface TestingActionRateLimiters {
	action_ip_rate_limiter: RateLimiter | null;
	action_account_rate_limiter: RateLimiter | null;
	action_mutation_rate_limiter: RateLimiter | null;
}

/**
 * Parse the test-mode cap on action attempts, `undefined` when unset. It accepts what the
 * Rust test binary does: a positive `u32`, after a trim and at most one `+`.
 *
 * A cap set without the enable flag is refused, since it would throttle nothing and leave a
 * suite asserting a throttle that was never built.
 *
 * @throws Error on an invalid cap, or a cap without the flag
 */
const parse_action_rate_limit_max_attempts = (
	raw: string | undefined,
	enabled: boolean
): number | undefined => {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	const max_attempts = /^\+?[0-9]+$/.test(trimmed) ? Number(trimmed) : NaN;
	if (!(max_attempts > 0 && max_attempts <= U32_MAX)) {
		throw new Error(
			`${ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV}: expected a positive integer, got ${JSON.stringify(raw)}`
		);
	}
	if (!enabled) {
		throw new Error(
			`${ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV} is set but ${ACTION_RATE_LIMIT_ENABLED_ENV} is not`
		);
	}
	return max_attempts;
};

/**
 * The action rate limiters in test mode. They are all `null` unless
 * `FUZ_ACTION_RATE_LIMIT_ENABLED` is on, and then fuz_app's defaults, with each
 * `max_attempts` replaced by `FUZ_ACTION_RATE_LIMIT_MAX_ATTEMPTS` when that is set. The
 * caller disposes them. Twin of `resolve_action_rate_limits` in the Rust
 * `testing_fuz_forge_server`.
 *
 * @throws Error on a gate that isn't a boolean, an invalid cap, or a cap without the gate
 */
export const resolve_testing_action_rate_limiters = (
	runtime: EnvDeps
): TestingActionRateLimiters => {
	const enabled = parse_testing_gate(runtime, ACTION_RATE_LIMIT_ENABLED_ENV);
	const max_attempts = parse_action_rate_limit_max_attempts(
		runtime.env_get(ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV),
		enabled
	);
	if (!enabled) {
		return {
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null
		};
	}
	const with_cap = (defaults: RateLimiterOptions): RateLimiterOptions => ({
		...defaults,
		max_attempts: max_attempts ?? defaults.max_attempts
	});
	return {
		action_ip_rate_limiter: new RateLimiter(with_cap(default_action_ip_rate_limit)),
		action_account_rate_limiter: new RateLimiter(with_cap(default_action_account_rate_limit)),
		action_mutation_rate_limiter: new RateLimiter(with_cap(default_action_mutation_rate_limit))
	};
};

/**
 * Build the test-mode wiring, or the inert one when `testing` is absent, which reads no
 * test env var. In test mode it also writes the daemon-token file.
 *
 * The Rust backend keeps these seams in crates of their own (`testing_fuz_forge_server`,
 * `fuz_testing`), so the shapes aren't meant to match.
 *
 * @throws Error when a limiter gate or the cap doesn't parse
 */
export const create_testing_wiring = async (
	testing: ServerTestingOptions | undefined,
	runtime: RuntimeDeps,
	deps: AppDeps
): Promise<TestingWiring> => {
	if (!testing) {
		return {
			daemon_token_state: undefined,
			extra_rpc_actions: [],
			final_rpc_actions_factory: null,
			rate_limiters: 'enforced',
			action_ip_rate_limiter: undefined,
			action_account_rate_limiter: undefined,
			action_mutation_rate_limiter: undefined,
			await_pending_effects: false,
			stop: async () => {}
		};
	}

	// The env gates first, so a bad value throws before the token file is written.
	const rate_limiters = resolve_testing_login_rate_limiter_mode(runtime);
	const action_rate_limiters = resolve_testing_action_rate_limiters(runtime);
	// the injected limiters are this wiring's to dispose — `create_app_server`
	// disposes only the ones it builds
	const dispose_action_rate_limiters = (): void => {
		action_rate_limiters.action_ip_rate_limiter?.dispose();
		action_rate_limiters.action_account_rate_limiter?.dispose();
		action_rate_limiters.action_mutation_rate_limiter?.dispose();
	};

	// The daemon-token file — the `_testing_reset` action gates on the
	// daemon-token credential, and the cross-process harness reads the
	// token to authenticate the keeper channel. Its producer is in fuz_app's
	// `testing/`, behind the dev-env guard, so it is imported lazily here:
	// only the `testing` branch reaches it, keeping test-only modules off the
	// production path.
	let daemon_token_file: DaemonTokenFile;
	try {
		const { create_daemon_token_file } =
			await import('@fuzdev/fuz_app/testing/daemon_token_file.ts');
		// one static token for the whole run, as the Rust testing binary's: the
		// cross-process harness reads it once at spawn and caches it
		daemon_token_file = await create_daemon_token_file(
			runtime,
			{ db: deps.db },
			testing.daemon_token_path
		);
	} catch (error) {
		dispose_action_rate_limiters();
		throw error;
	}

	// Injected `_testing_*` actions, closing over the backend deps + daemon-token
	// state.
	const extra_rpc_actions = testing.extra_rpc_actions_factory(deps, {
		daemon_token_state: daemon_token_file.state,
		session_cookie_name: FUZ_FORGE_SESSION_COOKIE_NAME
	});

	return {
		daemon_token_state: daemon_token_file.state,
		extra_rpc_actions,
		final_rpc_actions_factory: testing.final_rpc_actions_factory,
		rate_limiters,
		...action_rate_limiters,
		await_pending_effects: true,
		stop: async () => {
			dispose_action_rate_limiters();
			await daemon_token_file.stop();
		}
	};
};
