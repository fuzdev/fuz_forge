/**
 * Unit coverage for `server/git/read.ts`: the locked-down git subprocess env,
 * the read layer's numeric bounds, and the `git log` stderr classifier chain.
 *
 * The env is a security surface — it is what keeps `/etc/gitconfig`,
 * `~/.gitconfig` and the server's own environment out of every `git` the forge
 * runs — and it is hand-written twice, so both halves live in
 * `src/test/fixtures/parity/git_env.json`: the exact key set, and the
 * `DEFAULT_GIT_PATH` literal the two backends fall back to when the server
 * starts without a `PATH`. The bounds come from `…/git_read_bounds.json`. The
 * Rust twins are `forge_git/read/tests.rs` and `handlers/repo_read/tests.rs`.
 *
 * @module
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';

import { test, describe, assert } from 'vitest';

import { SpawnTimeoutError, type SpawnCollect } from '#lib/server/subprocess.ts';
import { is_invalid_pattern_stderr, is_no_such_ref_stderr } from '#lib/server/git/parse.ts';
import {
	BLOB_BINARY_SNIFF_BYTES,
	DEFAULT_GIT_PATH,
	DEFAULT_LOG_LIMIT,
	GIT_READ_TIMEOUT_MS,
	MAX_BLOB_BYTES,
	MAX_COMMIT_META_BYTES,
	MAX_DIFF_BYTES,
	MAX_LOG_BYTES,
	MAX_LOG_LIMIT,
	MAX_REFS_BYTES,
	MAX_TREE_BYTES,
	git_env,
	read_blob,
	read_commit,
	read_default_branch_tip,
	read_log,
	read_refs,
	read_tree,
	type GitReadDeps
} from '#lib/server/git/read.ts';
import { load_parity_fixture, parity_rows, parity_string } from '../../fixtures/parity/load.ts';

describe('git_env', () => {
	// The env is a security surface — it is what keeps `/etc/gitconfig`,
	// `~/.gitconfig` and the server's own environment out of every `git` the
	// forge runs — and it is hand-written twice, so both halves are asserted
	// against `src/test/fixtures/parity/git_env.json`, which the Rust twin's
	// `git_env_carries_the_injected_path_and_the_locked_down_keys` reads too. A
	// shorter `DEFAULT_GIT_PATH` resolves `git` differently on a host that starts
	// the server without `PATH`.
	const fixture = load_parity_fixture('git_env');
	const constants: Record<string, unknown> = { DEFAULT_GIT_PATH };

	for (const row of parity_rows(fixture, 'constants')) {
		const name = parity_string(row, 'name');
		test(`the shared constant ${name}`, () => {
			assert.strictEqual(constants[name], row.value);
		});
	}

	test('PATH comes from the env deps, falling back to DEFAULT_GIT_PATH', () => {
		assert.strictEqual(git_env({ env_get: () => '/injected/bin' }).PATH, '/injected/bin');
		assert.strictEqual(git_env({ env_get: () => undefined }).PATH, DEFAULT_GIT_PATH);
	});

	test('the key set is exactly the shared one', () => {
		// No server env leaks in, and `GIT_CONFIG_NOSYSTEM` is present on both.
		const env = git_env({ env_get: () => undefined });
		assert.deepStrictEqual(
			Object.keys(env).sort(),
			parity_rows(fixture, 'keys').map((row) => parity_string(row, 'name'))
		);
	});

	test('HOME holds no file, so git and its HTTP client find no `~/.netrc`', () => {
		const { HOME } = git_env({ env_get: () => '/home/someone' });
		assert.isDefined(HOME, 'without one, the passwd entry of the server user stands in');
		assert.throws(() => statSync(join(HOME, '.netrc')), /ENOTDIR/);
	});

	for (const row of parity_rows(fixture, 'env')) {
		const name = parity_string(row, 'name');
		test(`the fixed env pair ${name}`, () => {
			const env: Record<string, string> = git_env({ env_get: () => undefined });
			assert.strictEqual(env[name], row.value);
		});
	}
});

describe('read-layer bounds', () => {
	// Every bound the read layer applies is declared twice, and each one is a
	// *wire* contract rather than an implementation detail: a smaller diff cap
	// on one backend answers `truncated: true` where the other returns the
	// patch, a smaller blob cap answers `{kind: 'truncated'}` where the other
	// returns the bytes, a narrower sniff window calls a blob binary where the
	// other calls it text, and a different page limit pages differently. The
	// Rust twins (`forge_git/read/tests.rs:read_layer_bounds_match_the_ts_twin`
	// and `handlers/repo_read/tests.rs:log_page_limits_match_the_ts_twin`) read
	// the same `src/test/fixtures/parity/git_read_bounds.json`.
	const fixture = load_parity_fixture('git_read_bounds');
	const declared: Record<string, unknown> = {
		MAX_LOG_BYTES,
		MAX_COMMIT_META_BYTES,
		MAX_DIFF_BYTES,
		MAX_REFS_BYTES,
		MAX_TREE_BYTES,
		MAX_BLOB_BYTES,
		BLOB_BINARY_SNIFF_BYTES,
		DEFAULT_LOG_LIMIT,
		MAX_LOG_LIMIT,
		GIT_READ_TIMEOUT_MS
	};

	for (const table of ['byte_caps', 'log_page_limits', 'timeouts_ms']) {
		for (const row of parity_rows(fixture, table)) {
			const name = parity_string(row, 'name');
			test(`${table}: ${name}`, () => {
				assert.strictEqual(declared[name], row.value);
			});
		}
	}
});

describe('read_log stderr classification', () => {
	/**
	 * A `spawn_collect` that never runs git: it resolves the ref, then fails with the
	 * given stderr and a git-shaped exit code, so a case can hand the classifier chain a byte
	 * string it would be awkward to provoke for real. The Rust twin has no such
	 * seam (its subprocess layer is not injected) and pins the same chain
	 * against **real** git instead —
	 * `forge_git/read.rs:read_log_refuses_an_uncompilable_author_pattern`,
	 * whose first assertion is that git's own stderr for this pattern is
	 * byte-for-byte the shape injected below.
	 */
	const failing_spawn = (stderr: string): SpawnCollect => {
		return async (_cmd, args) =>
			args.includes('show-ref')
				? {
						stdout: new TextEncoder().encode('a'.repeat(40)),
						stderr: new Uint8Array(),
						code: 0,
						success: true
					}
				: {
						stdout: new Uint8Array(),
						stderr: new TextEncoder().encode(stderr),
						code: 128,
						success: false
					};
	};

	const deps = (stderr: string) => ({
		spawn_collect: failing_spawn(stderr),
		runtime: { env_get: () => undefined }
	});

	const log = (stderr: string) =>
		read_log(deps(stderr), { repo_path: '/nonexistent.git', ref: 'main', author: 'ignored' });

	test('an uncompilable author pattern is the invalid_pattern reason', async () => {
		const result = await log("fatal: header, '[': Invalid regular expression");
		assert.isFalse(result.ok);
		assert.strictEqual(result.reason, 'invalid_pattern');
	});

	test('a warning line ahead of the fatal still classifies', async () => {
		// git prints a `warning:` before the `fatal:` when the rev is an
		// ambiguous refname, so the prefix is not always at byte 0 — which is
		// why the predicate anchors per LINE rather than per message.
		const result = await log(
			"warning: refname 'dup' is ambiguous.\nfatal: header, '[': Invalid regular expression"
		);
		assert.isFalse(result.ok);
		assert.strictEqual(result.reason, 'invalid_pattern');
	});

	test('a pattern echoing a ref-miss vocabulary is still the invalid_pattern reason', async () => {
		// The ordering pin, which no predicate test can express. git echoes the
		// client's pattern into its own message, so this real git stderr
		// satisfies `is_no_such_ref_stderr` as well — and with the two checks
		// swapped, `read_log` answers the EMPTY PAGE for what is a `-32602`.
		// Same case, against real git, in the Rust twin.
		const stderr = "fatal: header, 'bad revision [': Invalid regular expression";
		assert.isTrue(is_no_such_ref_stderr(stderr), 'the collision is live, not hypothetical');
		assert.isTrue(is_invalid_pattern_stderr(stderr));
		const result = await log(stderr);
		assert.isFalse(result.ok);
		assert.strictEqual(result.reason, 'invalid_pattern');
	});

	test('a genuine ref miss is still the empty page', async () => {
		// The control the ordering cases need: moving the pattern check first
		// must not steal an ordinary absent-ref exit.
		const result = await log("fatal: bad revision 'no-such-branch'");
		assert.isTrue(result.ok);
		assert.deepStrictEqual(result.ok ? result.commits : null, []);
	});

	test('an unclassified stderr stays a transient read failure', async () => {
		const result = await log(
			'fatal: not a git repository (or any of the parent directories): .git'
		);
		assert.isFalse(result.ok);
		assert.strictEqual(result.reason, 'subprocess_failed');
	});
});

