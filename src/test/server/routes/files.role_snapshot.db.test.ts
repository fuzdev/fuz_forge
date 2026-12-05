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
 * The revoke lands through the file store's seams (`files_seams.ts`): the
 * upload's after its bytes are stored, and the delete's as its write
 * transaction is asked for — each after admission and before that transaction
 * opens, so no row-lock contention is needed and both run on every driver. A
 * second delete case commits its revoke after the in-transaction cell read,
 * while the delete's transaction is open, which needs a second connection, so
 * it runs on Postgres alone.
 *
 * @module
 */

import { mkdir, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assert, test, beforeAll, afterAll } from 'vitest';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { create_test_extra_actor } from '@fuzdev/fuz_app/testing/db_entities.ts';
import { query_cell_get_by_path } from '@fuzdev/fuz_app/db/cell_queries.ts';
import { ERROR_ROLE_REVOKED } from '@fuzdev/fuz_app/http/error_schemas.ts';

import type { TestApp } from '@fuzdev/fuz_app/testing/test_app.ts';
import type { Db } from '@fuzdev/fuz_app/db/db.ts';

import { describe_db, describe_pg } from '../../db_fixture.ts';
import { build_seamed_files_app, FILES_PATH, type FileSeam } from './files_seams.ts';

const FILE_ROUTE_PATTERN = `${FILES_PATH}/:filename{.+}`;

let disk_root: string;

beforeAll(async () => {
	disk_root = join(tmpdir(), `fuz_forge-files-role-snapshot-${randomBytes(16).toString('hex')}`);
	await mkdir(disk_root, { recursive: true });
});

afterAll(async () => {
	if (disk_root) await rm(disk_root, { recursive: true, force: true });
});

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
		const seam: FileSeam = { at: 'put_stream', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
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
		const seam: FileSeam = { at: 'put_stream', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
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

	test('a delete whose admin grant is revoked before its write transaction opens is refused 403 role_revoked, the cell kept', async () => {
		const db = get_db();
		const seam: FileSeam = { at: 'transaction_open', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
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
	test('an identical re-upload by an admin revoked while it streams is refused 403 role_revoked', async () => {
		// the `unchanged` answer commits its transaction too, so it is held to
		// the snapshot as a write is — it answered 200 before the cell read moved
		// into the transaction
		const db = get_db();
		const seam: FileSeam = { at: 'put_stream', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
		const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
		const bytes = new TextEncoder().encode('the same bytes twice');
		const send = (): Promise<Response> =>
			Promise.resolve(
				test_app.app.request(`${FILES_PATH}/same.txt`, {
					method: 'POST',
					headers: admin.create_session_headers({
						'Content-Type': 'application/octet-stream',
						'Content-Length': String(bytes.length)
					}),
					body: bytes as unknown as BodyInit
				})
			);
		assert.strictEqual((await send()).status, 200);
		const before = await query_cell_get_by_path({ db }, 'files/same.txt');
		assert.ok(before);

		const { grant_id, revoke } = await prepare_revoke(db, test_app, admin);
		seam.armed = revoke;
		const res = await send();
		assert.isNull(seam.armed, 'the seam fired');
		const body = await res.json();
		assert.strictEqual(res.status, 403, JSON.stringify(body));
		assert.deepStrictEqual(body, { error: ERROR_ROLE_REVOKED });
		assert.deepStrictEqual(
			await query_cell_get_by_path({ db }, 'files/same.txt'),
			before,
			'the cell is as it was'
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

	test('a persona without admin is refused 403 beside an admin sibling, and the sibling acts', async () => {
		// the role gate reads the resolved acting actor's own grants — the Rust
		// twin's `a_persona_without_admin_is_refused_though_a_sibling_holds_it`
		const db = get_db();
		const seam: FileSeam = { at: 'put_stream', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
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

// The delete's seam commits a revoke on the pool while its transaction is open,
// which needs a second connection: Postgres only.
describe_pg('a file delete across a revoke of its role snapshot', (get_db) => {
	test('a delete whose admin grant is revoked after its lookup is refused 403 role_revoked, the cell kept', async () => {
		const db = get_db();
		const seam: FileSeam = { at: 'cell_lookup', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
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
});
