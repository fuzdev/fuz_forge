/**
 * RPC handlers for scoped API tokens.
 *
 * Minting follows the spine's `account_token_create`: it writes a `token_create` audit
 * row, and past the account's token cap it deletes the oldest tokens and closes their live
 * connections once the transaction commits.
 *
 * Twin of `crates/fuz_forge_server/src/handlers/token.rs`.
 *
 * @module
 */

import { rpc_action, type RpcAction } from '@fuzdev/fuz_app/actions/action_types.ts';
import { jsonrpc_errors } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import { generate_api_token } from '@fuzdev/fuz_app/auth/api_token.ts';
import {
	query_api_token_enforce_limit,
	query_create_api_token
} from '@fuzdev/fuz_app/auth/api_token_queries.ts';
import { DEFAULT_MAX_TOKENS } from '@fuzdev/fuz_app/auth/account_route_schema.ts';
import type { RevokingActionFactoryDeps } from '@fuzdev/fuz_app/auth/deps.ts';
import { queue_connection_close } from '@fuzdev/fuz_app/actions/connection_closer.ts';
import { query_account_lock_live } from '@fuzdev/fuz_app/auth/account_queries.ts';
import { query_session_is_live } from '@fuzdev/fuz_app/auth/session_queries.ts';
import { ERROR_AUTHENTICATION_REQUIRED } from '@fuzdev/fuz_app/http/error_schemas.ts';
import { token_lifetime_to_expires_at } from '@fuzdev/fuz_app/auth/token_lifetime.ts';
import {
	token_scope_full,
	token_scope_methods,
	type TokenScope
} from '@fuzdev/fuz_app/auth/token_scope.ts';

import {
	query_token_policy_insert,
	query_token_policies_by_account
} from '../db/fuz_forge_api_token_policy_queries.ts';
import { policy_from_template } from '../fuz_forge_token_policy.ts';
import { MAX_POLICY_BYTES } from '../fuz_forge_token_policy_schema.ts';
import {
	fuz_forge_token_create_scoped_action_spec,
	fuz_forge_token_policy_find_action_spec,
	type FuzForgeTokenCreateScopedOutput,
	type FuzForgeTokenPolicyFindOutput
} from '../../action_specs.ts';

/**
 * Create the scoped-token RPC actions.
 *
 * @param deps - the audit emitter, and the closer for the live connections of an evicted
 *   token
 */
export const create_fuz_forge_token_rpc_actions = (
	deps: RevokingActionFactoryDeps
): Array<RpcAction> => {
	return [
		rpc_action(
			fuz_forge_token_create_scoped_action_spec,
			async (input, ctx): Promise<FuzForgeTokenCreateScopedOutput> => {
				const policy = policy_from_template(input.template);

				// the `jsonb` column sets no limit of its own
				if (policy !== null) {
					const serialized_bytes = new TextEncoder().encode(JSON.stringify(policy)).length;
					if (serialized_bytes > MAX_POLICY_BYTES) {
						throw jsonrpc_errors.validation_error(
							`policy too large: ${serialized_bytes} bytes exceeds ${MAX_POLICY_BYTES}`
						);
					}
				}

				// A token has two authorities. The spine's scope covers the RPC methods and the
				// spine's own surfaces, and the policy row covers the forge's files and repos,
				// which the spine can't name.
				//
				// A file or repo template gets a scope of no methods, and that is all that denies
				// its token RPC: nothing checks the policy's `rpc` field. With the `full` scope, a
				// token minted to read one file could call every method its account may. The Rust
				// twin maps the templates the same way.
				const token_scope: TokenScope =
					input.template.kind === 'admin'
						? token_scope_full()
						: input.template.kind === 'rpc_subset'
							? token_scope_methods(input.template.methods)
							: token_scope_methods([]);

				// The token and its policy row commit together or not at all. Without the row, the
				// token would be refused by the forge's own surfaces and listed without its template.
				const tx_deps: QueryDeps = { db: ctx.db };
				// The session was checked before this transaction began. A password change or an
				// account delete that has committed since must mint nothing, so the session is
				// read again under the account lock. One that commits later waits for the lock and
				// then revokes this token too.
				const session_hash = ctx.session_hash;
				if (
					!(await query_account_lock_live(tx_deps, ctx.auth.account.id)) ||
					session_hash === null ||
					!(await query_session_is_live(tx_deps, session_hash, ctx.auth.account.id))
				) {
					throw jsonrpc_errors.unauthenticated('unauthenticated', {
						reason: ERROR_AUTHENTICATION_REQUIRED
					});
				}
				const { token, id: token_id, token_hash } = generate_api_token();
				const expires_at = token_lifetime_to_expires_at(input.lifetime);
				await query_create_api_token(
					tx_deps,
					token_id,
					ctx.auth.account.id,
					input.name,
					token_hash,
					token_scope,
					expires_at
				);

				if (policy !== null) {
					await query_token_policy_insert(tx_deps, {
						api_token_id: token_id,
						policy,
						template: input.template.kind
					});
				}

				// the rows are deleted now, and their connections close after the commit
				const evicted = await query_api_token_enforce_limit(
					tx_deps,
					ctx.auth.account.id,
					token_id,
					DEFAULT_MAX_TOKENS
				);
				for (const api_token_id of evicted) {
					queue_connection_close(ctx, deps.connection_closer, { kind: 'token', api_token_id });
				}
				await deps.audit.emit(ctx, {
					event_type: 'token_create',
					account_id: ctx.auth.account.id,
					ip: ctx.client_ip,
					metadata: {
						token_id,
						name: input.name,
						credential_type: ctx.credential_type ?? undefined
					}
				});

				return {
					ok: true,
					token,
					id: token_id,
					name: input.name,
					template: input.template.kind
				};
			}
		),
		rpc_action(
			fuz_forge_token_policy_find_action_spec,
			async (_input, ctx): Promise<FuzForgeTokenPolicyFindOutput> => {
				const rows = await query_token_policies_by_account({ db: ctx.db }, ctx.auth.account.id);
				return { policies: rows };
			}
		)
	];
};