describe('the detail of a failed read', () => {
	// git echoes the client's ref and path text into the stderr that the routes log.
	// Twin of the Rust `fail_detail_escapes_stderr` and the tests after it.
	const failing_with = (stderr: string): GitReadDeps => ({
		runtime: { env_get: () => undefined },
		spawn_collect: async () => ({
			stdout: new Uint8Array(),
			stderr: new TextEncoder().encode(stderr),
			code: 128,
			success: false
		})
	});
	const detail_of = async (stderr: string): Promise<string> => {
		const result = await read_refs(failing_with(stderr), { repo_path: '/nonexistent.git' });
		assert(!result.ok);
		return result.detail;
	};

	test("git's stderr is escaped onto one line", async () => {
		assert.strictEqual(
			await detail_of('fatal: \u001b[31mred\nerror: forged\n'),
			'"fatal: \\u001b[31mred\\u000aerror: forged"'
		);
	});

	test("git's own backslashes and quotes are escaped, so none passes for an escape", async () => {
		assert.strictEqual(await detail_of('fatal: a\\nb "c"\n'), '"fatal: a\\\\nb \\"c\\""');
	});

	test("a long stderr is cut in the middle, so git's last line survives", async () => {
		const detail = await detail_of(
			`remote: ${'x'.repeat(1_000_000)}\nfatal: the remote end hung up unexpectedly\n`
		);
		assert.ok(detail.startsWith('"remote: xxx'), detail.slice(0, 100));
		assert.include(detail, 'xxx ... xxx');
		assert.ok(
			detail.endsWith('xxx\\u000afatal: the remote end hung up unexpectedly"'),
			detail.slice(-100)
		);
	});

	test("git's stderr is cut only past the limit, and to no more than it", async () => {
		assert.strictEqual(await detail_of('x'.repeat(4096)), `"${'x'.repeat(4096)}"`);
		assert.strictEqual(
			await detail_of('x'.repeat(4097)),
			`"${'x'.repeat(2045)} ... ${'x'.repeat(2045)}"`
		);
	});

	test('an empty stderr leaves the exit code', async () => {
		assert.strictEqual(await detail_of(''), 'exit code 128');
	});
});

