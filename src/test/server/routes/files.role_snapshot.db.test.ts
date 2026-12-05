/**
 * The file store's mutations are held to the acting actor's authority: its own
 * `admin` grant at the role gate, and its whole role snapshot at the commit.
 *
 * Upload and delete are `transaction: false` routes (the upload streams its
 * bytes outside any transaction), so each opens its cell write's transaction
 * through `transaction_with_post_commit_rollback`, which runs the spine's role
 * snapshot reconfirm last before the commit. A revoke of any grant of the
 * acting actor's snapshot — `admin` or another role — that commits after the
 * route was admitted but before the cell write commits must refuse the write
 * 403 `role_revoked`, leave the cell as it was, and leave the one
 * `role_snapshot_refused` audit row the dispatcher records. The role gate
 * itself reads the acting actor's own grants, so a persona without `admin` is
 * refused beside an admin sibling.
 *
 * The revoke lands through a seam each route already crosses between
 * admission and the cell write: the upload's `put_stream` (the injected fact
 * store), and the delete's cell lookup (the injected `query_deps`, a `Db` over
 * the same client that revokes after the lookup answers). The revoke commits
 * before the cell write's transaction opens, so no row-lock contention is
 * needed and the suite runs on every driver.
 *
 * @module
 */

import { mkdir, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assert, test, beforeAll, afterAll } from 'vitest';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { create_test_app, type TestApp } from '@fuzdev/fuz_app/testing/test_app.ts';
import { create_test_extra_actor } from '@fuzdev/fuz_app/testing/db_entities.ts';
import { create_node_runtime } from '@fuzdev/fuz_app/runtime/node.ts';
import type { AppServerContext } from '@fuzdev/fuz_app/server/app_server_context.ts';
import { Db } from '@fuzdev/fuz_app/db/db.ts';
import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import { PgFactStore } from '@fuzdev/fuz_app/db/fact_store.ts';
import { query_cell_get_by_path } from '@fuzdev/fuz_app/db/cell_queries.ts';
import { ERROR_ROLE_REVOKED } from '@fuzdev/fuz_app/http/error_schemas.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { FUZ_FORGE_SESSION_COOKIE_NAME } from '#lib/server/routes/account.ts';
import { create_fuz_forge_app_route_specs } from '#lib/server/routes/fuz_forge_route_specs.ts';

import { describe_db } from '../../db_fixture.ts';
import { test_file_route_deps, test_audit_sse_deps } from './fuz_forge_test_helpers.ts';

const FILES_PATH = '/api/fuz_forge/files';
const FILE_ROUTE_PATTERN = `${FILES_PATH}/:filename{.+}`;

let disk_root: string;

beforeAll(async () => {
	disk_root = join(tmpdir(), `fuz_forge-files-role-snapshot-${randomBytes(16).toString('hex')}`);
	await mkdir(disk_root, { recursive: true });
});

afterAll(async () => {
	if (disk_root) await rm(disk_root, { recursive: true, force: true });
});

const runtime = create_node_runtime([]);
const log = new Logger('test-files-role-snapshot', { level: 'off' });

/** Where a seam fires: after the upload's `put_stream`, or after a file-cell lookup. */
type SeamPoint = 'put_stream' | 'cell_lookup';

/** The seam the test arms: run once, between the route's admission and its cell write. */
interface RevokeSeam {
	at: SeamPoint;
	armed: (() => Promise<void>) | null;
}

const fire = async (seam: RevokeSeam, point: SeamPoint): Promise<void> => {
	if (seam.at !== point) return;
	const revoke = seam.armed;
	seam.armed = null;
	if (revoke) await revoke();
};

/**
 * The forge app with its file store's two seams: `put_stream` fires after the
 * bytes are stored, and the files' `query_deps` fires after the file-cell lookup.
 */
