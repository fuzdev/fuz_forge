/**
 * Subprocess streaming + buffered primitives for the forge server.
 *
 * Two capabilities the forge routes depend on:
 * - `SpawnStreaming` bridges the git smart-HTTP body into
 *   `git http-backend` (used by `routes/git_cgi.ts`).
 * - `SpawnCollect` runs bounded `git` and `chmod` commands and buffers
 *   their output (used by `server/git/read.ts`'s read-only queries and by
 *   `fuz_forge/repo/storage.ts`, which runs the `git init --bare` /
 *   `git clone --bare` / `git config` / `git symbolic-ref` / `chmod`
 *   storage commands through it).
 *
 * Both share an env-isolation contract: the subprocess sees only
 * `options.env`, never the parent env. `spawn_streaming` and `spawn_collect`
 * implement them over `node:child_process`, which Bun implements too; the
 * routes take them injected, so tests substitute their own.
 *
 * Structural twin of the Rust backend's `crates/fuz_forge_server/src/subprocess.rs`,
 * kept in its own module on both backends. The data shapes and the two
 * functions carry the same names there — `SpawnStreamingHandle`,
 * `SpawnStreamingOptions`, `SpawnCollectResult`, `SpawnCollectOptions`,
 * `spawn_streaming`, `spawn_collect`. The capability types `SpawnStreaming` and
 * `SpawnCollect` are TS-only by design: the Rust side calls its free functions
 * directly instead of injecting them, so there is nothing on that side for the
 * two to name.
 *
 * @module
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';

import { concat_uint8 } from '../runtime/bytes.ts';

/**
 * Streaming subprocess handle used by the forge routes to bridge the
 * git smart-HTTP protocol into `git http-backend`.
 *
 * Web-stream-shaped: `spawn_streaming` adapts the child's Node streams via
 * `Readable.toWeb` / `Writable.toWeb`.
 *
 * The handle is intentionally narrow — `git http-backend` only needs
 * stdin/stdout/stderr streams, an exit status, and a kill switch.
 */
export interface SpawnStreamingHandle {
	stdin: WritableStream<Uint8Array>;
	stdout: ReadableStream<Uint8Array>;
	stderr: ReadableStream<Uint8Array>;
	status: Promise<{ code: number; success: boolean }>;
	kill: (signal?: string) => void;
}

export interface SpawnStreamingOptions {
	/**
	 * Explicit environment passed to the subprocess. Callers MUST supply
	 * exactly the variables the binary needs — server env is intentionally
	 * NOT inherited. For `git http-backend` this is the CGI-shaped set
	 * (`GIT_PROJECT_ROOT`, `PATH_INFO`, `REQUEST_METHOD`, …) plus `PATH`.
	 */
	env: Record<string, string>;
	cwd?: string;
}

/**
 * Streaming-subprocess capability. Spawns `cmd` with the given `args` and
 * returns a `SpawnStreamingHandle`; `spawn_streaming` implements it.
 */
export type SpawnStreaming = (
	cmd: string,
	args: ReadonlyArray<string>,
	options: SpawnStreamingOptions
) => SpawnStreamingHandle;

/**
 * Result of a buffered subprocess run — stdout/stderr collected to memory,
 * exit code surfaced as a number.
 *
 * Same env-isolation contract as `SpawnStreaming` — the subprocess only sees
 * `options.env`, never the parent env. Every caller runs a command whose
 * output is bounded and wants it as a single value rather than a stream;
 * `FuzForgeRoutesDeps.spawn_collect` in
 * `server/routes/fuz_forge_repo_cell.ts` names the set.
 */
export interface SpawnCollectResult {
	stdout: Uint8Array;
	stderr: Uint8Array;
	code: number;
	success: boolean;
}

export interface SpawnCollectOptions {
	/** Explicit subprocess env. Same posture as `SpawnStreamingOptions`. */
	env: Record<string, string>;
	cwd?: string;
	/** Optional cap on stdout/stderr bytes. Excess output kills the subprocess and rejects. */
	max_output_bytes?: number;
	/**
	 * Wall-clock limit on the run, from the spawn to the exit. Past it the
	 * subprocess and everything it started are killed and the run rejects with
	 * `SpawnTimeoutError`.
	 */
	timeout_ms: number;
}