describe('read timeouts', () => {
	const runtime = { env_get: () => undefined };

	const SHA = 'a'.repeat(40);
	const repo_path = '/nonexistent.git';
	const ok = (stdout: string) => ({
		stdout: new TextEncoder().encode(stdout),
		stderr: new Uint8Array(),
		code: 0,
		success: true
	});

	/** A `spawn_collect` answering `outputs` in turn, then timing out. */
	const timing_out_after = (outputs: Array<string>) => {
		const timeouts: Array<number> = [];
		const spawn_collect: SpawnCollect = async (_cmd, _args, options) => {
			timeouts.push(options.timeout_ms);
			const output = outputs[timeouts.length - 1];
			if (output === undefined) throw new SpawnTimeoutError(options.timeout_ms);
			return ok(output);
		};
		return { timeouts, deps: { spawn_collect, runtime } };
	};

	const COMMIT_META = [SHA, SHA.slice(0, 7), '', 's', 'b', 'n', 'e', 'd', 'n', 'e', 'd'];
	type Read = (deps: GitReadDeps) => Promise<unknown>;
	const log: Read = (deps) => read_log(deps, { repo_path, ref: 'main' });
	const blob: Read = (deps) => read_blob(deps, { repo_path, ref: 'main', path: 'x.txt' });
	const commit: Read = (deps) => read_commit(deps, { repo_path, sha: SHA });
	const tree: Read = (deps) => read_tree(deps, { repo_path, ref: 'main', path: '' });

	// Each read's every subprocess: the outputs that reach it, then the timeout.
	// A timeout is never an empty page, a null tip, a miss or a `truncated`.
	const cases: Array<[name: string, read: Read, outputs: Array<string>, reason?: string]> = [
		['log: resolve', log, []],
		['log: list', log, [SHA]],
		['refs', (deps) => read_refs(deps, { repo_path }), []],
		['commit: meta', commit, []],
		['commit: diff', commit, [COMMIT_META.join('\0')]],
		['tree: resolve', tree, []],
		['tree: list', tree, [SHA]],
		['blob: resolve the ref', blob, []],
		['blob: resolve the path', blob, [SHA]],
		['blob: type', blob, [SHA, SHA]],
		['blob: size', blob, [SHA, SHA, 'blob']],
		['blob: body', blob, [SHA, SHA, 'blob', '3']],
		[
			'default-branch tip',
			(deps) => read_default_branch_tip(deps, { repo_path, default_branch: 'main' }),
			[],
			'timed_out'
		]
	];
	for (const [name, read, outputs, reason = 'subprocess_failed'] of cases) {
		test(`${name}: every run carries the limit, and a timeout is ${reason}`, async () => {
			const { deps, timeouts } = timing_out_after(outputs);
			const result = await read(deps);
			assert.deepEqual(
				timeouts,
				Array.from({ length: outputs.length + 1 }, () => GIT_READ_TIMEOUT_MS)
			);
			assert.deepEqual(result, {
				ok: false,
				reason,
				detail: 'subprocess timed out after 10000ms'
			});
		});
	}

	// The probe that tells a missing sha from a missing path says nothing about
	// either when it times out.
	test("a timed-out sha probe is not a missing ref in read_blob's answer", async () => {
		const spawn_collect: SpawnCollect = async (_cmd, args, options) => {
			if (args.some((arg) => arg.endsWith('^{commit}'))) {
				throw new SpawnTimeoutError(options.timeout_ms);
			}
			if (args.includes('show-ref')) return ok(SHA);
			return {
				stdout: new Uint8Array(),
				stderr: new TextEncoder().encode('fatal: Needed a single revision'),
				code: 128,
				success: false
			};
		};
		const result = await read_blob(
			{ spawn_collect, runtime },
			{ repo_path: '/nonexistent.git', ref: 'main', path: 'x.txt' }
		);
		assert.deepEqual(result, {
			ok: false,
			reason: 'subprocess_failed',
			detail: 'subprocess timed out after 10000ms'
		});
	});
});
