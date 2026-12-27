/**
 * Handler-level tests for `fuz_forge_repo_resync`.
 *
 * Stubs `spawn_collect` to simulate `git show-ref --verify --hash
 * refs/heads/<default_branch>` and asserts the resync handler's three
 * branches:
 *
 *   - `head_sha` changed → cell row updated to the on-disk value;
 *     response carries the previous and new SHAs.
 *   - `head_sha` unchanged → no cell write; response echoes the same
 *     SHA in both slots.
 *   - branch absent (empty repo / branch renamed away) → response is
 *     `{previous_head_sha: <prior>, head_sha: null}` and the cell is
 *     updated to null.
 *   - transient subprocess failure → cell is left untouched and the
 *     handler throws `service_unavailable`, so a flaky `git show-ref`
 *     never overwrites a known-good SHA.
 *
 * Surface auth + the schema shape are covered by the standard RPC
 * attack-surface suite; this file targets the handler-specific paths.
 *
 * @module
 */

import { assert, test, beforeEach } from 'vitest';
import { expect_logged_error } from '@fuzdev/fuz_app/testing/logged_errors.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { rpc_call } from '@fuzdev/fuz_app/testing/rpc_helpers.ts';
import type { TestApp, TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';

import { query_cell_get } from '@fuzdev/fuz_app/db/cell_queries.ts';
import { create_mock_runtime } from '@fuzdev/fuz_app/runtime/mock.ts';

import { describe_db } from '../../db_fixture.ts';
import { create_fuz_forge_admin_test_app } from './fuz_forge_test_helpers.ts';
import {
	ABSENT_UUID,
	create_fake_spawn_collect,
	create_pushed_repo_cell_data,
	read_repo_cell_data,
	seed_repo_cell,
	type SpawnCall,
	type SpawnResponse
} from './repo_cell_test_helpers.ts';

const SHA_OLD = 'a'.repeat(40);
const SHA_NEW = 'b'.repeat(40);

describe_db('fuz_forge_repo_resync', (get_db) => {
	let test_app: TestApp;
	let admin: TestAccount;
	let fake_calls: Array<SpawnCall>;
	let fake_response: (call: SpawnCall) => SpawnResponse;
	/** The time limit of each run. */
	let timeouts: Array<number>;

	beforeEach(async () => {
		fake_response = () => ({ stdout: '', code: 0 });
		timeouts = [];
		const fake = create_fake_spawn_collect((call) => fake_response(call));
		fake_calls = fake.calls;

		test_app = await create_fuz_forge_admin_test_app(get_db, {
			rpc_deps: {
				runtime: create_mock_runtime(),
				spawn_collect: (cmd, args, options) => {
					timeouts.push(options.timeout_ms);
					return fake.spawn_collect(cmd, args, options);
				}
			}
		});
	});

	beforeEach(async () => {
		fake_calls.length = 0;
		fake_response = () => ({ stdout: '', code: 0 });
		admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
	});

	test('updates head_sha when on-disk tip differs from cell', async () => {
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data({ head_sha: SHA_OLD }));
		fake_response = () => ({ stdout: `${SHA_NEW}\n`, code: 0 });

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_resync',
			params: { id },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);
		assert.deepStrictEqual(res.result, { previous_head_sha: SHA_OLD, head_sha: SHA_NEW });

		// Argv shape: `git -C <path> show-ref --verify --hash refs/heads/main`.
		assert.strictEqual(fake_calls.length, 1);
		const args = fake_calls[0]!.args;
		assert.include(args, 'show-ref');
		assert.include(args, '--verify');
		assert.include(args, 'refs/heads/main');

		const after = await read_repo_cell_data(get_db(), id);
		assert.strictEqual(after?.head_sha, SHA_NEW);
		// hook_secret_hash stays put — resync only touches head_sha.
		assert.strictEqual(after?.hook_secret_hash, 'secret-must-not-leak');
	});

	test('gives git less time than a push waits for its callback', async () => {
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data());
		fake_response = () => ({ stdout: `${SHA_NEW}\n`, code: 0 });
		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_resync',
			params: { id },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);
		assert.lengthOf(timeouts, 1);
		// 5 s in the hook, less the second a killed run may take to be gone
		assert.isBelow(timeouts[0]!, 4000);
	});

	test('skips the cell write when head_sha is unchanged', async () => {
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data({ head_sha: SHA_OLD }));
		// Capture the updated_at before resync so we can verify it didn't move.
		const before_cell = await query_cell_get({ db: get_db() }, id);
		const before_updated_at = before_cell?.updated_at;
		fake_response = () => ({ stdout: `${SHA_OLD}\n`, code: 0 });

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_resync',
			params: { id },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);
		assert.deepStrictEqual(res.result, { previous_head_sha: SHA_OLD, head_sha: SHA_OLD });

		const after_cell = await query_cell_get({ db: get_db() }, id);
		// `updated_at` is bumped by `query_cell_update` (NULL until the first
		// edit); matching values — both `null` on this no-op path — prove the
		// write was skipped.
		assert.strictEqual(after_cell?.updated_at, before_updated_at);
	});

	test('writes head_sha=null when the default branch is absent', async () => {
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data({ head_sha: SHA_OLD }));
		fake_response = () => ({
			stdout: '',
			stderr: "fatal: 'refs/heads/main' - not a valid ref\n",
			code: 128
		});

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_resync',
			params: { id },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);
		assert.deepStrictEqual(res.result, { previous_head_sha: SHA_OLD, head_sha: null });

		const after = await read_repo_cell_data(get_db(), id);
		assert.strictEqual(after?.head_sha, null);
	});

	test('leaves the cell untouched on transient subprocess failure', async () => {
		expect_logged_error(
			'[fuz_forge_repo_resync] subprocess failed for "repos/fuzdev/fuz_app": "fatal: not a git repository'
		);
		const id = await seed_repo_cell(get_db(), create_pushed_repo_cell_data({ head_sha: SHA_OLD }));
		fake_response = () => ({
			stdout: '',
			stderr: 'fatal: not a git repository\n',
			code: 128
		});

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_resync',
			params: { id },
			headers: admin.create_session_headers()
		});
		assert.isFalse(res.ok);
		assert.include(res.error.message.toLowerCase(), 'default-branch tip');

		// Cell must still carry the original SHA — refusing to write on
		// a flaky subprocess is the load-bearing safety property.
		const after = await read_repo_cell_data(get_db(), id);
		assert.strictEqual(after?.head_sha, SHA_OLD);
	});

	test('resolves by slug', async () => {
		const id = await seed_repo_cell(
			get_db(),
			create_pushed_repo_cell_data({ slug: 'fuzdev/special', name: 'special', head_sha: SHA_OLD })
		);
		fake_response = () => ({ stdout: `${SHA_NEW}\n`, code: 0 });

		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_resync',
			params: { slug: 'fuzdev/special' },
			headers: admin.create_session_headers()
		});
		assert.isTrue(res.ok);
		assert.deepStrictEqual(res.result, { previous_head_sha: SHA_OLD, head_sha: SHA_NEW });

		const after = await read_repo_cell_data(get_db(), id);
		assert.strictEqual(after?.head_sha, SHA_NEW);
	});

	test('returns 404 when the repo cell does not exist', async () => {
		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_resync',
			params: { id: ABSENT_UUID },
			headers: admin.create_session_headers()
		});
		assert.isFalse(res.ok);
		assert.include(res.error.message.toLowerCase(), 'repo');
		assert.strictEqual(fake_calls.length, 0);
	});

	test('returns 404 when the slug does not match any cell', async () => {
		await seed_repo_cell(
			get_db(),
			create_pushed_repo_cell_data({ slug: 'fuzdev/exists', name: 'exists' })
		);
		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_resync',
			params: { slug: 'fuzdev/missing' },
			headers: admin.create_session_headers()
		});
		assert.isFalse(res.ok);
		assert.include(res.error.message.toLowerCase(), 'repo');
		assert.strictEqual(fake_calls.length, 0);
	});

	test('rejects providing both id and slug', async () => {
		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_resync',
			params: { id: ABSENT_UUID, slug: 'fuzdev/fuz_app' },
			headers: admin.create_session_headers()
		});
		assert.isFalse(res.ok);
	});

	test('rejects providing neither id nor slug', async () => {
		const res = await rpc_call({
			app: test_app.app,
			path: '/api/rpc',
			method: 'fuz_forge_repo_resync',
			params: {},
			headers: admin.create_session_headers()
		});
		assert.isFalse(res.ok);
	});
});
