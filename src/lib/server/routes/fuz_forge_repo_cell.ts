/**
 * The repo cell layer that the repo RPC handlers share: how a repo's cell is looked up,
 * when it is usable, and how it becomes wire output. A repo is one `cell` at
 * `repos/<slug>` with `kind = 'repo'`.
 *
 * Twin of `crates/fuz_forge_server/src/handlers/repo_cell.rs`. `require_spawn_collect` and
 * `shown_cell_path` have no counterpart there, and two members are paired elsewhere. The Rust
 * resolver for mutations is in `handlers/repo_write.rs`, and the twin of
 * `subprocess_failed_error` is `git_unavailable` in `forge_git/read.rs`, which answers with the
 * same messages.
 *
 * @module
 */

import { jsonrpc_errors, type ThrownJsonrpcError } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { quote_ascii } from '@fuzdev/fuz_app/http/origin.ts';
import type { RuntimeDeps } from '@fuzdev/fuz_app/runtime/deps.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { JsonObject } from '@fuzdev/fuz_util/json.ts';
import { hash_blake3 } from '@fuzdev/fuz_util/hash_blake3.ts';
import {
	query_cell_get,
	query_cell_get_by_path,
	type CellRow
} from '@fuzdev/fuz_app/db/cell_queries.ts';

import {
	repo_cell_path,
	narrow_repo_cell_data,
	type RepoCellData
} from '../../fuz_forge/repo/plan_repo.ts';
import { is } from '@fuzdev/fuz_schema/schema.ts';
import { RepoId } from '../../fuz_forge/repo/repo_id.ts';
import { repo_path } from '../../fuz_forge/repo/storage.ts';
import type { SpawnCollect } from '../subprocess.ts';
import type { FuzForgeRepoOutput } from '../../action_specs.ts';

/**
 * Hash a repo's hook secret into the form its cell stores as `hook_secret_hash`: the
 * BLAKE3 of its UTF-8 bytes, in lowercase hex. The plaintext is kept only in the repo's
 * hook scripts on disk.
 *
 * An unkeyed hash is enough, since the secret is a random UUID and can't be guessed
 * offline. The hash is bare hex, not a `blake3:` fact hash, so that the cell layer doesn't
 * take it for a reference to a fact. Twin of `hash_hook_secret` in
 * `handlers/repo_cell.rs`.
 */
export const hash_hook_secret = (secret: string): string => hash_blake3(secret);

/**
 * Convert a repo's cell to its wire output. `null` means the cell isn't a usable repo,
 * because its `data` doesn't narrow or it has no path.
 */
export const repo_cell_to_output = (cell: CellRow): FuzForgeRepoOutput | null => {
	const data = narrow_repo_cell_data(cell.data);
	if (!data || cell.path === null) return null;
	return {
		id: cell.id,
		slug: data.slug,
		name: data.name,
		default_branch: data.default_branch,
		seed_from: data.seed_from,
		seed_completed_at: data.seed_completed_at,
		head_sha: data.head_sha,
		last_pushed_at: data.last_pushed_at,
		last_pushed_by: data.last_pushed_by,
		last_push_username: data.last_push_username,
		created_at: cell.created_at,
		// null until the first edit
		updated_at: cell.updated_at ?? cell.created_at
	};
};

/**
 * A cell's path for a log line: quoted in ASCII on one line, or `null` when it has none.
 * The cell layer holds a path to no grammar, so an admin can write one with a newline in it.
 */
export const shown_cell_path = (path: string | null): string =>
	path === null ? 'null' : quote_ascii(path);

/**
 * Look a repo's cell up by `id` or `slug`. Doesn't check its `data`.
 *
 * @throws ThrownJsonrpcError `not_found('repo')` when there is no such cell of kind
 *   `repo`, or the `id` is no `RepoId`
 */
