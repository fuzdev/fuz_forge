/**
 * The `_testing_*` RPC actions that the cross-process test binaries mount beside the forge's
 * own. The binaries and the cross-backend suites read one list, so the suites can't expect an
 * action the binary lacks. The Rust test binary registers the same set, in
 * `crates/testing_fuz_forge_server/src/main.rs`.
 *
 * Never ships in a release: it imports fuz_app's `testing/` modules, which throw outside a
 * development build.
 *
 * @module
 */

import {
	boolean,
	integer,
	max_value,
	min_value,
	number,
	object,
	pipe
} from '@fuzdev/fuz_schema/schema.ts';
import type { AppDeps } from '@fuzdev/fuz_app/auth/deps.ts';
import type { DaemonTokenState } from '@fuzdev/fuz_app/auth/daemon_token.ts';
import {
	create_testing_action_manifest_action,
	create_testing_actions,
	create_testing_shorten_credential_expiry_action
} from '@fuzdev/fuz_app/testing/cross_backend/testing_reset_actions.ts';
import { create_testing_origin_check_action } from '@fuzdev/fuz_app/testing/cross_backend/testing_origin_check.ts';
import { create_testing_credential_read_action } from '@fuzdev/fuz_app/testing/cross_backend/testing_credential_read.ts';
import { rpc_action, type RpcAction } from '@fuzdev/fuz_app/actions/action_types.ts';
import type { RequestResponseActionSpec } from '@fuzdev/fuz_app/actions/action_spec.ts';

import { fuz_forge_domain_truncate_tables } from './db/fuz_forge_schema.ts';
import type { FinalRpcActionsFactory } from './app_assembly.ts';

/**
 * Parks until the request's `ctx.signal` aborts or `timeout_ms` elapses, and reports which.
 * A `cancel` notification gets no reply, so this is how a test sees from the wire whether one
 * reached the handler.
 *
 * It isn't gated on the daemon token as the rest of the `_testing_*` family is. The WS
 * transport it exists to exercise authenticates its upgrade with a session cookie and can't
 * send that token. It reads and writes nothing, so any account may call it.
 *
 * Twin of `create_testing_await_signal_action_spec` in
 * `crates/testing_fuz_forge_server/src/main.rs`.
 */
const testing_await_signal_action_spec = {
	method: '_testing_await_signal',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: object({
		timeout_ms: pipe(number, integer, min_value(1), max_value(60_000))
	}),
	output: object({ cancelled: boolean }),
	async: true,
	description:
		"Test seam: awaits the request's abort signal against a timeout and reports whether the signal fired. Makes a client `cancel` notification's effect observable on the wire."
} satisfies RequestResponseActionSpec;

/** Resolves to `true` when `signal` aborts, or `false` once `timeout_ms` elapses first. */
const await_abort_signal = (signal: AbortSignal, timeout_ms: number): Promise<boolean> =>
	new Promise((resolve) => {
		if (signal.aborted) {
			resolve(true);
			return;
		}
		const on_abort = (): void => {
			clearTimeout(timer);
			resolve(true);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', on_abort);
			resolve(false);
		}, timeout_ms);
		signal.addEventListener('abort', on_abort, { once: true });
	});

export interface FuzForgeTestingRpcActionsOptions {
	/**
	 * The daemon-token state the daemon-token middleware reads —
	 * `_testing_reset` points it at the freshly seeded keeper.
	 */
	daemon_token_state: DaemonTokenState;
	/** The session cookie name `create_app_server` was wired with. */
	session_cookie_name: string;
}

/**
 * The actions both mounts carry, HTTP RPC and `/api/ws`, apart from the manifest that
 * `create_fuz_forge_testing_final_rpc_actions` adds.
 */
export const create_fuz_forge_testing_rpc_actions = (
	deps: AppDeps,
	options: FuzForgeTestingRpcActionsOptions
): Array<RpcAction> => [
	...create_testing_actions(deps, {
		daemon_token_state: options.daemon_token_state,
		// Use the passed transactional `db` (the same connection the auth wipe
		// ran on) — a separately-pooled connection deadlocks against the open
		// `_testing_reset` transaction.
		reset_state: async (db) => {
			await db.query(
				`TRUNCATE ${fuz_forge_domain_truncate_tables.join(', ')} RESTART IDENTITY CASCADE`
			);
		}
	}),
	// `_testing_origin_check` — the origin allowlist conformance probe the
	// shared backdoor suite drives; standalone upstream rather than in the
	// bundle. Twin of `fuz_testing`'s `create_testing_origin_check_action_spec`.
	create_testing_origin_check_action(),
	// `_testing_credential_read` — read the session cookie, the bearer token and
	// the daemon token out of a list of header lines, so the credential
	// conformance table runs row by row against this server's header grammar;
	// standalone upstream too. Twin of `fuz_testing`'s
	// `create_testing_credential_read_action_spec`.
	create_testing_credential_read_action({
		keyring: deps.keyring,
		session_cookie_name: options.session_cookie_name
	}),
	// `_testing_shorten_credential_expiry` — pull an account's session and
	// token expiry in, for the credential-deadline close; also standalone
	// upstream. Twin of `fuz_testing`'s
	// `create_testing_shorten_credential_expiry_action_spec`.
	create_testing_shorten_credential_expiry_action(),
	rpc_action(testing_await_signal_action_spec, async ({ timeout_ms }, ctx) => ({
		cancelled: await await_abort_signal(ctx.signal, timeout_ms)
	}))
];

/**
 * Builds `_testing_action_manifest`, which lists the methods of the mount it is given.
 * `build_rpc_endpoint_specs` calls this last, and `/api/ws` serves the same list. Twin of the
 * `final_action_specs_factory` that the Rust test binary passes.
 */
export const create_fuz_forge_testing_final_rpc_actions: FinalRpcActionsFactory = (mounted) => [
	create_testing_action_manifest_action(mounted)
];
