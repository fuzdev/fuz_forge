/**
 * How the forge server runs `git` and `chmod`: `spawn_streaming` pipes a subprocess's
 * streams, for `git http-backend`, and `spawn_collect` buffers its output under a time
 * limit, for everything else.
 *
 * In both, the subprocess sees only `options.env` and never the server's own
 * environment, which holds its secrets. The routes take the two injected, as a
 * `SpawnStreaming` and a `SpawnCollect`.
 *
 * Twin of `crates/fuz_forge_server/src/subprocess.rs`, which injects nothing and so has
 * no counterpart to those two types.
 *
 * @module
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';

import { concat_uint8 } from '../runtime/bytes.ts';

/**
 * A running subprocess and its streams. Read both `stdout` and `stderr`: the subprocess
 * blocks once it fills one nobody reads.
 */
export interface SpawnStreamingHandle {
	stdin: WritableStream<Uint8Array>;
	stdout: ReadableStream<Uint8Array>;
	stderr: ReadableStream<Uint8Array>;
	/**
	 * Settles when the subprocess exits, though its output may not be read yet. `code`
	 * is 128 when a signal ended it.
	 */
	status: Promise<{ code: number; success: boolean }>;
	/** Signals the subprocess alone, with `SIGTERM` by default. What it started keeps running. */
	kill: (signal?: string) => void;
}

export interface SpawnStreamingOptions {
	/**
	 * The subprocess's whole environment. Nothing is inherited, `PATH` included, so
	 * pass every variable the command needs.
	 */
	env: Record<string, string>;
	cwd?: string;
}

/**
 * Starts a subprocess with all three of its streams piped, and no time limit. Throws when
 * `cmd` can't start. `spawn_streaming` implements it.
 */
export type SpawnStreaming = (
	cmd: string,
	args: ReadonlyArray<string>,
	options: SpawnStreamingOptions
) => SpawnStreamingHandle;

export interface SpawnCollectResult {
	stdout: Uint8Array;
	stderr: Uint8Array;
	/** The exit code, or 128 when a signal ended the subprocess. */
	code: number;
	success: boolean;
}

export interface SpawnCollectOptions {
	/**
	 * The subprocess's whole environment. Nothing is inherited, `PATH` included, so
	 * pass every variable the command needs.
	 */
	env: Record<string, string>;
	cwd?: string;
	/**
	 * Cap on each of stdout and stderr, in bytes. Past it the run is killed and rejects
	 * with `SpawnOutputTooLargeError`, which has the stdout read so far. No cap when omitted.
	 */
	max_output_bytes?: number;
	/**
	 * Wall-clock limit in milliseconds, from the spawn until the subprocess has exited
	 * and its output has closed, which something it left running can hold open. Past it
	 * the run is killed and rejects with `SpawnTimeoutError`.
	 */
	timeout_ms: number;
}

/**
 * Runs a subprocess to its end with no stdin, and resolves with its output. A non-zero
 * exit resolves too, with `success: false`. It rejects past a limit in its options, or
 * when `cmd` can't start. `spawn_collect` implements it.
 */
export type SpawnCollect = (
	cmd: string,
	args: ReadonlyArray<string>,
	options: SpawnCollectOptions
) => Promise<SpawnCollectResult>;

/**
 * Rejects a `SpawnCollect` run whose stdout or stderr passed `max_output_bytes`. Twin
 * of `PayloadTooLarge` in the Rust server's `FuzForgeError`.
 */
export class SpawnOutputTooLargeError extends Error {
	/** What was read of stdout, up to the cap. It can end anywhere, inside a character too. */
	readonly stdout: Uint8Array;

	constructor(label: string, cap: number, stdout: Uint8Array) {
		super(`subprocess ${label} exceeded ${cap} bytes`);
		this.name = 'SpawnOutputTooLargeError';
		this.stdout = stdout;
	}
}

export const is_output_too_large = (err: unknown): err is SpawnOutputTooLargeError =>
	err instanceof SpawnOutputTooLargeError;

/**
 * Rejects a `SpawnCollect` run that outlived its `timeout_ms`. Twin of
 * `SubprocessTimedOut` in the Rust server's `FuzForgeError`.
 */
export class SpawnTimeoutError extends Error {
	constructor(timeout_ms: number) {
		super(`subprocess timed out after ${timeout_ms}ms`);
		this.name = 'SpawnTimeoutError';
	}
}

export const is_spawn_timeout = (err: unknown): boolean => err instanceof SpawnTimeoutError;

/**
 * How long `spawn_collect` waits for a subprocess it has killed to be gone. A
 * killed process exits at once unless it is stuck in the kernel, which no signal
 * reaches, so the wait is bounded rather than trusted. Twin of `KILL_GRACE` in
 * `subprocess.rs`.
 */
const KILL_GRACE_MS = 1000;

/**
 * Sends `SIGKILL` to the process group `proc` leads, since it is spawned `detached`. A
 * group that is already gone is not an error.
 *
 * The kernel doesn't reuse a group's id while a member lives. When all of them are gone
 * and the run goes on, because a process that left the group holds its pipes, the id
 * could in principle be another group's. The Rust twin closes that by leaving the
 * leader unreaped, which Node doesn't allow.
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
 * `SpawnCollect` over `node:child_process`.
 *
 * The subprocess leads a process group of its own, and a kill takes the whole group:
 * `git clone` fetches through a `git-remote-https` child that would otherwise outlive
 * it. A killed run rejects once the group is gone, or after `KILL_GRACE_MS`, so the
 * caller can clean up what it was writing.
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
					const stdout = concat_uint8(stdout_chunks).subarray(0, cap);
					fail(new SpawnOutputTooLargeError(label, cap, stdout));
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
 * Wraps `spawn_collect` in one time budget over all its runs, counted from this call.
 * Each run's `timeout_ms` is cut to what is left of `budget_ms`. Once that is spent, a
 * run still starts but is killed almost at once. The Rust twin passes a `deadline` down instead.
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

/** `SpawnStreaming` over `node:child_process`. */
export const spawn_streaming: SpawnStreaming = (cmd, args, options) => {
	const proc = spawn(cmd, [...args], {
		cwd: options.cwd,
		env: options.env,
		stdio: ['pipe', 'pipe', 'pipe']
	});

	// A spawn that fails for a reason the message names leaves `pid` unset and emits `error`
	// on a later tick, which ends the process when nothing listens. Any other throws above.
	proc.on('error', () => undefined);
	if (proc.pid === undefined) {
		throw new Error(
			`can't start ${cmd}: not found, not executable, or out of processes or file descriptors`
		);
	}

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