/**
 * Buffered-subprocess capability. Spawns `cmd`, drains
 * stdout + stderr to memory, and resolves with the captured bytes and
 * exit code. No stdin — callers that need to pipe input use
 * `SpawnStreaming` instead.
 *
 * `spawn_collect` implements it.
 */
export type SpawnCollect = (
	cmd: string,
	args: ReadonlyArray<string>,
	options: SpawnCollectOptions
) => Promise<SpawnCollectResult>;

/**
 * Thrown by a `SpawnCollect` implementation when a subprocess exceeds its
 * `max_output_bytes` cap (the process is SIGKILL'd). A discriminant type — not
 * a message substring — so callers classify the cap-overflow outcome reliably;
 * the Rust backend models the same case as a typed `PayloadTooLarge`.
 */
export class SpawnOutputTooLargeError extends Error {
	constructor(label: string, cap: number) {
		super(`subprocess ${label} exceeded ${cap} bytes`);
		this.name = 'SpawnOutputTooLargeError';
	}
}

/** True when `err` is a `SpawnOutputTooLargeError` (a subprocess output-cap hit). */
export const is_output_too_large = (err: unknown): boolean =>
	err instanceof SpawnOutputTooLargeError;

/**
 * Thrown by a `SpawnCollect` implementation when a subprocess outlives its
 * `timeout_ms` (the process is SIGKILL'd). A discriminant type, as
 * `SpawnOutputTooLargeError` is; the Rust backend models the same case as a
 * typed `SubprocessTimedOut`.
 */
export class SpawnTimeoutError extends Error {
	constructor(timeout_ms: number) {
		super(`subprocess timed out after ${timeout_ms}ms`);
		this.name = 'SpawnTimeoutError';
	}
}

/** True when `err` is a `SpawnTimeoutError` (a subprocess wall-clock limit hit). */
export const is_spawn_timeout = (err: unknown): boolean => err instanceof SpawnTimeoutError;

/**
 * How long `spawn_collect` waits for a subprocess it has killed to be gone. A
 * killed process exits at once unless it is stuck in the kernel, which no signal
 * reaches, so the wait is bounded rather than trusted. Twin of `KILL_GRACE` in
 * `subprocess.rs`.
 */
const KILL_GRACE_MS = 1000;

/**
 * `SIGKILL` the process group `proc` leads (it is spawned `detached`), best
 * effort: one already gone is not an error. A live member keeps the group's id
 * from being reused; the Rust twin also holds the leader unreaped, which Node
 * doesn't let this do, so a run that outlives its whole group (its pipes held
 * by a process that left the group) is signalled by an id that could in
 * principle be another's.
 */
const kill_process_group = (proc: ChildProcess): void => {
	// `kill(2)` reads `-1` as every process it may signal.
	if (proc.pid === undefined || proc.pid <= 1) return;
	try {
		process.kill(-proc.pid, 'SIGKILL');
	} catch {
		// already gone
	}
};

/**
 * `SpawnCollect` over `node:child_process`. Buffers stdout/stderr to memory
 * until exit. No stdin — closed immediately so the subprocess doesn't block
 * waiting for input.
 *
 * `max_output_bytes` is enforced across each of stdout / stderr independently,
 * and `timeout_ms` over the whole run; exceeding any kills the subprocess and
 * rejects. The subprocess leads a process group of its own, and a kill takes the
 * whole group: `git clone` fetches through a `git-remote-https` child that would
 * otherwise outlive it.
 *
 * `env` is passed explicitly — `spawn` would otherwise inherit `process.env`,
 * which leaks server secrets.
 */
