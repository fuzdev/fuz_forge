import {
	DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
	shutdown_gave_up,
	type ShutdownDrainGivenUp
} from '@fuzdev/fuz_app/server/shutdown_drain.ts';

/**
 * How long a shutdown may run before the process exits `1` regardless. It is a backstop for
 * what the app server's drain bound doesn't cover, such as a sweep pass that never ends or
 * a pool close waiting on a checked-out client.
 *
 * It must stay longer than that bound, which the forge leaves at
 * `DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS`. The bound starts only once the sweep has stopped, so
 * a backstop equal to it would fire first and cut off the log of what the drain gave up on.
 */
export const SHUTDOWN_TIMEOUT_MS = 2 * DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;

/** Options for `create_shutdown_handler`. */
export interface ShutdownHandlerOptions {
	/**
	 * Stop accepting new connections; resolves once the listener has drained.
	 * Called before `close` and not awaited first: live WebSockets hold the
	 * drain open until `close` ends them.
	 */
	stop_listening: () => Promise<void>;
	/** Close the app — `ServerApp.close`, resolving what its drain gave up on. */
	close: () => Promise<ShutdownDrainGivenUp>;
	/** Exit the process with `code`. */
	exit: (code: number) => void;
	/**
	 * Bound on the whole shutdown, in milliseconds.
	 * @default SHUTDOWN_TIMEOUT_MS
	 */
	timeout_ms?: number;
}

/**
 * Run `step` to its settled result, a synchronous throw included; never
 * rejects.
 */
const settle = async <T>(step: () => Promise<T>): Promise<PromiseSettledResult<T>> => {
	try {
		return { status: 'fulfilled', value: await step() };
	} catch (reason) {
		return { status: 'rejected', reason };
	}
};

/**
 * Create the handler a server entry binds to SIGINT and SIGTERM.
 *
 * The first signal starts `stop_listening` and `close` together, then exits `0` once both
 * finish. It exits `1` when either fails, when the drain gave up on work still running, or
 * after `timeout_ms`. A failed close or a give-up exits without waiting for the listener,
 * whose drain a given-up request would hold open.
 *
 * A second signal during the shutdown exits `1` at once.
 *
 * @returns the signal handler, which never rejects
 */
export const create_shutdown_handler = (options: ShutdownHandlerOptions): (() => Promise<void>) => {
	const { stop_listening, close, exit, timeout_ms = SHUTDOWN_TIMEOUT_MS } = options;
	let shutting_down = false;
	return async () => {
		if (shutting_down) {
			console.error('[server] second signal during shutdown — exiting now');
			exit(1);
			return;
		}
		shutting_down = true;
		console.log('[server] shutting down...');
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timed_out = new Promise<'timed_out'>((resolve) => {
			timer = setTimeout(() => resolve('timed_out'), timeout_ms);
		});
		// both started before either is awaited; `settle` turns a synchronous
		// throw into a rejection of that step alone
		const listening = settle(stop_listening);
		const closed = await Promise.race([settle(close), timed_out]);
		if (closed === 'timed_out') {
			console.error(`[server] shutdown timed out after ${timeout_ms} ms`);
			exit(1);
			return;
		}
		// a failed close or a give-up exits without the listener's drain, which a
		// request the drain gave up on still holds open
		if (closed.status === 'rejected' || shutdown_gave_up(closed.value)) {
			clearTimeout(timer);
			if (closed.status === 'rejected') {
				console.error('[server] shutdown failed:', closed.reason);
			}
			// otherwise `AppServer.close` has logged what it gave up on
			exit(1);
			return;
		}
		const listened = await Promise.race([listening, timed_out]);
		clearTimeout(timer);
		if (listened === 'timed_out') {
			console.error(`[server] shutdown timed out after ${timeout_ms} ms`);
			exit(1);
			return;
		}
		const failed = listened.status === 'rejected';
		if (failed) {
			console.error('[server] shutdown failed:', listened.reason);
		}
		exit(failed ? 1 : 0);
	};
};
