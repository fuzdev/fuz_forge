/**
 * A repo's hook secret across a rotation that lands while another write of the repo's
 * cell is under way: the rotated digest stands, and the old secret stays refused.
 *
 * The first suite lands the rotation right after the push callback's read, on every
 * engine. The Postgres one holds a competing write uncommitted until the request waits on
 * its row, and commits it then, so the order comes from the lock. The Rust twin is
 * `crates/fuz_forge_server/tests/repo_rpc.rs`.
 *
 * @module
 */

import { assert, beforeEach, test } from 'vitest';
import type { Db } from '@fuzdev/fuz_app/db/db.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_mock_runtime } from '@fuzdev/fuz_app/runtime/mock.ts';
import { rpc_call } from '@fuzdev/fuz_app/testing/rpc_helpers.ts';
import type { TestAccount, TestApp } from '@fuzdev/fuz_app/testing/test_app.ts';

import { hash_hook_secret } from '#lib/server/routes/fuz_forge_repo_cell.ts';
import { describe_db, describe_pg } from '../../db_fixture.ts';
import { create_fuz_forge_admin_test_app } from './fuz_forge_test_helpers.ts';
import {
	create_fake_spawn_collect,
	create_pushed_repo_cell_data,
	read_repo_cell_data,
	seed_repo_cell
} from './repo_cell_test_helpers.ts';

const OLD_SECRET = 'old-secret';
const SHA_OLD = 'a'.repeat(40);
const SHA_NEW = 'b'.repeat(40);

let test_app: TestApp;
let admin: TestAccount;
/** Runs once, right after the callback route's next read. */
let after_callback_read: (() => Promise<void>) | null;
let broadcasts: number;