export const spawn_collect: SpawnCollect = (cmd, args, options) =>
	new Promise((resolve, reject) => {
		const proc = spawn(cmd, [...args], {
			cwd: options.cwd,
			env: options.env,
			stdio: ['ignore', 'pipe', 'pipe'],
			detached: true
		});

		const cap = options.max_output_bytes;
		const stdout_chunks: Array<Uint8Array> = [];
		const stderr_chunks: Array<Uint8Array> = [];
		let stdout_bytes = 0;
		let stderr_bytes = 0;
		let failure: Error | undefined;
		const timers: Array<ReturnType<typeof setTimeout>> = [];

		const clear_timers = (): void => {
			for (const timer of timers) clearTimeout(timer);
		};

		proc.on('error', (err) => {
			clear_timers();
			reject(failure ?? err);
		});

		// Out of file descriptors, node leaves the streams unset and emits `error`.
		if (!(proc.stdout as typeof proc.stdout | undefined) || !proc.stderr) return;

		// The rejection waits for `close`, so the caller can clean up what the
		// group was writing: the pipes close once the last process holding one
		// exits. A process that left the group can hold one past the kill, which
		// is the other thing the grace bounds.
		const fail = (err: Error): void => {
			if (failure) return;
			failure = err;
			kill_process_group(proc);
			timers.push(
				setTimeout(() => {
					proc.stdout.destroy();
					proc.stderr.destroy();
					proc.unref();
					reject(err);
				}, KILL_GRACE_MS)
			);
		};

		timers.push(
			setTimeout(() => fail(new SpawnTimeoutError(options.timeout_ms)), options.timeout_ms)
		);

		const collect =
			(
				chunks: Array<Uint8Array>,
				get_bytes: () => number,
				add_bytes: (n: number) => void,
				label: string
			) =>
			(chunk: Uint8Array) => {
				if (failure) return;
				add_bytes(chunk.length);
				chunks.push(chunk);
				if (cap !== undefined && get_bytes() > cap) {
					fail(new SpawnOutputTooLargeError(label, cap));
				}
			};

		proc.stdout.on(
			'data',
			collect(
				stdout_chunks,
				() => stdout_bytes,
				(n) => {
					stdout_bytes += n;
				},
				'stdout'
			)
		);
		proc.stderr.on(
			'data',
			collect(
				stderr_chunks,
				() => stderr_bytes,
				(n) => {
					stderr_bytes += n;
				},
				'stderr'
			)
		);

		proc.on('close', (code, signal) => {
			clear_timers();
			if (failure) {
				reject(failure);
				return;
			}
			const resolved_code = code ?? (signal ? 128 : 1);
			resolve({
				stdout: concat_uint8(stdout_chunks),
				stderr: concat_uint8(stderr_chunks),
				code: resolved_code,
				success: resolved_code === 0
			});
		});
	});

/**
 * Wrap `spawn_collect` so every run it starts ends within `budget_ms` of this
 * call: each run's `timeout_ms` is cut to what is left. The Rust twin passes a
 * `deadline` down instead, its subprocess functions not being injected.
 */
export const spawn_collect_within = (
	spawn_collect: SpawnCollect,
	budget_ms: number
): SpawnCollect => {
	const deadline = performance.now() + budget_ms;
	return (cmd, args, options) =>
		spawn_collect(cmd, args, {
			...options,
			timeout_ms: Math.max(0, Math.min(options.timeout_ms, Math.ceil(deadline - performance.now())))
		});
};

/**
 * `SpawnStreaming` over `node:child_process`. `spawn` returns Node-shaped
 * streams; `Readable.toWeb` / `Writable.toWeb` adapt them to the handle's web
 * streams.
 *
 * `env` is passed explicitly, as in `spawn_collect`.
 */
export const spawn_streaming: SpawnStreaming = (cmd, args, options) => {
	const proc = spawn(cmd, [...args], {
		cwd: options.cwd,
		env: options.env,
		stdio: ['pipe', 'pipe', 'pipe']
	});

	const status: Promise<{ code: number; success: boolean }> = new Promise((resolve) => {
		proc.on('exit', (code, signal) => {
			// `code` is null when the process was killed by a signal; map to
			// a non-zero sentinel so callers see `success: false` in either
			// failure mode.
			const resolved_code = code ?? (signal ? 128 : 1);
			resolve({ code: resolved_code, success: resolved_code === 0 });
		});
	});

	return {
		stdin: Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
		stdout: Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>,
		stderr: Readable.toWeb(proc.stderr) as ReadableStream<Uint8Array>,
		status,
		kill: (signal?: string) => {
			proc.kill((signal as NodeJS.Signals | undefined) ?? 'SIGTERM');
		}
	};
};
