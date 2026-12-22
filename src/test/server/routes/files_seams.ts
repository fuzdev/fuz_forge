/**
 * The file store's test seams: a forge app whose upload and delete let a test
 * land one database event at a chosen step of the request.
 *
 * - `put_stream` fires after the upload's bytes are stored, before its cell
 *   write's transaction opens.
 * - `transaction_open` fires as the next transaction is asked for, before it
 *   begins — for a delete, between its admission and its write's transaction.
 *   It runs on every driver: nothing else is open on the database then.
 * - `cell_lookup` fires inside the cell write's transaction, right after its
 *   read of the file cell by path — on the pool, so what it writes commits
 *   while that transaction is open.
 *
 * A seam fires once: arming it is setting `armed`, and firing clears it.
 *
 * @module
 */

import type { TestApp } from '@fuzdev/fuz_app/testing/test_app.ts';
import { create_node_runtime } from '@fuzdev/fuz_app/runtime/node.ts';
import { Db, no_nested_transaction } from '@fuzdev/fuz_app/db/db.ts';
import { PgFactStore } from '@fuzdev/fuz_app/db/fact_store.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { create_fuz_forge_test_app } from './fuz_forge_test_helpers.ts';

/** Where a seam fires (module doc). */
export type FileSeamPoint = 'put_stream' | 'transaction_open' | 'cell_lookup';

/** One seam, fired once at `at` when armed. */
export interface FileSeam {
	at: FileSeamPoint;
	armed: (() => Promise<void>) | null;
}

const fire = async (seam: FileSeam, point: FileSeamPoint): Promise<void> => {
	if (seam.at !== point) return;
	const event = seam.armed;
	seam.armed = null;
	if (event) await event();
};

/** The file-cell read by path, as `query_cell_get_by_path` sends it. */
const CELL_BY_PATH = /FROM cell\s+WHERE path = \$1/;

/**
 * `pool` with its transactions seamed: `transaction_open` fires before one
 * begins, and every transaction's statements are watched for the file-cell
 * read, firing `cell_lookup` after it answers. Statements outside a
 * transaction pass through unwatched. A checkout-bounded `Db` is seamed the
 * same way, as production hands out one over the same pool.
 */
const create_seamed_db = (pool: Db, seam: FileSeam): Db =>
	new Db({
		client: pool.client,
		with_checkout_timeout: (timeout_ms) =>
			create_seamed_db(pool.with_checkout_timeout(timeout_ms), seam),
		transaction: async (fn) => {
			await fire(seam, 'transaction_open');
			return pool.transaction((tx) =>
				fn(
					new Db({
						client: {
							query: async (text, values) => {
								const result = await tx.client.query(text, values);
								if (CELL_BY_PATH.test(text)) await fire(seam, 'cell_lookup');
								return result as never;
							}
						},
						transaction: no_nested_transaction
					})
				)
			);
		}
	});

const runtime = create_node_runtime([]);
const log = new Logger('test-files-seams');

/**
 * The forge app over `db` with the file store's seams (module doc).
 *
 * @param db - the test's database
 * @param disk_root - the fact store's disk root
 * @param seam - the seam a test arms
 * @returns the app
 */
export const build_seamed_files_app = (
	db: Db,
	disk_root: string,
	seam: FileSeam
): Promise<TestApp> =>
	create_fuz_forge_test_app(() => create_seamed_db(db, seam), {
		route_deps: ({ deps }) => {
			const fact_store = new PgFactStore({
				deps: { db: deps.db },
				disk_root,
				fs: runtime,
				log
			});
			const put_stream = fact_store.put_stream.bind(fact_store);
			fact_store.put_stream = async (...args) => {
				const outcome = await put_stream(...args);
				await fire(seam, 'put_stream');
				return outcome;
			};
			return {
				files: { max_upload_bytes: 16 * 1024 * 1024, fact_store },
				facts_dir: disk_root
			};
		}
	});
