/**
 * Handler-level tests for `fuz_forge_repo_log`.
 *
 * The git subprocess is stubbed via a fake `spawn_collect`, apart from the last
 * three cases, which read a real repo, so the handler's branches all exercise:
 *
 *   - first page (no cursor): defaults ref to the cell's
 *     `default_branch`, returns `next_cursor: null` when fewer than
 *     `limit + 1` records come back, returns the tip and the next
 *     page's offset when more do
 *   - cursor pagination: reads past the offset from the cursor's tip,
 *     not from the ref; rejects malformed cursors
 *   - filter passthrough: `--author=`, `--since=`, and a path
 *     argument after `--`
 *   - a default branch with no tip (no head_sha) skips the subprocess on
 *     the no-cursor case, omitted or named, and returns its name alongside
 *     an empty page; another branch is read as usual
 *   - subprocess failure → `service_unavailable`
 *
 * Surface auth + the schema shape are covered by the standard RPC
 * attack surface suite; this file targets the handler-specific paths
 * only.
 *
 * @module
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assert, test, beforeEach } from 'vitest';
import { expect_logged_error } from '@fuzdev/fuz_app/testing/logged_errors.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { query_cell_create } from '@fuzdev/fuz_app/db/cell_queries.ts';
import { rpc_call } from '@fuzdev/fuz_app/testing/rpc_helpers.ts';
import type { TestApp, TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';

import type { MockRuntime } from '@fuzdev/fuz_app/runtime/mock.ts';

import { spawn_collect, type SpawnCollect } from '#lib/server/subprocess.ts';
import { commit_files, create_work_repo, git } from '../../cross_backend/git_helpers.ts';
import { describe_db } from '../../db_fixture.ts';
import { create_fuz_forge_admin_test_app } from './fuz_forge_test_helpers.ts';
import {
	ABSENT_UUID,
	create_fake_spawn_collect,
	create_pushed_repo_cell_data,
	create_repo_runtime,
	seed_repo_cell,
	type SpawnCall,
	type SpawnResponse
} from './repo_cell_test_helpers.ts';

const FS = '\x00';

/** What every ref resolves to, unless a test says otherwise. */
const TIP = 'c'.repeat(40);

interface FakeRecord {
	sha: string;
	short: string;
	subject: string;
	author: string;
	email: string;
	date: string;
	parents: string;
}

const fake_log_output = (records: Array<FakeRecord>): string =>
	records
		.map((c) => [c.sha, c.short, c.subject, c.author, c.email, c.date, c.parents].join(FS) + FS)
		.join('');

/** Build N synthetic records with predictable SHAs (`f0...0`, `f1...1`, …). */
const make_records = (n: number): Array<FakeRecord> =>
	Array.from({ length: n }, (_, i) => {
		const hex = (i + 1).toString(16);
		const sha = hex.padStart(40, '0');
		return {
			sha,
			short: sha.slice(0, 7),
			subject: `subject ${i + 1}`,
			author: 'Alice',
			email: 'alice@example.com',
			date: '2026-05-13T00:00:00Z',
			parents: i === 0 ? '' : i.toString(16).padStart(40, '0')
		};
	});

