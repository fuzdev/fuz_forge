/**
 * The file store's writes under concurrent writers of one file.
 *
 * An upload reads its file's cell inside its write's transaction and decides
 * there: `unchanged`, update, or create — create as well when its update
 * matches no row because a delete committed since the read. A create that
 * loses the path to a concurrent upload (the live-path unique index) is
 * retried once in a fresh transaction, which reads the winner's cell; a
 * second loss answers 409 `cell_path_taken`. A delete reads and soft-deletes
 * in one transaction and answers 404 when a concurrent delete won.
 *
 * The competing write lands through the file store's seams (`files_seams.ts`):
 * after the upload's bytes are stored, which runs on every driver, or right
 * after the write transaction's cell read, which commits on the pool while
 * that transaction is open and so runs on Postgres alone. The Rust twin is
 * `crates/fuz_forge_server/tests/files_concurrency.rs`.
 *
 * @module
 */

import { mkdir, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assert, test, beforeAll, afterAll } from 'vitest';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import type { TestApp, TestAppAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import type { Db } from '@fuzdev/fuz_app/db/db.ts';
import {
	query_cell_create,
	query_cell_delete,
	query_cell_get_by_path
} from '@fuzdev/fuz_app/db/cell_queries.ts';
import { fact_hash_bytes } from '@fuzdev/fuz_util/fact_hash.ts';

import { describe_db, describe_pg } from '../../db_fixture.ts';
import { build_seamed_files_app, FILES_PATH, type FileSeam } from './files_seams.ts';

let disk_root: string;

beforeAll(async () => {
	disk_root = join(tmpdir(), `fuz_forge-files-concurrency-${randomBytes(16).toString('hex')}`);
	await mkdir(disk_root, { recursive: true });
});

afterAll(async () => {
	if (disk_root) await rm(disk_root, { recursive: true, force: true });
});

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const upload = (
	test_app: TestApp,
	admin: TestAppAccount,
	filename: string,
	bytes: Uint8Array
): Promise<Response> =>
	Promise.resolve(
		test_app.app.request(`${FILES_PATH}/${filename}`, {
			method: 'POST',
			headers: admin.create_session_headers({
				'Content-Type': 'application/octet-stream',
				'Content-Length': String(bytes.length)
			}),
			body: bytes as unknown as BodyInit
		})
	);

const delete_file = (
	test_app: TestApp,
	admin: TestAppAccount,
	filename: string
): Promise<Response> =>
	Promise.resolve(
		test_app.app.request(`${FILES_PATH}/${filename}`, {
			method: 'DELETE',
			headers: admin.create_session_headers()
		})
	);

/** Every cell ever written at `files/<filename>`, live or not. */
const cells_at = async (
	db: Db,
	filename: string
): Promise<Array<{ live: boolean; blake3: string }>> =>
	db.query(
		`SELECT deleted_at IS NULL AS live, data->>'blake3' AS blake3 FROM cell
		 WHERE path = $1 ORDER BY created_at, id`,
		[`files/${filename}`]
	);

/** Soft-delete the live cell at `files/<filename>` on the pool, as a committed delete. */
const delete_on_pool = async (db: Db, filename: string): Promise<void> => {
	const cell = await query_cell_get_by_path({ db }, `files/${filename}`);
	assert.ok(cell, 'a live cell to delete');
	assert.ok(await query_cell_delete({ db }, cell.id, {}));
};

/** Create a live file cell at `files/<filename>` on the pool, as a committed create. */
const create_on_pool = async (db: Db, filename: string, bytes: Uint8Array): Promise<void> => {
	await query_cell_create(
		{ db },
		{
			path: `files/${filename}`,
			kind: 'file',
			data: {
				content_type: 'text/plain',
				size: bytes.length,
				blake3: fact_hash_bytes(bytes)
			}
		}
	);
};

describe_db('file store writes across a concurrent writer (every driver)', (get_db) => {
	test("an upload whose file is deleted while it streams creates it, not a lost 'updated'", async () => {
		const db = get_db();
		const seam: FileSeam = { at: 'put_stream', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
		const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
		assert.strictEqual((await upload(test_app, admin, 'gone.txt', encode('first'))).status, 200);

		seam.armed = () => delete_on_pool(db, 'gone.txt');
		const res = await upload(test_app, admin, 'gone.txt', encode('second'));
		assert.isNull(seam.armed, 'the seam fired');
		assert.strictEqual(res.status, 200);
		assert.strictEqual(((await res.json()) as { status: string }).status, 'created');
		assert.deepStrictEqual(await cells_at(db, 'gone.txt'), [
			{ live: false, blake3: fact_hash_bytes(encode('first')) },
			{ live: true, blake3: fact_hash_bytes(encode('second')) }
		]);
	});
});

describe_pg('file store writes across a concurrent writer (Postgres)', (get_db) => {
	test('two first uploads of one name: both 200, one live cell, the loser retried into an update', async () => {
		const db = get_db();
		const seam: FileSeam = { at: 'cell_lookup', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
		const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });

		// the first upload reads no cell; then the second runs whole and creates it
		const raced: { winner: Response | null } = { winner: null };
		seam.armed = async () => {
			raced.winner = await upload(test_app, admin, 'both.txt', encode('winner'));
		};
		const loser = await upload(test_app, admin, 'both.txt', encode('loser'));
		const { winner } = raced;
		assert.ok(winner, 'the seam fired');
		assert.strictEqual(winner.status, 200);
		assert.strictEqual(((await winner.json()) as { status: string }).status, 'created');
		assert.strictEqual(loser.status, 200, JSON.stringify(await loser.clone().json()));
		assert.strictEqual(((await loser.json()) as { status: string }).status, 'updated');
		assert.deepStrictEqual(await cells_at(db, 'both.txt'), [
			{ live: true, blake3: fact_hash_bytes(encode('loser')) }
		]);
	});

	test('an upload whose file is deleted after its in-transaction read creates it', async () => {
		const db = get_db();
		const seam: FileSeam = { at: 'cell_lookup', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
		const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
		assert.strictEqual((await upload(test_app, admin, 'gone.txt', encode('first'))).status, 200);

		// the read finds the cell; the delete commits; the update matches no row
		seam.armed = () => delete_on_pool(db, 'gone.txt');
		const res = await upload(test_app, admin, 'gone.txt', encode('second'));
		assert.isNull(seam.armed, 'the seam fired');
		assert.strictEqual(res.status, 200);
		assert.strictEqual(((await res.json()) as { status: string }).status, 'created');
		assert.deepStrictEqual(await cells_at(db, 'gone.txt'), [
			{ live: false, blake3: fact_hash_bytes(encode('first')) },
			{ live: true, blake3: fact_hash_bytes(encode('second')) }
		]);
	});

	test('an upload that loses the path twice answers 409 cell_path_taken', async () => {
		const db = get_db();
		const seam: FileSeam = { at: 'cell_lookup', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
		const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });

		// first attempt: reads no cell, then a competitor's create commits, so its
		// create conflicts; the retry reads that cell, then the competitor's is
		// deleted and another created, so the retry's update matches no row and
		// its create conflicts too
		seam.armed = async () => {
			await create_on_pool(db, 'taken.txt', encode('one'));
			seam.armed = async () => {
				await delete_on_pool(db, 'taken.txt');
				await create_on_pool(db, 'taken.txt', encode('two'));
			};
		};
		const res = await upload(test_app, admin, 'taken.txt', encode('mine'));
		assert.isNull(seam.armed, 'both seams fired');
		assert.strictEqual(res.status, 409);
		assert.deepStrictEqual(await res.json(), { error: 'cell_path_taken' });
		assert.deepStrictEqual(await cells_at(db, 'taken.txt'), [
			{ live: false, blake3: fact_hash_bytes(encode('one')) },
			{ live: true, blake3: fact_hash_bytes(encode('two')) }
		]);
	});

	test('a delete that loses its file to a concurrent delete answers 404', async () => {
		const db = get_db();
		const seam: FileSeam = { at: 'cell_lookup', armed: null };
		const test_app = await build_seamed_files_app(db, disk_root, seam);
		const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
		assert.strictEqual((await upload(test_app, admin, 'once.txt', encode('bytes'))).status, 200);

		seam.armed = () => delete_on_pool(db, 'once.txt');
		const res = await delete_file(test_app, admin, 'once.txt');
		assert.isNull(seam.armed, 'the seam fired');
		assert.strictEqual(res.status, 404);
		assert.deepStrictEqual(await res.json(), {
			error: 'file_not_found',
			message: 'File not found'
		});
	});
});
