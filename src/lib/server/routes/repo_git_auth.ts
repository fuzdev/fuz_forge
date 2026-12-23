/**
 * Auth for the git smart-HTTP routes.
 *
 * `authenticate_git_request` identifies the caller and finds the repo, then
 * `check_repo_capability` decides whether the caller's token may push or pull there. A
 * refusal by either is answered with `git_unauthorized`, so a caller can't tell a repo
 * that doesn't exist from one it may not reach.
 *
 * The routes mount outside `/api/*`, where no auth middleware runs, so `GitAuthOk` carries
 * what the middleware would have resolved.
 *
 * Twin of `crates/fuz_forge_server/src/forge_git/auth.rs`.
 *
 * @module
 */

import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { RouteContext } from '@fuzdev/fuz_app/http/route_spec.ts';
import type { RouteRaw } from '@fuzdev/fuz_app/http/route_result.ts';
import {
	query_api_token_touch,
	query_validate_api_token
} from '@fuzdev/fuz_app/auth/api_token_queries.ts';
import { is_api_token_shaped } from '@fuzdev/fuz_app/auth/api_token.ts';
import { query_account_has_active_global_role } from '@fuzdev/fuz_app/auth/role_grant_queries.ts';
import { query_account_by_id } from '@fuzdev/fuz_app/auth/account_queries.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { query_cell_get_by_path, type CellRow } from '@fuzdev/fuz_app/db/cell_queries.ts';
import type { TokenScope } from '@fuzdev/fuz_app/auth/token_scope.ts';

import { repo_cell_path } from '../../fuz_forge/repo/plan_repo.ts';
import { SURFACE_GIT_HTTP, token_scope_admits_forge_surface } from '../fuz_forge_token_surfaces.ts';
import { query_token_policy_by_id } from '../db/fuz_forge_api_token_policy_queries.ts';
import {
	capability_string,
	policy_check,
	type FuzForgeCapability
} from '../fuz_forge_token_policy.ts';
import { unauthorized as base_unauthorized } from './inhandler_auth.ts';

export interface RepoGitAuthDeps {
	query_deps: QueryDeps;
	log: Logger;
}

/**
 * What the git routes read of a request. `client_ip` is the address resolved through the
 * trusted proxies, which becomes the token's last-used IP and the CGI `REMOTE_ADDR`.
 */
export type GitRequest = Pick<RouteContext, 'request' | 'client_ip' | 'pending_effects'>;

/** Git operation a request is performing — drives the capability check. */
export type GitOp = 'push' | 'pull';

/**
 * A request that passed `authenticate_git_request`: a live admin's token and an existing
 * repo. Whether the token may act on the repo is still `check_repo_capability`'s to
 * decide.
 */
export interface GitAuthOk {
	account_id: string;
	username: string;
	cell: CellRow;
	repo_id: string;
	/** The key of the token's policy row. */
	api_token_id: string;
	/** The token's `api_token.scope`, which governs when the token has no policy row. */
	scope: TokenScope;
}

/**
 * Look a repo's cell up by the slug of a clone URL, in any case: `MyOrg/MyRepo` finds
 * `myorg/myrepo`. The slug must already have passed `RepoSlug`, because the lowercase fold
 * maps U+212A KELVIN SIGN onto `k`, which would serve a repo under a URL that isn't its own.
 */
const query_repo_cell_by_slug = (deps: QueryDeps, slug: string): Promise<CellRow | null> =>
	query_cell_get_by_path(deps, repo_cell_path(slug.toLowerCase()));

/**
 * Build the 401 every refused git request gets. Its `WWW-Authenticate` header makes a git
 * client ask for credentials.
 */
export const git_unauthorized = (): RouteRaw =>
	base_unauthorized({
		headers: { 'WWW-Authenticate': 'Basic realm="fuz_forge forge", charset="UTF-8"' }
	});

/**
 * Parse an HTTP Basic `Authorization` header. `null` unless it holds a non-empty username
 * and password. The first `:` separates them, so a password may contain more.
 */
const parse_basic_auth = (
	header: string | undefined
): { username: string; password: string } | null => {
	if (!header) return null;
	if (header.slice(0, 6).toLowerCase() !== 'basic ') return null;
	const encoded = header.slice(6).trim();
	if (!encoded) return null;
	let decoded: string;
	try {
		decoded = atob(encoded);
	} catch {
		return null;
	}
	const colon = decoded.indexOf(':');
	if (colon < 0) return null;
	const username = decoded.slice(0, colon);
	const password = decoded.slice(colon + 1);
	if (!username || !password) return null;
	return { username, password };
};

