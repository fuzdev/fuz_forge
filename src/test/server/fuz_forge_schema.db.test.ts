/**
 * Tests for the forge's migration chain (`#lib/server/db/fuz_forge_schema.ts`):
 * its order, and how it takes a database that has the token-policy table but
 * no `fuz_forge` row in `schema_version`, as one built by direct DDL has.
 *
 * The Rust chain is held to the same rows by `schema_parity.cross.test.ts`.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { create_describe_db } from '@fuzdev/fuz_app/testing/describe_db.ts';
import {
	create_default_db_factory,
	create_pg_factory,
	FUZ_TEST_POSTGRES_URL_ENV
} from '@fuzdev/fuz_app/testing/db.ts';
import { create_test_account_with_actor } from '@fuzdev/fuz_app/testing/db_entities.ts';
import { query_migration_tracker } from '@fuzdev/fuz_app/testing/schema_introspect.ts';
import { query_create_api_token } from '@fuzdev/fuz_app/auth/api_token_queries.ts';
import { AUTH_MIGRATION_NS } from '@fuzdev/fuz_app/auth/migrations.ts';
import { token_scope_full } from '@fuzdev/fuz_app/auth/token_scope.ts';
import { CELL_MIGRATION_NS } from '@fuzdev/fuz_app/db/cell_migrations.ts';
import type { Db } from '@fuzdev/fuz_app/db/db.ts';
import { FACT_MIGRATION_NS } from '@fuzdev/fuz_app/db/fact_migrations.ts';
import { migration_checksum, run_migrations } from '@fuzdev/fuz_app/db/migrate.ts';
import { query_db_status } from '@fuzdev/fuz_app/db/status.ts';

import { FUZ_FORGE_API_TOKEN_POLICY_SCHEMA } from '#lib/server/db/fuz_forge_api_token_policy_schema.ts';
import { query_token_policy_insert } from '#lib/server/db/fuz_forge_api_token_policy_queries.ts';
import { fuz_forge_migration_namespaces } from '#lib/server/db/fuz_forge_schema.ts';
import { DENY_ALL_POLICY } from '#lib/server/fuz_forge_token_policy_schema.ts';

import { describe_db } from '../db_fixture.ts';

const query_policy_rows = (db: Db): Promise<Array<Record<string, unknown>>> =>
	db.query('SELECT * FROM fuz_forge_api_token_policy ORDER BY api_token_id');

/** The namespaces whose chain isn't fully applied, as `db:status` reads them. */
const query_unapplied = async (db: Db): Promise<Array<string>> => {
	const { migrations } = await query_db_status(db, fuz_forge_migration_namespaces);
	return migrations.filter((m) => !m.up_to_date).map((m) => m.namespace);
};

describe_db('fuz_forge migration chain', (get_db) => {
	test('runs auth, cell, facts, then the forge, as the Rust chain does', async () => {
		assert.deepEqual(
			fuz_forge_migration_namespaces.map((ns) => ns.namespace),
			['fuz_auth', 'fuz_cell', 'fuz_facts', 'fuz_forge']
		);
		assert.deepEqual(await query_unapplied(get_db()), []);
	});
});

/** The schema with the policy table created directly, outside the tracker, and facts ahead of cells. */
const init_untracked_policy_schema = async (db: Db): Promise<void> => {
	await run_migrations(db, [AUTH_MIGRATION_NS]);
	await db.query(FUZ_FORGE_API_TOKEN_POLICY_SCHEMA);
	await run_migrations(db, [FACT_MIGRATION_NS, CELL_MIGRATION_NS]);
};

const describe_untracked_policy_db = create_describe_db(
	[
		create_default_db_factory(init_untracked_policy_schema),
		create_pg_factory(init_untracked_policy_schema, process.env[FUZ_TEST_POSTGRES_URL_ENV], {
			suite: 'fuz_forge_untracked'
		})
	],
	[]
);

describe_untracked_policy_db('fuz_forge migration chain over an untracked table', (get_db) => {
	test('records fuz_forge_initial and changes nothing else', async () => {
		const db = get_db();
		const { account } = await create_test_account_with_actor(db, { username: 'keeper' });
		await query_create_api_token(
			{ db },
			'tok_untracked',
			account.id,
			'untracked',
			'hash_untracked',
			token_scope_full()
		);
		await query_token_policy_insert(
			{ db },
			{ api_token_id: 'tok_untracked', policy: DENY_ALL_POLICY, template: 'files_read' }
		);
		const rows_before = await query_policy_rows(db);
		assert.lengthOf(rows_before, 1);
		const tracker_before = await query_migration_tracker(db);
		assert.deepEqual(await query_unapplied(db), ['fuz_forge']);

		assert.deepEqual(await run_migrations(db, fuz_forge_migration_namespaces), [
			{ namespace: 'fuz_forge', applied_names: ['fuz_forge_initial'] }
		]);

		assert.deepEqual(await query_policy_rows(db), rows_before);
		// `fuz_forge` sorts after the spine's namespaces
		assert.deepEqual((await query_migration_tracker(db)).entries, [
			...tracker_before.entries,
			{
				namespace: 'fuz_forge',
				name: 'fuz_forge_initial',
				sequence: 0,
				checksum: migration_checksum(FUZ_FORGE_API_TOKEN_POLICY_SCHEMA)
			}
		]);
		assert.deepEqual(await query_unapplied(db), []);
		// the next boot has nothing to do
		assert.deepEqual(await run_migrations(db, fuz_forge_migration_namespaces), []);
	});
});
