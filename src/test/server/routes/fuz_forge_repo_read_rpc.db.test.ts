/**
 * Tests for the read-side repo RPC handlers `fuz_forge_repo_find` and
 * `fuz_forge_repo_get` (`src/lib/server/routes/fuz_forge_repo_read.ts`).
 *
 * The standard RPC round-trip + auth attack surface suites already
 * cover authz and output-schema validity for every spec; this file
 * targets the handler-specific paths those suites can't reach:
 *
 *   - empty list / 404 when no repo cells exist
 *   - malformed cell data → skip-and-warn on list / 404 on get, the warning
 *     quoting the cell's path
 *   - hook_secret_hash never appears in any response payload
 *   - id lookup (cell-id UUID) and slug lookup (`repos/<slug>` path)
 *
 * @module
 */

import { assert, describe, test, beforeEach } from 'vitest';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { create_mock_runtime } from '@fuzdev/fuz_app/runtime/mock.ts';
import { rpc_call } from '@fuzdev/fuz_app/testing/rpc_helpers.ts';
import type { TestApp, TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { repo_cell_path } from '#lib/fuz_forge/repo/plan_repo.ts';
import { query_cell_create } from '@fuzdev/fuz_app/db/cell_queries.ts';

import { describe_db } from '../../db_fixture.ts';
import { create_fuz_forge_admin_test_app } from './fuz_forge_test_helpers.ts';
import {
	ABSENT_UUID,
	create_fake_spawn_collect,
	create_repo_cell_data,
	seed_repo_cell
} from './repo_cell_test_helpers.ts';

/**
 * Seed a cell with deliberately wrong-shape `data` so we can exercise
 * the narrow-failure branch. `query_cell_create` only types `data` as
 * `Json`, so casting through `unknown` is the cleanest way to plant a
 * cell that `narrow_repo_cell_data` will reject. `slug` is the
 * `repos/<slug>` path component (the bad data has no usable slug).
 */
const seed_malformed_repo_cell = async (
	get_db: () => import('@fuzdev/fuz_app/db/db.ts').Db,
	slug: string
): Promise<string> => {
	const deps = { db: get_db() };
	const cell = await query_cell_create(deps, {
		path: repo_cell_path(slug),
		data: { not: 'a valid RepoCellData shape' },
		kind: 'repo'
	});
	return cell.id;
};

describe_db('fuz_forge_repo_find / fuz_forge_repo_get', (get_db) => {
	let test_app: TestApp;
	let admin: TestAccount;
	/** The lines the handlers logged as warnings. */
	let warnings: Array<string>;

	beforeEach(async () => {
		warnings = [];
		test_app = await create_fuz_forge_admin_test_app(get_db, {
			rpc_deps: {
				runtime: create_mock_runtime(),
				spawn_collect: create_fake_spawn_collect(() => ({ code: 0 })).spawn_collect,
				log: new Logger('test', {
					level: 'warn',
					console: {
						error: (...args) => console.error(...args),
						warn: (...args) => warnings.push(args.join(' ')),
						log: () => {}
					}
				})
			}
		});
	});

	beforeEach(async () => {
		admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
	});

	describe('fuz_forge_repo_find', () => {
		test('returns empty list when no repos exist', async () => {
			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_find',
				params: {},
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			assert.deepStrictEqual(res.result, { repos: [] });
		});

		test('returns one entry per cell, omitting hook_secret_hash', async () => {
			await seed_repo_cell(get_db(), create_repo_cell_data({ head_sha: 'abc123' }));
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({ slug: 'fuzdev/fuz_css', name: 'fuz_css' })
			);

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_find',
				params: {},
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			const { repos } = res.result as { repos: Array<Record<string, unknown>> };
			assert.strictEqual(repos.length, 2);
			const slugs = repos.map((r) => r.slug as string).sort((a, b) => a.localeCompare(b));
			assert.deepStrictEqual(slugs, ['fuzdev/fuz_app', 'fuzdev/fuz_css']);

			// hook_secret_hash must never appear in the wire payload — Object.values
			// catches it even if a field rename slipped past the schema.
			const serialized = JSON.stringify(res.result);
			assert.notInclude(serialized, 'secret-must-not-leak');
			assert.notInclude(serialized, 'hook_secret');

			const fuz_app_row = repos.find((r) => r.slug === 'fuzdev/fuz_app')!;
			assert.strictEqual(fuz_app_row.name, 'fuz_app');
			assert.strictEqual(fuz_app_row.default_branch, 'main');
			assert.strictEqual(fuz_app_row.head_sha, 'abc123');
			assert.strictEqual(typeof fuz_app_row.id, 'string');
			assert.strictEqual(typeof fuz_app_row.created_at, 'string');
			assert.strictEqual(typeof fuz_app_row.updated_at, 'string');
		});

		test('skips malformed cells and still returns valid ones', async () => {
			await seed_repo_cell(get_db(), create_repo_cell_data());
			await seed_malformed_repo_cell(get_db, 'bad/repo');

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_find',
				params: {},
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			const { repos } = res.result as { repos: Array<{ slug: string }> };
			assert.strictEqual(repos.length, 1);
			assert.strictEqual(repos[0]!.slug, 'fuzdev/fuz_app');
		});
	});

	describe('the warning for a malformed cell', () => {
		test.each([
			['fuz_forge_repo_find', 'skipping malformed cell'],
			['fuz_forge_repo_get', 'malformed cell'],
			// any method that goes through `resolve_repo_cell`
			['fuz_forge_repo_log', 'malformed cell']
		])('%s quotes the path on one line', async (method, message) => {
			// the cell layer holds a path to no grammar, so an admin can write this one
			const cell = await query_cell_create(
				{ db: get_db() },
				{
					path: 'repos/a\n[test] forged\u001b[2J',
					data: { not: 'a valid RepoCellData shape' },
					kind: 'repo'
				}
			);
			await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method,
				params: method === 'fuz_forge_repo_find' ? {} : { id: cell.id },
				headers: admin.create_session_headers()
			});
			assert.lengthOf(warnings, 1);
			assert.include(
				warnings[0],
				`[${method}] ${message} ${cell.id} (path="repos/a\\u000a[test] forged\\u001b[2J")`
			);
		});

		test('a cell with no path reads null, unquoted', async () => {
			const cell = await query_cell_create(
				{ db: get_db() },
				{ path: null, data: create_repo_cell_data(), kind: 'repo' }
			);
			for (const method of ['fuz_forge_repo_get', 'fuz_forge_repo_log']) {
				warnings.length = 0;
				await rpc_call({
					app: test_app.app,
					path: '/api/rpc',
					method,
					params: { id: cell.id },
					headers: admin.create_session_headers()
				});
				assert.lengthOf(warnings, 1);
				assert.include(warnings[0], `[${method}] malformed cell ${cell.id} (path=null)`);
			}
		});
	});

	describe('fuz_forge_repo_get', () => {
		test('returns 404 when the repo does not exist', async () => {
			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_get',
				params: { id: ABSENT_UUID },
				headers: admin.create_session_headers()
			});
			assert.isFalse(res.ok);
			// jsonrpc_errors.not_found maps to JSON-RPC error code -32004 (resource_not_found).
			// We only assert the message carries the reason — the numeric code is
			// covered by the standard surface suite.
			assert.include(res.error.message.toLowerCase(), 'repo');
		});

		test('returns the repo when the cell exists', async () => {
			const cell_id = await seed_repo_cell(get_db(), create_repo_cell_data({ head_sha: 'abc123' }));

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_get',
				params: { id: cell_id },
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			const { repo } = res.result as { repo: Record<string, unknown> };
			assert.strictEqual(repo.id, cell_id);
			assert.strictEqual(repo.slug, 'fuzdev/fuz_app');
			assert.strictEqual(repo.head_sha, 'abc123');
			// hook_secret_hash stays server-side.
			const serialized = JSON.stringify(res.result);
			assert.notInclude(serialized, 'secret-must-not-leak');
			assert.notInclude(serialized, 'hook_secret');
		});

		test('returns 404 when the cell is missing', async () => {
			// Seed a different cell so one exists, but the requested id doesn't.
			await seed_repo_cell(get_db(), create_repo_cell_data({ slug: 'other/repo', name: 'repo' }));

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_get',
				params: { id: ABSENT_UUID },
				headers: admin.create_session_headers()
			});
			assert.isFalse(res.ok);
			assert.include(res.error.message.toLowerCase(), 'repo');
		});

		test('returns 404 when the cell exists but is malformed', async () => {
			const cell_id = await seed_malformed_repo_cell(get_db, 'fuzdev/fuz_app');

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_get',
				params: { id: cell_id },
				headers: admin.create_session_headers()
			});
			assert.isFalse(res.ok);
			assert.include(res.error.message.toLowerCase(), 'repo');
		});

		test('returns 404 for a cell of another kind at a repo path, by id and by slug', async () => {
			const cell = await query_cell_create(
				{ db: get_db() },
				{
					path: repo_cell_path('fuzdev/fuz_app'),
					data: create_repo_cell_data(),
					kind: 'collection'
				}
			);
			for (const params of [{ id: cell.id }, { slug: 'fuzdev/fuz_app' }]) {
				const res = await rpc_call({
					app: test_app.app,
					path: '/api/rpc',
					method: 'fuz_forge_repo_get',
					params,
					headers: admin.create_session_headers()
				});
				assert.isFalse(res.ok, JSON.stringify(params));
				assert.include(res.error.message.toLowerCase(), 'repo');
			}
		});

		test('looks up by slug when slug is provided', async () => {
			const cell_id = await seed_repo_cell(get_db(), create_repo_cell_data({ head_sha: 'abc123' }));

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_get',
				params: { slug: 'fuzdev/fuz_app' },
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			const { repo } = res.result as { repo: Record<string, unknown> };
			assert.strictEqual(repo.id, cell_id);
			assert.strictEqual(repo.slug, 'fuzdev/fuz_app');
			assert.strictEqual(repo.head_sha, 'abc123');
		});

		test('mixed-case slug resolves the lowercase-stored cell (case-insensitive)', async () => {
			// Cell is stored at the lowercase slug; request it with a mixed-case
			// slug. The `RepoSlug` schema folds the input to lowercase, so the
			// `repos/<slug>` cell-path lookup matches the lowercase-stored cell.
			const cell_id = await seed_repo_cell(get_db(), create_repo_cell_data({ head_sha: 'abc123' }));

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_get',
				params: { slug: 'FuzDev/Fuz_App' },
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			const { repo } = res.result as { repo: Record<string, unknown> };
			assert.strictEqual(repo.id, cell_id);
			assert.strictEqual(repo.slug, 'fuzdev/fuz_app');
			assert.strictEqual(repo.head_sha, 'abc123');
		});

		test('returns 404 when slug does not match any cell', async () => {
			await seed_repo_cell(get_db(), create_repo_cell_data());

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_get',
				params: { slug: 'fuzdev/missing' },
				headers: admin.create_session_headers()
			});
			assert.isFalse(res.ok);
			assert.include(res.error.message.toLowerCase(), 'repo');
		});

		test('rejects providing both id and slug', async () => {
			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_get',
				params: { id: ABSENT_UUID, slug: 'fuzdev/fuz_app' },
				headers: admin.create_session_headers()
			});
			assert.isFalse(res.ok);
		});

		test('rejects providing neither id nor slug', async () => {
			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_get',
				params: {},
				headers: admin.create_session_headers()
			});
			assert.isFalse(res.ok);
		});
	});

	describe('fuz_forge_repo_find filters', () => {
		test('slug_prefix filters to slugs starting with the prefix', async () => {
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({ slug: 'fuzdev/fuz_app', name: 'fuz_app' })
			);
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({ slug: 'fuzdev/fuz_css', name: 'fuz_css' })
			);
			await seed_repo_cell(get_db(), create_repo_cell_data({ slug: 'other/repo', name: 'repo' }));

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_find',
				params: { slug_prefix: 'fuzdev/' },
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			const { repos } = res.result as { repos: Array<{ slug: string }> };
			assert.strictEqual(repos.length, 2);
			const slugs = repos.map((r) => r.slug).sort((a, b) => a.localeCompare(b));
			assert.deepStrictEqual(slugs, ['fuzdev/fuz_app', 'fuzdev/fuz_css']);
		});

		test('slug_prefix is case-sensitive (mixed-case prefix matches nothing)', async () => {
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({ slug: 'fuzdev/fuz_app', name: 'fuz_app' })
			);
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({ slug: 'fuzdev/fuz_css', name: 'fuz_css' })
			);
			await seed_repo_cell(get_db(), create_repo_cell_data({ slug: 'other/repo', name: 'repo' }));

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_find',
				// Slugs are lowercase-canonical and the prefix match is exact +
				// case-sensitive (the documented contract, held to cross-backend
				// parity), so an uppercase prefix matches nothing.
				params: { slug_prefix: 'FuzDev/' },
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			const { repos } = res.result as { repos: Array<{ slug: string }> };
			assert.strictEqual(repos.length, 0);
		});

		test('since filters to repos pushed at or after the timestamp', async () => {
			const old_push = '2026-01-01T00:00:00Z';
			const recent_push = '2026-05-01T00:00:00Z';
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({ slug: 'org/old', name: 'old', last_pushed_at: old_push })
			);
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({ slug: 'org/recent', name: 'recent', last_pushed_at: recent_push })
			);
			// A repo that's never been pushed — should be excluded when `since` is set.
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({ slug: 'org/never', name: 'never', last_pushed_at: null })
			);

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_find',
				params: { since: '2026-04-01T00:00:00.000Z' },
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			const { repos } = res.result as { repos: Array<{ slug: string }> };
			assert.strictEqual(repos.length, 1);
			assert.strictEqual(repos[0]!.slug, 'org/recent');
		});

		test('slug_prefix and since combine', async () => {
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({
					slug: 'fuzdev/a',
					name: 'a',
					last_pushed_at: '2026-05-01T00:00:00Z'
				})
			);
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({
					slug: 'fuzdev/b',
					name: 'b',
					last_pushed_at: '2026-01-01T00:00:00Z'
				})
			);
			await seed_repo_cell(
				get_db(),
				create_repo_cell_data({
					slug: 'other/c',
					name: 'c',
					last_pushed_at: '2026-05-01T00:00:00Z'
				})
			);

			const res = await rpc_call({
				app: test_app.app,
				path: '/api/rpc',
				method: 'fuz_forge_repo_find',
				params: { slug_prefix: 'fuzdev/', since: '2026-04-01T00:00:00.000Z' },
				headers: admin.create_session_headers()
			});
			assert.isTrue(res.ok);
			const { repos } = res.result as { repos: Array<{ slug: string }> };
			assert.strictEqual(repos.length, 1);
			assert.strictEqual(repos[0]!.slug, 'fuzdev/a');
		});
	});
});
