/**
 * Callback routes for the hook scripts of hosted repos.
 *
 * - `GET /internal/repo-config/:id`: both hooks read the default branch.
 * - `POST /internal/repo-receive-callback`: the `post-receive` hook reports a push, with
 *   the update of the default branch if there is one. It is written to the repo's cell and
 *   broadcast as `fuz_forge_repo_updated`.
 *
 * No auth middleware covers `/internal/*`, and the app's origin check skips it
 * (`FUZ_FORGE_ORIGIN_CARVE_OUTS`), so each handler makes its own checks, in this order:
 *
 * 1. The connection comes from loopback. The check reads the socket's own peer address,
 *    not `client_ip`, which a trusted proxy's `X-Forwarded-For` can make read `127.0.0.1`.
 *    A request forwarded by a proxy on this host does come from loopback, so the deployed
 *    nginx answers `/internal/*` with its own 404.
 * 2. The request has no `Origin` or `Referer`. A hook never sends them, and a browser page
 *    usually would.
 * 3. The callback's body parses. It is read only once the first two checks pass and the
 *    secret header is present, so a remote caller learns nothing of its schema.
 * 4. The `X-FuzForge-Repo-Secret` header matches the repo's cell, which holds only the
 *    secret's digest. The secret itself is in the repo's hook scripts on disk.
 *
 * A refusal by any of these is the same bare 401. Others are refused before the
 * handler runs: 403 for a `Host` the app doesn't allow, 415 for a callback that isn't
 * `application/json`, 413 for a body over the app's cap, and 400 for a malformed
 * `Content-Length` or an `:id` that doesn't decode. A database failure is no refusal.
 * It throws, and the route pipeline logs it and answers 500 or 503.
 *
 * @module
 */

import {
	array,
	check,
	is,
	literal,
	min_length,
	nullable,
	object,
	parse,
	pipe,
	string
} from '@fuzdev/fuz_schema/schema.ts';
import {
	define_route,
	type RouteContext,
	type RouteSpec
} from '@fuzdev/fuz_app/http/route_spec.ts';
import { route_ok } from '@fuzdev/fuz_app/http/route_result.ts';
import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { JsonObject } from '@fuzdev/fuz_util/json.ts';

import {
	query_cell_get,
	query_cell_lock_for_write,
	query_cell_update
} from '@fuzdev/fuz_app/db/cell_queries.ts';
import {
	narrow_repo_cell_data,
	REPO_PATH_PREFIX,
	type RepoCellData
} from '../../fuz_forge/repo/plan_repo.ts';
import { RepoId } from '../../fuz_forge/repo/repo_id.ts';
import { is_full_sha } from '../git/parse.ts';
import { hash_hook_secret } from './fuz_forge_repo_cell.ts';
import type { BackendActionsApi } from '../backend_action_types.ts';
import { strings_equal_constant_time, unauthorized } from './inhandler_auth.ts';
import { to_iso8601_seconds } from '@fuzdev/fuz_app/timestamp.ts';

export interface RepoInternalRoutesDeps {
	query_deps: QueryDeps;
	broadcast: BackendActionsApi;
	log: Logger;
}

/**
 * What the internal auth reads of a request. `connection_ip` is the socket's peer address,
 * not `client_ip` (module doc).
 */
type InternalRequest = Pick<RouteContext, 'request' | 'connection_ip'>;

/**
 * Body of `POST /internal/repo-receive-callback`, which the handler parses itself, after
 * its loopback check.
 *
 * An update's `new` must be a full SHA (`is_full_sha`, which a deleted ref's all-zero id
 * passes), because it becomes the cell's `head_sha`, which the read RPCs hand to git. The
 * Rust twin checks the same in `updates_are_valid` (`internal_routes.rs`).
 */