const build_test_app = async (get_db: () => Db, seam: RevokeSeam): Promise<TestApp> => {
	const create_route_specs = (ctx: AppServerContext) => {
		const query_deps: QueryDeps = { db: ctx.deps.db };
		const fact_store = new PgFactStore({ deps: query_deps, disk_root, fs: runtime, log });
		const put_stream = fact_store.put_stream.bind(fact_store);
		fact_store.put_stream = async (...args) => {
			const outcome = await put_stream(...args);
			await fire(seam, 'put_stream');
			return outcome;
		};
		const pool = ctx.deps.db;
		const seamed_db = new Db({
			client: {
				query: async (text, values) => {
					const result = await pool.client.query(text, values);
					if (/FROM cell\s+WHERE path = \$1/.test(text)) await fire(seam, 'cell_lookup');
					return result as never;
				}
			},
			transaction: (fn) => pool.transaction(fn)
		});
		return create_fuz_forge_app_route_specs(ctx, {
			audit_sse: test_audit_sse_deps(),
			fuz_forge: { runtime, query_deps, seed_from_allow_private_hosts: false, log },
			files: test_file_route_deps({
				query_deps: { db: seamed_db },
				max_upload_bytes: 16 * 1024 * 1024,
				fact_store
			}),
			repo_git: { runtime, query_deps, spawn_streaming: undefined, log },
			repo_internal: {
				query_deps,
				broadcast: {
					fuz_forge_run_created: async () => undefined,
					fuz_forge_run_updated: async () => undefined,
					fuz_forge_repo_updated: async () => undefined
				} as never,
				log
			},
			version: '0.0.0-test',
			get_uptime_ms: () => 0,
			facts_dir: disk_root
		});
	};
	return create_test_app({
		session_cookie_name: FUZ_FORGE_SESSION_COOKIE_NAME,
		create_route_specs,
		db: get_db()
	});
};

/** The admin actor's active grant of `role` and a revoke of it, as a spine writes one. */
const prepare_revoke = async (
	db: Db,
	test_app: TestApp,
	admin: { account: { id: string }; actor: { id: string } },
	role: string = ROLE_ADMIN
): Promise<{ grant_id: string; revoke: () => Promise<void> }> => {
	const grant = await db.query_one<{ id: string }>(
		`SELECT id FROM role_grant WHERE actor_id = $1 AND role = $2 AND revoked_at IS NULL`,
		[admin.actor.id, role]
	);
	assert.ok(grant);
	return {
		grant_id: grant.id,
		revoke: () =>
			db.transaction(async (tx) => {
				await tx.query(`SELECT id FROM account WHERE id = $1 FOR NO KEY UPDATE`, [
					admin.account.id
				]);
				await tx.query(`UPDATE role_grant SET revoked_at = NOW(), revoked_by = $2 WHERE id = $1`, [
					grant.id,
					test_app.backend.actor.id
				]);
			})
	};
};

const refusal_rows = async (
	db: Db
): Promise<Array<{ outcome: string; account_id: string | null; metadata: unknown }>> =>
	db.query(
		`SELECT outcome, account_id, metadata FROM audit_log
		 WHERE event_type = 'role_snapshot_refused' ORDER BY seq`
	);

/**
 * A role the acting admin also holds that the file routes never gate on — in
 * its role snapshot all the same. A grant row names any role, so the name
 * needs no registry entry.
 */
const OTHER_ROLE = 'participant';

