/**
 * Cross-backend schema-parity gate for fuz_forge.
 *
 * fuz_forge is the ecosystem's permanent dual-impl consumer, so its TS
 * (Hono) and Rust (`fuz_forge_server`) backends must converge on the
 * same database schema. This gate spawns both (via the dual-spawn
 * `dual_spawn_global_setup`), captures each backend's live schema over
 * the `_testing_schema_snapshot` RPC (TS introspects via
 * `query_schema_snapshot`, Rust via `fuz_db::query_schema_snapshot`), and
 * asserts **full** structural equality — failing loud with the specific
 * drift.
 *
 * The snapshot leaves out the `schema_version` tracker, so a second case
 * compares each backend's rows over `_testing_migration_tracker`: a table one
 * side creates outside its migrations, or in a migration of another name,
 * passes the schema case and fails there. The order the namespaces run in leaves
 * no trace in those rows and isn't compared.
 *
 * The snapshot skips NOT NULL constraints (`contype = 'n'`): an engine may or
 * may not catalog a named `pg_constraint` row for each, and a column's
 * nullability is compared as the column's own.
 *
 * There are no excluded domain tables: the two backends are converged on the
 * same schema (auth + cell + fact substrate incl. `memo` + the token policies),
 * and both are cell-primary for file storage (files are cells, bytes are facts —
 * no legacy `fuz_forge_file` table on either side).
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { inject_parity_handles } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import {
	capture_migration_tracker,
	capture_schema_snapshot
} from '@fuzdev/fuz_app/testing/cross_backend/setup.ts';
import {
	assert_migration_trackers_equal,
	assert_schema_snapshots_equal
} from '@fuzdev/fuz_app/testing/schema_parity.ts';

describe('cross-backend schema parity', () => {
	test('TS and Rust forge schemas match', async () => {
		const ts = inject_parity_handles().a;
		const rust = inject_parity_handles().b;
		const [ts_snapshot, rust_snapshot] = await Promise.all([
			capture_schema_snapshot(ts),
			capture_schema_snapshot(rust)
		]);
		assert_schema_snapshots_equal(ts_snapshot, rust_snapshot, { a: 'ts', b: 'rust' });
	});

	test('TS and Rust record the same migrations', async () => {
		const { a: ts, b: rust } = inject_parity_handles();
		const [ts_tracker, rust_tracker] = await Promise.all([
			capture_migration_tracker(ts),
			capture_migration_tracker(rust)
		]);
		// two empty trackers compare equal
		assert.isNotEmpty(ts_tracker.entries);
		assert_migration_trackers_equal(ts_tracker, rust_tracker, { a: 'ts', b: 'rust' });
	});
});
