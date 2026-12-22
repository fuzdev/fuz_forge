/**
 * Queries for the `fuz_forge_api_token_policy` table.
 *
 * There is no delete query: the foreign key's `ON DELETE CASCADE` removes a policy with
 * its token.
 *
 * @module
 */

import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import {
	columns_sql,
	iso8601_timestamp_expr,
	omit_columns,
	qualify_columns
} from '@fuzdev/fuz_app/db/sql_columns.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { policy_from_stored } from '../fuz_forge_token_policy.ts';
import type { FuzForgeTokenPolicy } from '../fuz_forge_token_policy_schema.ts';

/** Row stored in the `fuz_forge_api_token_policy` table. */
export interface FuzForgeApiTokenPolicyRow {
	api_token_id: string;
	policy: FuzForgeTokenPolicy;
	policy_version: number;
	template: string;
	created_at: string;
}

/**
 * The table's columns, the list every read projects from. A column added to the DDL goes
 * here too, or no read returns it. Twin of the constant of the same name in
 * `fuz_forge_server`.
 */
export const FUZ_FORGE_API_TOKEN_POLICY_COLUMNS = [
	'api_token_id',
	'policy',
	'policy_version',
	'template',
	'created_at'
] as const satisfies ReadonlyArray<keyof FuzForgeApiTokenPolicyRow>;

/**
 * Projects `created_at` as a UTC ISO 8601 string with second precision, as the Rust twin
 * does. The bare `timestamptz` would arrive as a `Date`, against its type in
 * `FuzForgeApiTokenPolicyRow`. Takes the row qualifier, `''` for a bare table.
 */
const token_policy_expr = iso8601_timestamp_expr(FUZ_FORGE_API_TOKEN_POLICY_COLUMNS, [
	'created_at'
]);

/**
 * Look up a token's policy row by `api_token.id`. `null` means the token is unscoped.
 *
 * A stored document that fails the schema is logged and comes back as `DENY_ALL_POLICY`,
 * never as `null`: the row exists, so the token is scoped, and `null` would widen it to
 * unscoped. A document of a later version fails the schema too, so v1 rules never judge
 * it.
 */
export const query_token_policy_by_id = async (
	deps: QueryDeps & { log: Pick<Logger, 'error'> },
	api_token_id: string
): Promise<FuzForgeApiTokenPolicyRow | null> => {
	const row = await deps.db.query_one<FuzForgeApiTokenPolicyRow>(
		`SELECT ${columns_sql(FUZ_FORGE_API_TOKEN_POLICY_COLUMNS, token_policy_expr(''))}
		 FROM fuz_forge_api_token_policy
		 WHERE api_token_id = $1`,
		[api_token_id]
	);
	if (!row) return null;
	return { ...row, policy: policy_from_stored(row.policy, api_token_id, deps.log) };
};

/**
 * Insert the policy row of an existing token. Run it in the transaction that mints the
 * token, so that neither row commits without the other.
 */
export const query_token_policy_insert = async (
	deps: QueryDeps,
	input: {
		api_token_id: string;
		policy: FuzForgeTokenPolicy;
		template: string;
	}
): Promise<void> => {
	await deps.db.query(
		`INSERT INTO fuz_forge_api_token_policy (api_token_id, policy, policy_version, template)
		 VALUES ($1, $2::jsonb, $3, $4)`,
		[input.api_token_id, JSON.stringify(input.policy), input.policy.version, input.template]
	);
};

/** The listing's columns, which leave out the `policy` document each row carries. */
const TOKEN_POLICY_LIST_COLUMNS = omit_columns(
	FUZ_FORGE_API_TOKEN_POLICY_COLUMNS,
	'policy',
	'policy_version',
	'created_at'
);

/**
 * List an account's scoped tokens, oldest first. An unscoped token has no policy row, so
 * it isn't listed.
 */
export const query_token_policies_by_account = async (
	deps: QueryDeps,
	account_id: string
): Promise<Array<{ api_token_id: string; template: string }>> => {
	return await deps.db.query<{ api_token_id: string; template: string }>(
		`SELECT ${qualify_columns(TOKEN_POLICY_LIST_COLUMNS, 'p')}
		 FROM fuz_forge_api_token_policy p
		 JOIN api_token t ON t.id = p.api_token_id
		 WHERE t.account_id = $1
		 ORDER BY t.created_at`,
		[account_id]
	);
};