describe_db("file store mutations held to the acting actor's role snapshot", (get_db) => {
	test('an upload whose admin grant is revoked while it streams is refused 403 role_revoked, no cell', async () => {
		const db = get_db();
		const seam: RevokeSeam = { at: 'put_stream', armed: null };
		const test_app = await build_test_app(get_db, seam);
		const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
		const { grant_id, revoke } = await prepare_revoke(db, test_app, admin);

		const bytes = new TextEncoder().encode('streamed across a revoke');
		seam.armed = revoke;
		const res = await test_app.app.request(`${FILES_PATH}/revoked.txt`, {
			method: 'POST',
			headers: admin.create_session_headers({
				'Content-Type': 'application/octet-stream',
				'Content-Length': String(bytes.length)
			}),
			body: bytes as unknown as BodyInit
		});
		assert.isNull(seam.armed, 'the seam fired');
		const body = await res.json();
		assert.strictEqual(res.status, 403, JSON.stringify(body));
		assert.deepStrictEqual(body, { error: ERROR_ROLE_REVOKED });

		assert.isNull(
			await query_cell_get_by_path({ db }, 'files/revoked.txt'),
			'the cell write rolled back'
		);
		assert.deepStrictEqual(await refusal_rows(db), [
			{
				outcome: 'failure',
				account_id: admin.account.id,
				metadata: {
					surface: 'route',
					name: `POST ${FILE_ROUTE_PATTERN}`,
					revoked_grant_ids: [grant_id]
				}
			}
		]);
	});

	test('an upload across a revoke of a non-admin grant of the acting admin is refused 403 role_revoked', async () => {
		// the snapshot is every grant the acting actor was admitted holding, not
		// only the `admin` one the role gate read — the Rust twin's
		// `an_upload_across_a_revoke_of_another_grant_of_the_acting_actor_is_refused`
		const db = get_db();
		const seam: RevokeSeam = { at: 'put_stream', armed: null };
		const test_app = await build_test_app(get_db, seam);
		const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
		await db.query(`INSERT INTO role_grant (actor_id, role) VALUES ($1, $2)`, [
			admin.actor.id,
			OTHER_ROLE
		]);
		const { grant_id, revoke } = await prepare_revoke(db, test_app, admin, OTHER_ROLE);

		const bytes = new TextEncoder().encode('streamed across a revoke');
		seam.armed = revoke;
		const res = await test_app.app.request(`${FILES_PATH}/revoked.txt`, {
			method: 'POST',
			headers: admin.create_session_headers({
				'Content-Type': 'application/octet-stream',
				'Content-Length': String(bytes.length)
			}),
			body: bytes as unknown as BodyInit
		});
		assert.isNull(seam.armed, 'the seam fired');
		const body = await res.json();
		assert.strictEqual(res.status, 403, JSON.stringify(body));
		assert.deepStrictEqual(body, { error: ERROR_ROLE_REVOKED });
		assert.isNull(
			await query_cell_get_by_path({ db }, 'files/revoked.txt'),
			'the cell write rolled back'
		);
		assert.deepStrictEqual(await refusal_rows(db), [
			{
				outcome: 'failure',
				account_id: admin.account.id,
				metadata: {
					surface: 'route',
					name: `POST ${FILE_ROUTE_PATTERN}`,
					revoked_grant_ids: [grant_id]
				}
			}
		]);
	});

	test('a delete whose admin grant is revoked after its lookup is refused 403 role_revoked, the cell kept', async () => {
		const db = get_db();
		const seam: RevokeSeam = { at: 'cell_lookup', armed: null };
		const test_app = await build_test_app(get_db, seam);
		const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });

		const bytes = new TextEncoder().encode('kept across a revoke');
		const uploaded = await test_app.app.request(`${FILES_PATH}/kept.txt`, {
			method: 'POST',
			headers: admin.create_session_headers({
				'Content-Type': 'application/octet-stream',
				'Content-Length': String(bytes.length)
			}),
			body: bytes as unknown as BodyInit
		});
		assert.strictEqual(uploaded.status, 200);

		const { grant_id, revoke } = await prepare_revoke(db, test_app, admin);
		seam.armed = revoke;
		const res = await test_app.app.request(`${FILES_PATH}/kept.txt`, {
			method: 'DELETE',
			headers: admin.create_session_headers()
		});
		assert.isNull(seam.armed, 'the seam fired');
		const body = await res.json();
		assert.strictEqual(res.status, 403, JSON.stringify(body));
		assert.deepStrictEqual(body, { error: ERROR_ROLE_REVOKED });

		const cell = await query_cell_get_by_path({ db }, 'files/kept.txt');
		assert.ok(cell, 'the soft-delete rolled back');
		assert.isNull(cell.deleted_at);
		assert.deepStrictEqual(await refusal_rows(db), [
			{
				outcome: 'failure',
				account_id: admin.account.id,
				metadata: {
					surface: 'route',
					name: `DELETE ${FILE_ROUTE_PATTERN}`,
					revoked_grant_ids: [grant_id]
				}
			}
		]);
	});

	test('a persona without admin is refused 403 beside an admin sibling, and the sibling acts', async () => {
		// the role gate reads the resolved acting actor's own grants — the Rust
		// twin's `a_persona_without_admin_is_refused_though_a_sibling_holds_it`
		const db = get_db();
		const seam: RevokeSeam = { at: 'put_stream', armed: null };
		const test_app = await build_test_app(get_db, seam);
		const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
		const persona = await create_test_extra_actor(db, admin.account.id, 'persona');
		const send = (method: string, filename: string, acting: string): Promise<Response> =>
			Promise.resolve(
				test_app.app.request(`${FILES_PATH}/${filename}?acting=${acting}`, {
					method,
					headers: admin.create_session_headers({ 'Content-Type': 'application/octet-stream' }),
					...(method === 'POST' ? { body: 'bytes' } : null)
				})
			);
		const insufficient = { error: 'insufficient_permissions', required_roles: [ROLE_ADMIN] };

		const refused = await send('POST', 'persona.txt', persona.id);
		assert.strictEqual(refused.status, 403);
		assert.deepStrictEqual(await refused.json(), insufficient);
		assert.isNull(await query_cell_get_by_path({ db }, 'files/persona.txt'));

		const uploaded = await send('POST', 'kept.txt', admin.actor.id);
		assert.strictEqual(uploaded.status, 200, 'the admin sibling acts');

		const refused_delete = await send('DELETE', 'kept.txt', persona.id);
		assert.strictEqual(refused_delete.status, 403);
		assert.deepStrictEqual(await refused_delete.json(), insufficient);
		const cell = await query_cell_get_by_path({ db }, 'files/kept.txt');
		assert.ok(cell);
		assert.isNull(cell.deleted_at);
		assert.deepStrictEqual(await refusal_rows(db), []);
	});
});