export const lookup_repo_cell = async (
	query_deps: QueryDeps,
	input: { id?: string; slug?: string }
): Promise<CellRow> => {
	let cell: CellRow | null = null;
	if (input.id !== undefined) {
		if (!is(RepoId, input.id)) throw jsonrpc_errors.not_found('repo');
		cell = await query_cell_get(query_deps, input.id as Uuid);
	} else if (input.slug !== undefined) {
		cell = await query_cell_get_by_path(query_deps, repo_cell_path(input.slug));
	}
	// an admin can put a cell of another kind at `repos/<slug>`
	if (cell?.kind !== 'repo') throw jsonrpc_errors.not_found('repo');
	return cell;
};

/**
 * Resolve a repo by `id` or `slug` to its cell, its narrowed data and its directory on
 * disk, which is named by the cell id.
 *
 * Read through `data` and write back over `raw_data`, the cell's own object, so that keys
 * `RepoCellData` doesn't name survive.
 *
 * @throws ThrownJsonrpcError `not_found('repo')` when the cell is missing or malformed
 */
export const resolve_repo_cell = async (
	deps: Pick<FuzForgeRoutesDeps, 'query_deps' | 'runtime'>,
	log: Logger,
	method: string,
	input: { id?: string; slug?: string }
): Promise<{
	cell: CellRow & { path: string };
	data: RepoCellData;
	raw_data: JsonObject;
	repo_path: string;
}> => {
	const cell = await lookup_repo_cell(deps.query_deps, input);
	const data = narrow_repo_cell_data(cell.data);
	if (!data || cell.path === null) {
		log.warn(`[${method}] malformed cell ${cell.id} (path=${shown_cell_path(cell.path)})`);
		throw jsonrpc_errors.not_found('repo');
	}
	// the null check above narrows `cell.path`, not the type of `cell`
	return {
		cell: cell as CellRow & { path: string },
		data,
		raw_data: cell.data as JsonObject,
		repo_path: repo_path(deps.runtime, cell.id)
	};
};

/**
 * Return `spawn_collect`, which `FuzForgeRoutesDeps` leaves optional. Call it before any
 * database work, so that a server without one fails at once.
 *
 * @param unavailable_message - the message the client gets
 * @throws ThrownJsonrpcError a 503 when `spawn_collect` isn't wired
 */
export const require_spawn_collect = (
	spawn_collect: SpawnCollect | undefined,
	log: Logger,
	method: string,
	unavailable_message: string
): SpawnCollect => {
	if (!spawn_collect) {
		log.error(`[${method}] spawn_collect not configured`);
		throw jsonrpc_errors.service_unavailable(unavailable_message);
	}
	return spawn_collect;
};

/**
 * Log a failed git subprocess and build the 503 to throw for it. It is returned, not
 * thrown, so that a `throw` at the callsite narrows the types after it.
 *
 * @param detail - goes to the log alone, since git's stderr can name paths on the host
 * @param message - the message the client gets
 */
export const subprocess_failed_error = (
	log: Logger,
	method: string,
	cell_path: string,
	detail: string,
	message: string
): ThrownJsonrpcError => {
	log.error(`[${method}] subprocess failed for ${shown_cell_path(cell_path)}: ${detail}`);
	return jsonrpc_errors.service_unavailable(message);
};

export interface FuzForgeRoutesDeps {
	runtime: RuntimeDeps;
	/**
	 * The pool-level db, for the read-only handlers. A mutation uses `ctx.db` instead: its
	 * transaction already holds a connection, so a pool query would deadlock on a driver
	 * with only one.
	 */
	query_deps: QueryDeps;
	/**
	 * Runs git and `chmod` for the repo actions. Without it, all but `fuz_forge_repo_find`
	 * and `fuz_forge_repo_get` answer 503.
	 */
	spawn_collect?: SpawnCollect;
	/**
	 * Whether `fuz_forge_repo_create` clones from a `seed_from` on a private host
	 * (`seed_from_host_is_private`). Set from `FUZ_FORGE_SEED_FROM_ALLOW_PRIVATE_HOSTS`,
	 * `false` by default.
	 */
	seed_from_allow_private_hosts: boolean;
	log: Logger;
}