describe_db('fuz_forge_repo_log', (get_db) => {
	let test_app: TestApp;
	let admin: TestAccount;
	let fake_calls: Array<SpawnCall>;
	/** Answers the `git log`. */
	let fake_response: (call: SpawnCall) => SpawnResponse;
	/** Answers the git command that resolves the ref first. */
	let fake_resolve: SpawnResponse;
	let fake_spawn_collect: SpawnCollect;
	/** What the handler runs git with, the fake unless a test sets another. */
	let current_spawn_collect: SpawnCollect;
	let runtime: MockRuntime;

	beforeEach(async () => {
		fake_response = () => ({ stdout: '', code: 0 });
		const fake = create_fake_spawn_collect((call) =>
			call.args.includes('log') ? fake_response(call) : fake_resolve
		);
		fake_calls = fake.calls;
		fake_spawn_collect = fake.spawn_collect;
		runtime = create_repo_runtime();

		test_app = await create_fuz_forge_admin_test_app(get_db, {
			rpc_deps: {
				runtime,
				spawn_collect: (cmd, args, options) => current_spawn_collect(cmd, args, options)
			}
		});
	});

	beforeEach(async () => {
		fake_calls.length = 0;
		current_spawn_collect = fake_spawn_collect;
		fake_response = () => ({ stdout: '', code: 0 });
		fake_resolve = { stdout: `${TIP}\n`, code: 0 };
		admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
	});

	test('returns first page using cell default_branch when ref is omitted', async () => {
		const id = await seed_repo_cell(
			get_db(),
			create_pushed_repo_cell_data({ default_branch: 'trunk' })
		);
		fake_response = () => ({ stdout: fake_log_output(make_records(3)), code: 0 });

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_log',
			params: { id, limit: 50 },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);
		const result = res.result as {
			commits: Array<{ sha: string; subject: string }>;
			next_cursor: string | null;
			ref: string;
		};
		assert.strictEqual(result.commits.length, 3);
		assert.strictEqual(result.next_cursor, null);
		assert.strictEqual(result.ref, 'trunk');

		assert.strictEqual(fake_calls.length, 2);
		// The configured branch is resolved by its full name.
		assert.include(fake_calls[0]!.args, 'refs/heads/trunk');
		const args = fake_calls[1]!.args;
		// Server requests `limit + 1` so it can detect "more pages exist".
		assert.include(args, '-n');
		assert.strictEqual(args[args.indexOf('-n') + 1], '51');
		assert.include(args, TIP);
	});

	test('sets next_cursor to the tip and the next offset when more pages exist', async () => {
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data());
		// Limit=2, server fetches 3 → trims to 2, and the next page starts past them.
		fake_response = () => ({ stdout: fake_log_output(make_records(3)), code: 0 });

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_log',
			params: { id, limit: 2 },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);
		const result = res.result as {
			commits: Array<{ sha: string }>;
			next_cursor: string | null;
		};
		assert.strictEqual(result.commits.length, 2);
		assert.strictEqual(result.next_cursor, `${TIP}:2`);
	});

	test('reads from the tip in the cursor, past its offset', async () => {
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data());
		const tip = 'b'.repeat(40);
		const cursor = `${tip}:100`;
		fake_response = () => ({ stdout: fake_log_output(make_records(51)), code: 0 });

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_log',
			params: { id, cursor, limit: 50 },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);

		assert.strictEqual((res.result as { next_cursor: string | null }).next_cursor, `${tip}:150`);

		// The ref isn't resolved again.
		assert.lengthOf(fake_calls, 1);
		const args = fake_calls[0]!.args;
		assert.include(args, `${tip}^{commit}`);
		assert.include(args, '--skip=100');
	});

	test('rejects malformed cursors with empty page (no_such_ref)', async () => {
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data());
		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_log',
			// `parse_log_cursor` refuses it before anything is spawned.
			params: { id, cursor: 'not-a-real-sha', limit: 50 },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);
		const result = res.result as { commits: Array<unknown>; next_cursor: string | null };
		assert.strictEqual(result.commits.length, 0);
		assert.strictEqual(result.next_cursor, null);
		// Subprocess never spawned — reject was at the validator.
		assert.strictEqual(fake_calls.length, 0);
	});

	test('forwards --author, --since, and path filters into the argv', async () => {
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data());
		fake_response = () => ({ stdout: '', code: 0 });

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_log',
			params: {
				id,
				author: 'alice',
				since: '2026-01-01',
				path: 'src/lib/server/git',
				limit: 10
			},
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);

		const args = fake_calls[1]!.args;
		assert.include(args, '--author=alice');
		assert.include(args, '--since=2026-01-01');
		// path arrives after the `--` separator.
		const dash_dash_idx = args.indexOf('--');
		assert.isAbove(dash_dash_idx, -1);
		assert.strictEqual(args[dash_dash_idx + 1], 'src/lib/server/git');
	});

	test('skips the subprocess on first-page request when head_sha is null', async () => {
		const id = await seed_repo_cell(
			get_db(),
			create_pushed_repo_cell_data({ head_sha: null, last_pushed_at: null })
		);
		for (const params of [
			{ id, limit: 50 },
			{ id, ref: 'main' }
		]) {
			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_log',
				params,
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			assert.deepStrictEqual(res.result, { commits: [], next_cursor: null, ref: 'main' });
		}
		assert.strictEqual(fake_calls.length, 0);
	});

	test('maps a ref that git finds nothing for to an empty page', async () => {
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data());
		fake_resolve = { stdout: '', code: 0 };

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_log',
			params: { id, limit: 10 },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);
		assert.deepStrictEqual(res.result, { commits: [], next_cursor: null, ref: 'main' });
	});

	test('throws service_unavailable on unrecognized subprocess failure', async () => {
		expect_logged_error(
			'[fuz_forge_repo_log] subprocess failed for "repos/fuzdev/fuz_app": "fatal: not a git repository'
		);
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data());
		fake_response = () => ({
			stdout: '',
			stderr: 'fatal: not a git repository\n',
			code: 128
		});

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_log',
			params: { id },
			headers: admin.create_session_headers()
		});
		assert.isFalse(res.ok);
		assert.include(res.error.message.toLowerCase(), 'failed to read');
	});

	test('a cell path cannot add a line to the log of a failed subprocess', async () => {
		// the cell layer holds a path to no grammar, so an admin can write this one
		expect_logged_error(
			'[fuz_forge_repo_log] subprocess failed for "repos/a\\u000a[test] forged\\u001b[2J": "fatal: nope"'
		);
		const cell = await query_cell_create(
			{ db: get_db() },
			{
				path: 'repos/a\n[test] forged\u001b[2J',
				data: create_pushed_repo_cell_data(),
				kind: 'repo'
			}
		);
		fake_response = () => ({ stdout: '', stderr: 'fatal: nope\n', code: 128 });

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_log',
			params: { id: cell.id },
			headers: admin.create_session_headers()
		});
		assert.isFalse(res.ok);
	});

	test('returns 404 when the repo cell does not exist', async () => {
		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_log',
			params: { id: ABSENT_UUID },
			headers: admin.create_session_headers()
		});
		assert.isFalse(res.ok);
		assert.include(res.error.message.toLowerCase(), 'repo');
	});

	test('an omitted ref is a default branch of the longest name', async () => {
		const default_branch = 'b'.repeat(255);
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data({ default_branch }));
		fake_response = () => ({ stdout: fake_log_output(make_records(1)), code: 0 });
		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_log',
			params: { id },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);
		assert.lengthOf((res.result as { commits: Array<unknown> }).commits, 1);
	});

	test('an omitted ref is the default branch, whatever else has its name', async () => {
		const store = await mkdtemp(join(tmpdir(), 'fuz_forge-log-rpc-'));
		const work = await create_work_repo('log-rpc');
		try {
			current_spawn_collect = spawn_collect;
			runtime.mock_env.set('FUZ_FORGE_REPO_STORE_PATH', store);
			const older = await commit_files(work, { f: '1' }, 'older');
			const tip = await commit_files(work, { f: '2' }, 'tip');
			const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data({ head_sha: tip }));
			const repo_path = join(store, `${id}.git`);
			await git(store, ['clone', '--bare', work, repo_path]);

			for (const other of ['refs/tags/main', 'refs/main']) {
				await git(repo_path, ['update-ref', other, older]);
				const res = await rpc_call({
					app: test_app.app,
					path: '/api/rpc',
					method: 'fuz_forge_repo_log',
					params: { id },
					headers: admin.create_session_headers()
				});
				assert.isTrue(res.ok);
				const result = res.result as { commits: Array<{ subject: string }>; ref: string };
				assert.deepEqual(
					result.commits.map((c) => c.subject),
					['tip', 'older'],
					other
				);
				assert.strictEqual(result.ref, 'main', 'the answer names the branch as the cell does');
				await git(repo_path, ['update-ref', '-d', other]);
			}
			// nor does one stand in for it when the branch is gone
			await git(repo_path, ['update-ref', 'refs/tags/main', older]);
			await git(repo_path, ['update-ref', '-d', 'refs/heads/main']);
			const gone = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_log',
				params: { id },
				headers: admin.create_session_headers()
			});
			assert.deepEqual(gone.ok && gone.result, { commits: [], next_cursor: null, ref: 'main' });
		} finally {
			await rm(store, { recursive: true, force: true });
			await rm(work, { recursive: true, force: true });
		}
	});

	test('a pushed branch has its commits while the default branch has none', async () => {
		const store = await mkdtemp(join(tmpdir(), 'fuz_forge-log-rpc-'));
		const work = await create_work_repo('log-rpc');
		try {
			current_spawn_collect = spawn_collect;
			runtime.mock_env.set('FUZ_FORGE_REPO_STORE_PATH', store);
			await git(work, ['checkout', '-b', 'feature']);
			await commit_files(work, { f: '1' }, 'older');
			await commit_files(work, { f: '2' }, 'tip');
			const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data({ head_sha: null }));
			const repo_path = join(store, `${id}.git`);
			await git(store, ['init', '--bare', '--initial-branch=main', repo_path]);

			const read_page = async (
				params: Record<string, unknown>
			): Promise<{ subjects: Array<string>; next_cursor: string | null; ref: string }> => {
				const res = await rpc_call({
					app: test_app.app,
					path: '/api/rpc',
					method: 'fuz_forge_repo_log',
					params: { id, ...params },
					headers: admin.create_session_headers()
				});
				assert.isTrue(res.ok);
				const { commits, next_cursor, ref } = res.result as {
					commits: Array<{ subject: string }>;
					next_cursor: string | null;
					ref: string;
				};
				return { subjects: commits.map((c) => c.subject), next_cursor, ref };
			};

			// nothing is pushed yet
			assert.deepEqual(await read_page({ ref: 'feature' }), {
				subjects: [],
				next_cursor: null,
				ref: 'feature'
			});

			await git(work, ['push', repo_path, 'feature']);
			const first = await read_page({ ref: 'feature', limit: 1 });
			assert.deepEqual([first.subjects, first.ref], [['tip'], 'feature']);
			assert.isNotNull(first.next_cursor);
			assert.deepEqual(await read_page({ ref: 'feature', limit: 1, cursor: first.next_cursor }), {
				subjects: ['older'],
				next_cursor: null,
				ref: 'feature'
			});
			for (const ref of [undefined, 'main', 'HEAD', 'absent']) {
				assert.deepEqual(
					await read_page(ref === undefined ? {} : { ref }),
					{ subjects: [], next_cursor: null, ref: ref ?? 'main' },
					ref
				);
			}
		} finally {
			await rm(store, { recursive: true, force: true });
			await rm(work, { recursive: true, force: true });
		}
	});

	test('pages have every commit of a history with merges, whatever moves in between', async () => {
		const store = await mkdtemp(join(tmpdir(), 'fuz_forge-log-rpc-'));
		const work = await create_work_repo('log-rpc');
		try {
			current_spawn_collect = spawn_collect;
			runtime.mock_env.set('FUZ_FORGE_REPO_STORE_PATH', store);
			await commit_files(work, { f: '1' }, 'base');
			await git(work, ['checkout', '-b', 'side']);
			await commit_files(work, { g: '1' }, 'on the side');
			await git(work, ['checkout', 'main']);
			await commit_files(work, { f: '2' }, 'on main');
			await git(work, ['merge', '--no-ff', 'side', '-m', 'merge']);
			const base = (await git(work, ['rev-parse', 'main~2'])).stdout.trim();
			const shas = (await git(work, ['log', '--format=%H', 'main'])).stdout.trim().split('\n');
			const id = await seed_repo_cell(
				get_db(),
				create_pushed_repo_cell_data({ head_sha: shas[0] })
			);
			const repo_path = join(store, `${id}.git`);

			const read_page = async (
				params: Record<string, unknown>
			): Promise<{ commits: Array<{ sha: string }>; next_cursor: string | null }> => {
				const res = await rpc_call({
					app: test_app.app,
					path: '/api/rpc',
					method: 'fuz_forge_repo_log',
					params: { id, ...params },
					headers: admin.create_session_headers()
				});
				assert.isTrue(res.ok);
				return res.result as Awaited<ReturnType<typeof read_page>>;
			};
			const read_all = async (
				params: Record<string, unknown>,
				after_first?: () => Promise<unknown>
			): Promise<Array<string>> => {
				const read: Array<string> = [];
				let cursor: string | null | undefined;
				while (cursor !== null) {
					const page = await read_page({ ...params, ...(cursor ? { cursor } : {}) });
					read.push(...page.commits.map((c) => c.sha));
					if (cursor === undefined) await after_first?.();
					cursor = page.next_cursor;
					assert.isAtMost(read.length, shas.length);
				}
				return read;
			};

			await git(store, ['clone', '--bare', work, repo_path]);
			for (const limit of [1, 2, 3, 4]) {
				assert.deepEqual(await read_all({ limit }), shas, `pages of ${limit}`);
			}
			assert.deepEqual(await read_all({ limit: 1, author: 'test@fuz.dev' }), shas, 'filtered');
			const of_g = (await git(work, ['log', '--format=%H', 'main', '--', 'g'])).stdout.trim();
			assert.deepEqual(await read_all({ limit: 1, path: 'g' }), [of_g], 'of a path');

			// a force push, as the pages see one
			const rewind = () => git(repo_path, ['update-ref', 'refs/heads/main', base]);
			assert.deepEqual(await read_all({ limit: 1 }, rewind), shas, 'the history it began with');

			// git collects what no ref holds
			await git(repo_path, ['update-ref', 'refs/heads/main', shas[0]!]);
			const { next_cursor } = await read_page({ limit: 1 });
			await rewind();
			await git(repo_path, ['update-ref', '-d', 'refs/heads/side']);
			await git(repo_path, ['gc', '--prune=now', '--quiet']);
			assert.deepInclude(await read_page({ limit: 1, cursor: next_cursor }), {
				commits: [],
				next_cursor: null
			});
		} finally {
			await rm(store, { recursive: true, force: true });
			await rm(work, { recursive: true, force: true });
		}
	});
});
