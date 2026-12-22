/**
 * Database schema for fuz_forge, as the migration chain that builds it: auth,
 * cells, the fact substrate (facts + refs + memos + holders), and scoped-token
 * policies. The file store is cell-primary — file metadata is a cell, file
 * bytes are facts — so there is no separate file table.
 *
 * @module
 */

import type { MigrationNamespace } from '@fuzdev/fuz_app/db/migrate.ts';
import { AUTH_MIGRATION_NS } from '@fuzdev/fuz_app/auth/migrations.ts';
import { CELL_MIGRATION_NS } from '@fuzdev/fuz_app/db/cell_ddl.ts';
import { FACT_MIGRATION_NS } from '@fuzdev/fuz_app/db/fact_ddl.ts';

import { FUZ_FORGE_API_TOKEN_POLICY_SCHEMA } from './fuz_forge_api_token_policy_schema.ts';

/**
 * fuz_forge domain tables a between-test reset clears, **beyond** the
 * auth-namespace wipe. Children first (FK-safe). Single source of truth for
 * both the cross-process `_testing_reset` `reset_state` (`server/testing_server_build.ts`)
 * and the in-process `describe_db` truncation (`src/test/db_fixture.ts`, which
 * appends `auth_integration_truncate_tables`).
 */
export const fuz_forge_domain_truncate_tables = [
	// Unified `fuz_cell` tables (children first; no hub).
	'cell_field',
	'cell_member',
	'cell_grant',
	'cell',
	// Fact substrate. The file store is cell-primary — file bytes are facts,
	// file metadata is cells, so there's no separate file table to truncate.
	'memo',
	'fact_ref',
	'fact'
] as const;

/**
 * fuz_forge's own migration namespace: the scoped-token policy table, the one
 * table the shared spine doesn't supply. The namespace and entry names are
 * the Rust twin's (`crates/fuz_forge_server/src/migrations.rs`): both backends
 * record them in `schema_version`, so either can run over the other's database.
 */
export const FUZ_FORGE_MIGRATION_NS: MigrationNamespace = {
	namespace: 'fuz_forge',
	migrations: [
		{
			name: 'fuz_forge_initial',
			up: async (db) => {
				await db.query(FUZ_FORGE_API_TOKEN_POLICY_SCHEMA);
			}
		}
	]
};

/**
 * The namespaces fuz_forge runs after the built-in auth namespace, in order:
 * cell, then facts, then its own. `create_app` hands them to
 * `create_app_backend`, which runs auth first — `cell`, `cell_grant`,
 * `fact_holder` and `fuz_forge_api_token_policy` reference auth tables.
 */
export const fuz_forge_own_migration_namespaces: Array<MigrationNamespace> = [
	CELL_MIGRATION_NS,
	FACT_MIGRATION_NS,
	FUZ_FORGE_MIGRATION_NS
];

/**
 * The full migration chain fuz_forge applies, in order (auth first). The
 * `db:status` reader (`setup/db_status.ts`) and the test databases take it
 * from here, built on the list the server runs, so they can't drift from it.
 * Twin of the Rust `fuz_forge_migration_namespaces()`, in the same order.
 */
export const fuz_forge_migration_namespaces: Array<MigrationNamespace> = [
	AUTH_MIGRATION_NS,
	...fuz_forge_own_migration_namespaces
];