/**
 * Identify the account behind a git request and find its repo. Every `null` must be
 * answered with `git_unauthorized()`. A request with an `Origin` or a `Referer` is refused
 * too, since git sends neither.
 *
 * The HTTP Basic password is the API token. Any non-empty username will do, since
 * the token already identifies the account. The account needs a global `admin` role grant, to pull
 * as much as to push.
 *
 * @param slug - `org/repo` as `RepoSlug` accepts it, or `''` for a URL without such a
 *   slug, which is refused before any database work, as the Rust twin refuses it
 * @mutates `route.pending_effects` - queues the update of the token's last use, once its
 *   account is found
 */
export const authenticate_git_request = async (
	deps: RepoGitAuthDeps,
	route: GitRequest,
	slug: string
): Promise<GitAuthOk | null> => {
	if (!slug) return null;

	// git never sends these, and a browser page replaying a credential usually would
	const { headers } = route.request;
	if (headers.has('Origin') || headers.has('Referer')) {
		deps.log.warn('repo_git: rejecting request with Origin/Referer header');
		return null;
	}

	const basic = parse_basic_auth(headers.get('Authorization') ?? undefined);
	if (!basic) return null;
	// Refuse what can't be a token before any database work: nothing here rate-limits a
	// caller who hasn't authenticated. Twin: `basic_api_token` in `forge_git/auth.rs`.
	if (!is_api_token_shaped(basic.password)) return null;

	const api_token = await query_validate_api_token(
		{ ...deps.query_deps, log: deps.log },
		basic.password
	);
	if (!api_token) return null;

	const account = await query_account_by_id(deps.query_deps, api_token.account_id);
	if (!account) return null;

	// Recorded once the account is found live, whatever the later checks decide: the token
	// was used. A token of a deleted account records nothing, as on the spine's bearer auth.
	// Twin: `spawn_api_token_touch` in `forge_git/auth.rs`.
	route.pending_effects.push(
		query_api_token_touch(deps.query_deps, api_token.id, route.client_ip).catch((err) => {
			deps.log.error('repo_git: failed to record the token use', err);
		})
	);

	// Not `query_account_has_global_role`, which ignores deletion: no acting actor is
	// resolved here, so it would admit a push on the grant of a soft-deleted actor. The Rust
	// twin makes the same choice, so change both.
	const has_admin = await query_account_has_active_global_role(
		deps.query_deps,
		api_token.account_id,
		ROLE_ADMIN
	);
	if (!has_admin) return null;

	const cell = await query_repo_cell_by_slug(deps.query_deps, slug);
	// an admin can put a cell of another kind at `repos/<slug>`, which is no hosted repo
	if (cell?.kind !== 'repo' || cell.path === null) return null;

	return {
		account_id: api_token.account_id,
		username: account.username,
		cell,
		// names the repo on disk and in the CGI `PATH_INFO`
		repo_id: cell.id,
		api_token_id: api_token.id,
		scope: api_token.scope
	};
};

/**
 * Check whether the token may push to or pull from this repo. A denial returns `false` and
 * logs which rule refused, since the answer is the same 401 as any other.
 *
 * A token with a policy row is governed by it, and a token without one by its spine scope.
 * The scope refuses a narrowed token minted by the spine's `account_token_create`, which
 * has no row for the policy check to refuse it by. `enforce_capability` is the same rule
 * for the file store, and `server/fuz_forge_token_surfaces.ts` says why the two aren't
 * stacked.
 *
 * @throws Error when the policy read fails, where `hydrate_policy` logs most failures and
 *   falls back to the token's scope
 */
export const check_repo_capability = async (
	deps: RepoGitAuthDeps,
	auth: GitAuthOk,
	operation: GitOp
): Promise<boolean> => {
	const row = await query_token_policy_by_id(
		{ ...deps.query_deps, log: deps.log },
		auth.api_token_id
	);
	const policy = row?.policy ?? null;
	if (!token_scope_admits_forge_surface(policy, auth.scope)) {
		deps.log.warn(
			`repo_git: token scope denied ${SURFACE_GIT_HTTP} for account ${auth.account_id}`
		);
		return false;
	}
	const capability: FuzForgeCapability = {
		kind: operation === 'push' ? 'forge.push' : 'forge.pull',
		repo_id: auth.repo_id
	};
	if (!policy_check(policy, capability)) {
		deps.log.warn(
			`repo_git: policy denied ${capability_string(capability)} for account ${auth.account_id}`
		);
		return false;
	}
	return true;
};
