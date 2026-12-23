/**
 * `spawn_collect`'s byte cap and wall-clock limit, twin of the `subprocess.rs` test
 * module, and `spawn_streaming`'s start and pipes, over real subprocesses. Linux-only
 * where a process's state is read from `/proc`.
 *
 * @module
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, assert, beforeAll, describe, test, vi } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	SpawnOutputTooLargeError,
	SpawnTimeoutError,
	spawn_collect,
	spawn_collect_within,
	spawn_streaming,
	type SpawnCollect
} from '#lib/server/subprocess.ts';

const env = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether `pid` is gone, or a zombie awaiting its new parent, within a few seconds. */
const gone = async (pid: number): Promise<boolean> => {
	for (let i = 0; i < 300; i++) {
		let stat;
		try {
			stat = await readFile(`/proc/${pid}/stat`, 'utf8');
		} catch {
			return true;
		}
		if (/^[ZX]/.test(stat.slice(stat.lastIndexOf(') ') + 2))) return true;
		await sleep(10);
	}
	return false;
};

describe('spawn_collect', () => {
	let dir: string;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'fuz_forge-subprocess-'));
	});

	afterAll(async () => {
		if (dir) await rm(dir, { recursive: true, force: true });
	});

	/**
	 * A shell that forks a long sleeper holding the pipes, records the sleeper's
	 * pid at `pids`, and waits on it.
	 */
	const forking_script = (pids: string): string =>
		`sleep 300 & echo $! > '${pids}.tmp'; mv '${pids}.tmp' '${pids}'; wait`;

	test('collects both streams and the exit code', async () => {
		const result = await spawn_collect('sh', ['-c', 'printf out; printf err >&2; exit 3'], {
			env,
			max_output_bytes: 1024,
			timeout_ms: 30_000
		});
		assert.strictEqual(new TextDecoder().decode(result.stdout), 'out');
		assert.strictEqual(new TextDecoder().decode(result.stderr), 'err');
		assert.strictEqual(result.code, 3);
		assert.isFalse(result.success);
	});

	test('a spawn failure rejects with the spawn error', async () => {
		const err = await assert_rejects(() =>
			spawn_collect('fuz_forge_no_such_binary', [], { env, timeout_ms: 30_000 })
		);
		assert.include(err.message, 'ENOENT');
	});

	test('a cap overflow kills the process group', async () => {
		const pids = join(dir, 'cap');
		const err = await assert_rejects(() =>
			spawn_collect('sh', ['-c', `sleep 300 & echo $! > '${pids}'; while :; do echo y; done`], {
				env,
				max_output_bytes: 1024,
				timeout_ms: 30_000
			})
		);
		assert.instanceOf(err, SpawnOutputTooLargeError);
		assert.isTrue(await gone(Number(await readFile(pids, 'utf8'))));
	});

	test('a cap overflow keeps stdout up to the cap', async () => {
		const err = await assert_rejects(() =>
			spawn_collect('sh', ['-c', 'while :; do echo y; done'], {
				env,
				max_output_bytes: 9,
				timeout_ms: 30_000
			})
		);
		assert.instanceOf(err, SpawnOutputTooLargeError);
		assert.strictEqual(new TextDecoder().decode(err.stdout), 'y\ny\ny\ny\ny');
	});

	test('a timeout is typed and kills the process group', async () => {
		// The sleeper holds the pipes, so killing only the shell would leave it
		// running.
		const pids = join(dir, 'timeout');
		const started = performance.now();
		const err = await assert_rejects(() =>
			spawn_collect('sh', ['-c', forking_script(pids)], {
				env,
				max_output_bytes: 1024,
				timeout_ms: 500
			})
		);
		assert.instanceOf(err, SpawnTimeoutError);
		assert.strictEqual(err.message, 'subprocess timed out after 500ms');
		assert.isAtLeast(performance.now() - started, 490);
		assert.isTrue(await gone(Number(await readFile(pids, 'utf8'))));
	});

	// `setsid` leaves the group, so the kill misses it and it holds the pipes.
	test('a process that left the group delays a timeout only by the grace', async () => {
		const pids = join(dir, 'escapee');
		const started = performance.now();
		const err = await assert_rejects(() =>
			spawn_collect('sh', ['-c', `setsid sh -c 'echo $$ > "${pids}"; exec sleep 60' & wait`], {
				env,
				timeout_ms: 1000
			})
		);
		const elapsed = performance.now() - started;
		process.kill(Number(await readFile(pids, 'utf8')), 'SIGKILL');
		assert.instanceOf(err, SpawnTimeoutError);
		assert.isBelow(elapsed, 20_000);
	});

	test('a finished run is never signalled at its limit', async () => {
		const kill = vi.spyOn(process, 'kill');
		try {
			await spawn_collect('true', [], { env, timeout_ms: 500 });
			await sleep(700);
			assert.deepEqual(
				kill.mock.calls.filter(([, signal]) => signal === 'SIGKILL'),
				[]
			);
		} finally {
			kill.mockRestore();
		}
	});

	test('the limit covers a child that closed its streams', async () => {
		const err = await assert_rejects(() =>
			spawn_collect('sh', ['-c', 'exec >/dev/null 2>&1; sleep 300'], {
				env,
				timeout_ms: 300
			})
		);
		assert.instanceOf(err, SpawnTimeoutError);
	});
});

describe('spawn_collect_within', () => {
	const recording = (): { spawn: SpawnCollect; timeouts: Array<number> } => {
		const timeouts: Array<number> = [];
		return {
			timeouts,
			spawn: async (_cmd, _args, options) => {
				timeouts.push(options.timeout_ms);
				return { stdout: new Uint8Array(), stderr: new Uint8Array(), code: 0, success: true };
			}
		};
	};

	test('cuts each run to what is left of the budget', async () => {
		const { spawn, timeouts } = recording();
		const within = spawn_collect_within(spawn, 1000);
		await within('x', [], { env, timeout_ms: 5000 });
		await sleep(100);
		await within('x', [], { env, timeout_ms: 5000 });
		assert.isAtMost(timeouts[0]!, 1000);
		assert.isAbove(timeouts[0]!, 500);
		assert.isAtMost(timeouts[1]!, 910);
	});

	test('keeps a shorter limit of the run', async () => {
		const { spawn, timeouts } = recording();
		await spawn_collect_within(spawn, 1000)('x', [], { env, timeout_ms: 20 });
		assert.deepEqual(timeouts, [20]);
	});

	test('a spent budget leaves a run no time', async () => {
		const { spawn, timeouts } = recording();
		await spawn_collect_within(spawn, -1)('x', [], { env, timeout_ms: 5000 });
		assert.deepEqual(timeouts, [0]);
	});
});

describe('spawn_streaming', () => {
	test('a command that cannot start throws, and its late error event is handled', async () => {
		assert.throws(
			() => spawn_streaming('fuz_forge_no_such_binary', [], { env }),
			'fuz_forge_no_such_binary'
		);
		// node emits `error` on a later tick, and vitest fails the run if nothing listens
		await sleep(50);
	});

	test('pipes stdin through to stdout and settles the status', async () => {
		const handle = spawn_streaming('cat', [], { env });
		const writer = handle.stdin.getWriter();
		await writer.write(new TextEncoder().encode('through'));
		await writer.close();
		assert.strictEqual(await new Response(handle.stdout).text(), 'through');
		assert.deepEqual(await handle.status, { code: 0, success: true });
	});
});