export const RepoReceiveCallbackBody = object({
	repo_id: pipe(string, min_length(1)),
	updates: array(
		object({
			old: string,
			new: pipe(string, check(is_full_sha)),
			ref: string
		})
	),
	/** Account id of the pusher, or `null` when the hook ran without the env that names one. */
	pushed_by: nullable(string),
	/**
	 * Username of the account in `pushed_by`, not the HTTP Basic username. `null` in the
	 * same case.
	 */
	push_username: nullable(string)
});

const HOOK_SECRET_HEADER = 'X-FuzForge-Repo-Secret';

const LOOPBACK_IPS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const is_loopback = (ip: string | null): boolean => !!ip && LOOPBACK_IPS.has(ip);

/**
 * Find the cell of the repo whose hook is calling, by the cell id its scripts embed.
 * `null` when the cell is missing, malformed, or no repo.
 *
 * Read through `narrow` and write back over `raw`, so that keys `RepoCellData` doesn't
 * name survive. The Rust twin does this lookup inside `verify_repo_secret`
 * (`internal_routes.rs`).
 */
const lookup_push_target_cell = async (
	deps: RepoInternalRoutesDeps,
	repo_id: string,
	query: typeof query_cell_lock_for_write
): Promise<{ cell_id: Uuid; raw: JsonObject; narrow: RepoCellData } | null> => {
	// a malformed id is an auth failure here, where the Postgres uuid cast would throw
	if (!is(RepoId, repo_id)) return null;
	const cell = await query(deps.query_deps, repo_id as Uuid);
	// Any account can store `data` that narrows as a repo's, with a digest of its own
	// choosing, so the address and the kind are what make a cell a repo here: only an admin
	// can write a `path` or create a `repo` cell
	// (`server/fuz_forge_cell_create_authorize.ts`).
	if (cell?.kind !== 'repo' || !cell.path?.startsWith(REPO_PATH_PREFIX)) return null;
	const narrow = narrow_repo_cell_data(cell.data);
	if (!narrow) return null;
	return { cell_id: cell.id, raw: cell.data as JsonObject, narrow };
};

/**
 * Make the checks that need no body: loopback, no `Origin` or `Referer`, and a secret
 * header present. Run it before parsing the body, so that a remote caller can't probe the
 * schema.
 */
const internal_pre_auth_ok = (deps: RepoInternalRoutesDeps, route: InternalRequest): boolean => {
	const conn_ip = route.connection_ip;
	if (!is_loopback(conn_ip)) {
		deps.log.warn(`repo_internal: non-loopback connection rejected (conn_ip=${conn_ip})`);
		return false;
	}
	const { headers } = route.request;
	if (headers.has('Origin') || headers.has('Referer')) {
		deps.log.warn('repo_internal: rejecting request with Origin/Referer header');
		return false;
	}
	if (!headers.has(HOOK_SECRET_HEADER)) return false;
	return true;
};

/**
 * Resolve the cell for `repo_id` and check the request's secret against it. `null` when
 * either fails. Call `internal_pre_auth_ok` first.
 *
 * @param query - how to read the cell. To write it, pass `query_cell_lock_for_write` in the
 *   write's transaction: after a plain read, a rotation can still replace the secret.
 */
const internal_verify_repo_secret = async (
	deps: RepoInternalRoutesDeps,
	route: InternalRequest,
	repo_id: string,
	query: typeof query_cell_lock_for_write
): Promise<{ cell_id: Uuid; raw: JsonObject; narrow: RepoCellData } | null> => {
	const provided_secret = route.request.headers.get(HOOK_SECRET_HEADER);
	if (!provided_secret) return null;
	const lookup = await lookup_push_target_cell(deps, repo_id, query);
	if (!lookup) return null;
	if (
		!strings_equal_constant_time(hash_hook_secret(provided_secret), lookup.narrow.hook_secret_hash)
	) {
		deps.log.warn(`repo_internal: secret mismatch for repo_id=${repo_id}`);
		return null;
	}
	return lookup;
};

/**
 * Compute the cell's `data` after a push. `head_sha` changes only when the push updated
 * the default branch, and becomes `null` when it deleted it.
 *
 * Spreads `raw` rather than `narrow`, which would drop the keys `RepoCellData` doesn't
 * name. The Rust twin is `PushFacts::write_into`.
 */