const build = async (get_db: () => Db): Promise<void> => {
	after_callback_read = null;
	broadcasts = 0;
	const db = get_db();
	const seamed_db = new Proxy(db, {
		get: (target, key) => {
			if (key === 'query_one') {
				return async (...args: Parameters<Db['query_one']>) => {
					const row = await target.query_one(...args);
					const seam = after_callback_read;
					after_callback_read = null;
					await seam?.();
					return row;
				};
			}
			const value = Reflect.get(target, key, target);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	const runtime = create_mock_runtime();
	runtime.mock_env.set('FUZ_FORGE_REPO_STORE_PATH', '/test/repos');
	test_app = await create_fuz_forge_admin_test_app(get_db, {
		route_deps: () => ({
			repo_internal: {
				query_deps: { db: seamed_db },
				broadcast: {
					fuz_forge_repo_updated: async () => {
						broadcasts++;
					}
				}
			}
		}),
		rpc_deps: {
			runtime,
			// `chmod`, and the `show-ref` of a resync
			spawn_collect: create_fake_spawn_collect(() => ({ stdout: SHA_NEW, code: 0 })).spawn_collect
		},
		app_options: {
			proxy: { trusted_proxies: ['127.0.0.1'], get_connection_ip: () => '127.0.0.1' }
		}
	});
	admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
};

const seed = (db: Db): Promise<Uuid> =>
	seed_repo_cell(
		db,
		create_pushed_repo_cell_data({
			hook_secret_hash: hash_hook_secret(OLD_SECRET),
			head_sha: SHA_OLD
		})
	);

const rpc = async (method: string, id: string): Promise<void> => {
	const res = await rpc_call({
		app: test_app.app,
		path: '/api/rpc',
		method,
		params: { id },
		headers: admin.create_session_headers()
	});
	assert.isTrue(res.ok, JSON.stringify(res));
};

/** The post-receive callback of a push to `main`, with the old secret. */
const push_callback = async (repo_id: string): Promise<number> => {
	const res = await test_app.app.request('/internal/repo-receive-callback', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-FuzForge-Repo-Secret': OLD_SECRET },
		body: JSON.stringify({
			repo_id,
			updates: [{ old: SHA_OLD, new: SHA_NEW, ref: 'refs/heads/main' }],
			pushed_by: null,
			push_username: null
		})
	});
	return res.status;
};

describe_db('a push callback across a rotation', (get_db) => {
	beforeEach(() => build(get_db));

	test('is refused, and leaves the rotated secret in place', async () => {
		const id = await seed(get_db());
		let rotated: unknown;
		after_callback_read = async () => {
			await rpc('fuz_forge_repo_rotate_secret', id);
			rotated = await read_repo_cell_data(get_db(), id);
		};

		const status = await push_callback(id);
		assert.isDefined(rotated, 'the rotation ran');
		assert.deepEqual(await read_repo_cell_data(get_db(), id), rotated);
		assert.strictEqual(status, 401);
		assert.strictEqual(broadcasts, 0);
		assert.strictEqual(await push_callback(id), 401, 'the old secret stays refused');
	});
});

/**
 * Runs `second` while `first` is done but uncommitted, and commits `first` once `second`
 * waits on its lock, or has finished without waiting.
 */
const race = async <T>(
	db: Db,
	first: (tx: Db) => Promise<unknown>,
	second: () => Promise<T>
): Promise<T> => {
	const second_run = { done: false };
	let result: Promise<T> | undefined;
	await db.transaction(async (tx) => {
		await first(tx);
		result = second().finally(() => {
			second_run.done = true;
		});
		result.catch(() => undefined);
		const holder = await tx.query_one<{ pid: number }>('SELECT pg_backend_pid() AS pid');
		while (!second_run.done) {
			const waiting = await db.query_one(
				'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
				[holder!.pid]
			);
			if (waiting) break;
		}
	});
	return result!;
};

const merge_data = (id: string, patch: Record<string, unknown>) => (tx: Db) =>
	tx.query('UPDATE cell SET data = data || $2::jsonb WHERE id = $1', [id, JSON.stringify(patch)]);

describe_pg('a repo cell written across a competing write', (get_db) => {
	const ROTATED = hash_hook_secret('new-secret');

	beforeEach(() => build(get_db));

	test('a push callback that waited on a rotation is refused', async () => {
		const id = await seed(get_db());
		const status = await race(get_db(), merge_data(id, { hook_secret_hash: ROTATED }), () =>
			push_callback(id)
		);
		assert.strictEqual(status, 401);
		const after = await read_repo_cell_data(get_db(), id);
		assert.ok(after);
		assert.strictEqual(after.hook_secret_hash, ROTATED);
		assert.strictEqual(after.head_sha, SHA_OLD);
		assert.strictEqual(broadcasts, 0);
	});

	test('a push callback keeps what another write put beside the push', async () => {
		const id = await seed(get_db());
		const status = await race(get_db(), merge_data(id, { another_key: 1 }), () =>
			push_callback(id)
		);
		assert.strictEqual(status, 200);
		const after = await read_repo_cell_data(get_db(), id);
		assert.ok(after);
		assert.strictEqual(after.head_sha, SHA_NEW);
		assert.propertyVal(after, 'another_key', 1);
	});

	test('a resync keeps the secret of a rotation it waited on', async () => {
		const id = await seed(get_db());
		await race(get_db(), merge_data(id, { hook_secret_hash: ROTATED }), () =>
			rpc('fuz_forge_repo_resync', id)
		);
		const after = await read_repo_cell_data(get_db(), id);
		assert.ok(after);
		assert.strictEqual(after.hook_secret_hash, ROTATED);
		assert.strictEqual(after.head_sha, SHA_NEW);
	});

	test('a rotation keeps the push it waited on', async () => {
		const id = await seed(get_db());
		await race(get_db(), merge_data(id, { head_sha: SHA_NEW }), () =>
			rpc('fuz_forge_repo_rotate_secret', id)
		);
		const after = await read_repo_cell_data(get_db(), id);
		assert.ok(after);
		assert.strictEqual(after.head_sha, SHA_NEW);
		assert.notStrictEqual(after.hook_secret_hash, hash_hook_secret(OLD_SECRET));
	});
});
