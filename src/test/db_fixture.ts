/**
 * Database test fixtures.
 *
 * `describe_db` runs every suite on fuz_app's default test database, the
 * in-memory pglet-wasm engine, and again on PostgreSQL when
 * `FUZ_TEST_POSTGRES_URL` names a server and a role with `CREATEDB` (the `pg`
 * leg skips otherwise). The production backends run on Postgres, so the `pg`
 * leg is the one that tests the production engine; CI sets the var, and
 * `ci_legs.test.ts` fails a CI run without it.
 *
 * @module
 */

import {
	create_default_db_factory,
	create_pg_factory,
	auth_integration_truncate_tables,
	FUZ_TEST_POSTGRES_URL_ENV,
	log_db_factory_status,
	type DbFactory
} from '@fuzdev/fuz_app/testing/db.ts';
import { create_describe_db } from '@fuzdev/fuz_app/testing/describe_db.ts';
import type { Db } from '@fuzdev/fuz_app/db/db.ts';
import { run_migrations } from '@fuzdev/fuz_app/db/migrate.ts';

import {
	fuz_forge_domain_truncate_tables,
	fuz_forge_migration_namespaces
} from '#lib/server/db/fuz_forge_schema.ts';

/**
 * All tables to truncate between tests (order: children first for FK safety).
 *
 * Uses `auth_integration_truncate_tables` (includes `audit_log`, `role_grant_offer`,
 * `invite`) so audit/role-grant-offer rows don't leak between tests in the
 * `describe_db('fuz_forge-specific routes', ...)` block — `create_account` writes
 * audit events on bootstrap.
 */
export const TRUNCATE_TABLES = [
	// fuz_forge domain tables (cells + facts + file store), children first —
	// shared source of truth with the cross-process `_testing_reset`.
	...fuz_forge_domain_truncate_tables,
	// Auth namespace (includes `audit_log`, `role_grant_offer`, `invite`) so
	// audit/offer rows don't leak between tests — `create_account` writes
	// audit events on bootstrap.
	...auth_integration_truncate_tables
];

/** Build the forge's schema on an empty database: the migration chain the server runs. */
const init_fuz_forge_schema = async (db: Db): Promise<void> => {
	await run_migrations(db, fuz_forge_migration_namespaces);
};

// Each factory starts an empty database per `create()` (pglet-wasm resets its
// `public` schema, pg creates a database of its own), so each suite's
// `beforeAll` starts against an empty database — the per-test `TRUNCATE` runs
// only after `beforeAll`

/**
 * Database factories iterated by driver-agnostic suites (e.g. rate limiting):
 * the default pglet-wasm engine, then Postgres when `FUZ_TEST_POSTGRES_URL` is
 * set, each `create()` on a `fuz_testing_fuz_forge_*` database it drops on
 * `close()`.
 */
const pg_factory = create_pg_factory(
	init_fuz_forge_schema,
	process.env[FUZ_TEST_POSTGRES_URL_ENV],
	{ suite: 'fuz_forge' }
);

export const db_factories: Array<DbFactory> = [
	create_default_db_factory(init_fuz_forge_schema),
	pg_factory
];

log_db_factory_status(db_factories);

/**
 * Helper for database tests, run once per factory in `db_factories`.
 *
 * Each suite gets a fresh database per engine, with automatic `beforeEach`
 * `TRUNCATE` of all tables. The `db` vitest project runs serially
 * (`isolate: false`, `fileParallelism: false`).
 *
 * Build a `create_test_app` app in the test or a `beforeEach`, after the
 * truncate: the app bootstraps its keeper there and checks fuz_app's database
 * invariants when the test finishes. One built in a `beforeAll` loses its
 * keeper to the first truncate and registers no check.
 *
 * @example
 * ```ts
 * import {describe_db} from '../../db_fixture.ts'; // adjust depth to match subdir
 * import {query_token_policies_by_account} from '#lib/server/db/fuz_forge_api_token_policy_queries.ts';
 *
 * describe_db('fuz_forge_api_token_policy_queries', (get_db) => {
 *   test('lists token policies by account', async () => {
 *     const deps = {db: get_db()};
 *     const policies = await query_token_policies_by_account(deps, account_id);
 *     // ...
 *   });
 * });
 * ```
 */
export const describe_db = create_describe_db(db_factories, TRUNCATE_TABLES);

/**
 * `describe_db` on Postgres alone, skipped unless `FUZ_TEST_POSTGRES_URL` is
 * set — for a test that needs two connections at once, a write committed on
 * the pool while a request's transaction is open, which the single-connection
 * pglet-wasm engine refuses.
 */
export const describe_pg = create_describe_db(pg_factory, TRUNCATE_TABLES);
