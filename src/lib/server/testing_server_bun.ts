/**
 * The Bun entry of the TS cross-process test binary, for timing the backend under JSC beside
 * Node's V8. Twin of `server/testing_server_node.ts`, which binds the Node runtime.
 *
 * Spawned as `bun run src/lib/server/testing_server_bun.ts`, with the env a test backend's
 * config supplies.
 *
 * Never ships in a release: it imports fuz_app's `testing/` modules, which throw outside a
 * development build.
 *
 * @module
 */

import { serveStatic } from '@hono/bun';
import process from 'node:process';
import { configure_log_from_env } from '@fuzdev/fuz_util/log.ts';
import { start_testing_server } from '@fuzdev/fuz_app/testing/cross_backend/testing_server_core.ts';
import { create_bun_testing_adapter } from '@fuzdev/fuz_app/testing/cross_backend/testing_server_bun.ts';

import {
	build_fuz_forge_testing_app,
	resolve_fuz_forge_testing_config
} from './testing_server_build.ts';
import { spawn_collect, spawn_streaming } from './subprocess.ts';

const DAEMON_NAME = 'fuz_forge_ts_bun';

const start = async (): Promise<void> => {
	// the harness's `PUBLIC_LOG_LEVEL` (`TS_BACKEND_LOG_LEVEL`) sets every `Logger` the binary builds
	configure_log_from_env(process.env, {
		get stdout() {
			return process.stdout.isTTY;
		},
		get stderr() {
			return process.stderr.isTTY;
		}
	});
	const adapter = create_bun_testing_adapter();
	const { host, port, daemon_token_path } = resolve_fuz_forge_testing_config(adapter.runtime);
	await start_testing_server({
		adapter,
		daemon_name: DAEMON_NAME,
		host,
		port,
		build_app: (context) =>
			build_fuz_forge_testing_app({
				runtime: adapter.runtime,
				serve_static: serveStatic,
				get_connection_ip: adapter.get_connection_ip,
				daemon_token_path,
				spawn_streaming,
				spawn_collect,
				// mounts `/api/ws`, as the Node binary does, so the
				// spawned app is the same on every runtime
				upgrade_websocket: context.prepare_websocket()
			})
	});
};

start().catch((error: unknown) => {
	console.error('[testing_server] Failed to start:', error);
	process.exit(1);
});