const compute_next_cell_data = (
	prev: { raw: JsonObject; narrow: RepoCellData },
	updates: ReadonlyArray<{ old: string; new: string; ref: string }>,
	now_iso: string,
	pushed_by: string | null,
	push_username: string | null
): { next: JsonObject; head_sha: string | null } => {
	const default_ref = `refs/heads/${prev.narrow.default_branch}`;
	let head_sha = prev.narrow.head_sha;
	const ZERO_SHA = '0000000000000000000000000000000000000000';
	for (const update of updates) {
		if (update.ref === default_ref) {
			head_sha = update.new === ZERO_SHA ? null : update.new;
		}
	}
	const next: JsonObject = {
		...prev.raw,
		head_sha,
		last_pushed_at: now_iso,
		last_pushed_by: pushed_by,
		last_push_username: push_username
	};
	return { next, head_sha };
};

export const create_repo_internal_route_specs = (
	deps: RepoInternalRoutesDeps
): Array<RouteSpec> => {
	return [
		define_route({
			method: 'GET',
			// the cell id the hook scripts embed
			path: '/internal/repo-config/:id',
			auth: { account: 'none', actor: 'none' },
			description:
				'Hook callback: returns {default_branch} after loopback + secret check (in-handler auth)',
			input: literal(null),
			params: object({ id: pipe(string, min_length(1)) }),
			output: object({ default_branch: string }),
			transaction: false,
			handler: async (route) => {
				if (!internal_pre_auth_ok(deps, route)) return unauthorized();
				const lookup = await internal_verify_repo_secret(
					deps,
					route,
					route.params.id,
					query_cell_get
				);
				if (!lookup) return unauthorized();
				return route_ok({ default_branch: lookup.narrow.default_branch });
			}
		}),
		define_route({
			method: 'POST',
			path: '/internal/repo-receive-callback',
			auth: { account: 'none', actor: 'none' },
			description:
				'Post-receive hook callback: updates cell head_sha/last_pushed_* and broadcasts fuz_forge_repo_updated (in-handler auth, in-handler body validation)',
			// parsed in the handler as `RepoReceiveCallbackBody`, after the loopback check
			input: literal(null),
			output: object({ ok: literal(true) }),
			// the handler opens its own around the write, so that the broadcast follows the commit
			transaction: false,
			handler: async (route) => {
				if (!internal_pre_auth_ok(deps, route)) return unauthorized();

				const raw_body = await route.read_json_body();
				if (!raw_body.ok) return unauthorized();
				const parsed = parse(RepoReceiveCallbackBody, raw_body.value);
				if (!parsed.ok) return unauthorized();
				const body = parsed.value;

				// a wrong secret is refused here, before it can wait on the row's lock
				if (!(await internal_verify_repo_secret(deps, route, body.repo_id, query_cell_get))) {
					return unauthorized();
				}

				const now_iso = to_iso8601_seconds(new Date());
				const written = await deps.query_deps.db.transaction(async (db) => {
					const tx_deps: QueryDeps = { db };
					// checked again under the lock, so that the secret is still the repo's when the
					// cell is written, and the write is over the cell's current data
					const lookup = await internal_verify_repo_secret(
						{ ...deps, query_deps: tx_deps },
						route,
						body.repo_id,
						query_cell_lock_for_write
					);
					if (!lookup) return null;
					const computed = compute_next_cell_data(
						lookup,
						body.updates,
						now_iso,
						body.pushed_by,
						body.push_username
					);
					await query_cell_update(tx_deps, lookup.cell_id, { data: computed.next });
					return computed;
				});
				if (!written) return unauthorized();

				void deps.broadcast.fuz_forge_repo_updated({
					repo_id: body.repo_id,
					head_sha: written.head_sha,
					last_pushed_at: now_iso,
					last_pushed_by: body.pushed_by
				});

				return route_ok({ ok: true });
			}
		})
	];
};
