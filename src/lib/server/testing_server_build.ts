/**
 * Builds the app that the TS cross-process test binaries serve. It is the production
 * `create_app` with the test seams wired in, since a stand-in could drift from the wire shapes
 * the cross-backend suites compare.
 *
 * Never ships in a release: it imports fuz_app's `testing/` modules, which throw outside a
 * development build.
 *
 * @module
 */

import { dirname, join } from 'node:path';
import type { Context } from 'hono';
import type { UpgradeWebSocket } from 'hono/ws';
import type { ServeStaticFactory } from '@fuzdev/fuz_app/server/static.ts';
import type { RuntimeDeps } from '@fuzdev/fuz_app/runtime/deps.ts';
import { stub_password_deps } from '@fuzdev/fuz_app/testing/app_server.ts';
import type { BuiltTestingApp } from '@fuzdev/fuz_app/testing/cross_backend/testing_server_core.ts';

import { load_env } from './env/load.ts';
import { create_app } from './server.ts';
import type { SpawnCollect, SpawnStreaming } from './subprocess.ts';
import {
	create_fuz_forge_testing_final_rpc_actions,
	create_fuz_forge_testing_rpc_actions
} from './testing_rpc_actions.ts';

export interface ResolvedFuzForgeTestingConfig {
	host: string;
	port: number;
	/**
	 * The file the server writes its daemon token to,
	 * `{FUZ_FORGE_DAEMON_TOKEN_DIR}/run/daemon_token`, where fuz_app's test harness reads it.
	 */
	daemon_token_path: string;
}

/**
 * The env var naming the directory the harness gives this backend. The Rust test binary reads
 * it too.
 */
export const FUZ_FORGE_DAEMON_TOKEN_DIR_ENV = 'FUZ_FORGE_DAEMON_TOKEN_DIR';

/**
 * Reads the bind address and the daemon-token path from the env.
 *
 * @throws Error if `FUZ_FORGE_DAEMON_TOKEN_DIR` is unset or empty, or `load_env` refuses the
 * env
 */
export const resolve_fuz_forge_testing_config = (
	runtime: RuntimeDeps
): ResolvedFuzForgeTestingConfig => {
	const env = load_env(runtime);
	const daemon_token_dir = runtime.env_get(FUZ_FORGE_DAEMON_TOKEN_DIR_ENV);
	if (!daemon_token_dir) {
		throw new Error(
			`testing server requires ${FUZ_FORGE_DAEMON_TOKEN_DIR_ENV} (the harness backend root; ` +
				'`{root}/run/daemon_token` is where the cross-process harness reads the keeper token)'
		);
	}
	return {
		host: env.HOST,
		port: env.PORT,
		daemon_token_path: join(daemon_token_dir, 'run', 'daemon_token')
	};
};

export interface BuildFuzForgeTestingAppOptions {
	runtime: RuntimeDeps;
	/** Runtime-specific static middleware factory (e.g. `serveStatic` from `@hono/node-server`). */
	serve_static: ServeStaticFactory;
	/** Extract the raw TCP connection IP from a Hono context (adapter-specific). */
	get_connection_ip: (c: Context) => string | undefined;
	daemon_token_path: string;
	spawn_streaming: SpawnStreaming;
	spawn_collect: SpawnCollect;
	/**
	 * The runtime's WS upgrade helper, from the harness's `prepare_websocket`, which sets up the
	 * socket server that `serve` uses. `create_app` mounts `/api/ws` over it.
	 */
	upgrade_websocket: UpgradeWebSocket;
}

/** Builds the production app with the test seams wired in. It serves no static files. */
export const build_fuz_forge_testing_app = async (
	options: BuildFuzForgeTestingAppOptions
): Promise<BuiltTestingApp> => {
	const {
		runtime,
		serve_static,
		get_connection_ip,
		daemon_token_path,
		spawn_streaming,
		spawn_collect,
		upgrade_websocket
	} = options;

	// serve no static files — `create_app` serves the cwd's SvelteKit `build/`
	// with a `200.html` fallback, so a stale gitignored build would turn unrouted
	// paths into 200s; rooted at a dir nothing creates (`{root}/static`, beside
	// `{root}/run/daemon_token`), both lookups miss and every unrouted path falls
	// through to Hono's default 404, as on the Rust backend (no static serving)
	const static_root = join(dirname(dirname(daemon_token_path)), 'static');
	const serve_no_static: ServeStaticFactory = (static_options) =>
		serve_static({ ...static_options, root: static_root });

	const server_app = await create_app({
		runtime,
		serve_static: serve_no_static,
		get_connection_ip,
		spawn_streaming,
		spawn_collect,
		upgrade_websocket,
		testing: {
			password: stub_password_deps,
			daemon_token_path,
			extra_rpc_actions_factory: (deps, { daemon_token_state, session_cookie_name }) => {
				if (!daemon_token_state) {
					throw new Error(
						'testing server requires the daemon-token file (it provides keeper credentials for _testing_reset)'
					);
				}
				// one list for both mounts (HTTP RPC + WS), and the one the cross
				// suites resolve off-surface methods from (`testing_rpc_actions.ts`)
				return create_fuz_forge_testing_rpc_actions(deps, {
					daemon_token_state,
					session_cookie_name
				});
			},
			// last-position: `_testing_action_manifest` dumps the live method set,
			// so it is built from the assembled list
			final_rpc_actions_factory: create_fuz_forge_testing_final_rpc_actions
		}
	});

	return { app: server_app.app, close: server_app.close };
};
