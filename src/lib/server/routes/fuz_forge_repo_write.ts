/**
 * Write-side RPC handlers for hosted repos.
 *
 * Each handler runs inside a transaction that the dispatcher opens, and queries through
 * `ctx.db` alone (`FuzForgeRoutesDeps.query_deps` says why). The disk isn't part of that
 * transaction, so create and rotate-secret undo their own disk writes when a step of
 * theirs fails. A transaction refused after the handler returns undoes nothing on disk,
 * so a rotation can leave hooks whose secret the cell doesn't hold, and a create a
 * directory without a cell. Resync writes only the cell.
 *
 * The cell lookups are in `server/routes/fuz_forge_repo_cell.ts`. Twin of
 * `crates/fuz_forge_server/src/handlers/repo_write.rs`.
 *
 * @module
 */

import { rpc_action, type RpcAction } from '@fuzdev/fuz_app/actions/action_types.ts';
import { jsonrpc_errors } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { RuntimeDeps } from '@fuzdev/fuz_app/runtime/deps.ts';
import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { JsonObject } from '@fuzdev/fuz_util/json.ts';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import {
	query_cell_get_by_path,
	query_cell_create,
	query_cell_lock_for_write,
	query_cell_update,
	type CellRow
} from '@fuzdev/fuz_app/db/cell_queries.ts';

import {
	narrow_repo_cell_data,
	repo_cell_path,
	type RepoCellData
} from '../../fuz_forge/repo/plan_repo.ts';
import { format_issue, parse } from '@fuzdev/fuz_schema/schema.ts';
import { RepoSlug, repo_name_from_slug } from '../../fuz_forge/repo/repo_id.ts';
import {
	seed_from_host_is_private,
	seed_from_url_canonical,
	SEED_FROM_HOST_MESSAGE,
	SEED_FROM_URL_MESSAGE
} from '../../fuz_forge/repo/seed_from.ts';
import {
	build_callback_url_base,
	clone_bare_repo,
	init_bare_repo,
	install_hooks,
	remove_repo_dir,
	repo_path,
	restore_hooks,
	set_default_head,
	snapshot_hooks,
	type HookSnapshot,
	HOOK_WRITE_TIMEOUT_MS,
	REPO_ASSEMBLY_TIMEOUT_MS,
	RepoStorageTimeoutError,
	type RepoStorageDeps
} from '../../fuz_forge/repo/storage.ts';
import { read_default_branch_tip } from '../git/read.ts';
import { spawn_collect_within } from '../subprocess.ts';
import { to_iso8601_seconds } from '@fuzdev/fuz_app/timestamp.ts';
import {
	hash_hook_secret,
	repo_cell_to_output,
	resolve_repo_cell,
	require_spawn_collect,
	subprocess_failed_error,
	type FuzForgeRoutesDeps
} from './fuz_forge_repo_cell.ts';
import {
	fuz_forge_repo_create_action_spec,
	fuz_forge_repo_resync_action_spec,
	fuz_forge_repo_rotate_secret_action_spec,
	type FuzForgeRepoCreateInput,
	type FuzForgeRepoCreateOutput,
	type FuzForgeRepoMutationInput,
	type FuzForgeRepoResyncOutput,
	type FuzForgeRepoRotateSecretOutput
} from '../../action_specs.ts';

/**
 * The message for a seeded create whose on-disk assembly failed. It is fixed because git's
 * stderr names the store's path and the cell id, which only the operator should see, so
 * the detail goes to the log. The Rust twin answers with the same text, as it does for
 * each message below.
 */
export const REPO_CREATE_SEED_FAILED_MESSAGE = 'repo create failed: seed clone failed';
/** The unseeded form of `REPO_CREATE_SEED_FAILED_MESSAGE`. */
export const REPO_CREATE_ASSEMBLY_FAILED_MESSAGE = 'repo create failed: repo assembly failed';

/** The 503 message for a seeded create that ran past `REPO_ASSEMBLY_TIMEOUT_MS`. */
export const REPO_CREATE_SEED_TIMED_OUT_MESSAGE = 'repo create failed: seed clone timed out';
/** The unseeded form of `REPO_CREATE_SEED_TIMED_OUT_MESSAGE`. */
export const REPO_CREATE_ASSEMBLY_TIMED_OUT_MESSAGE = 'repo create failed: repo assembly timed out';

/**
 * The message for a rotation that couldn't read the installed hook scripts, and so changed
 * nothing.
 */
export const ROTATE_SECRET_UNREADABLE_MESSAGE =
	'rotate-secret failed; hook scripts unreadable, nothing changed';
/** The message for a rotation that couldn't write the new scripts and restored the old ones. */
export const ROTATE_SECRET_REVERTED_MESSAGE = 'rotate-secret failed; reverted to old secret';
/** The message for a rotation that couldn't write the new scripts nor restore the old ones. */
export const ROTATE_SECRET_PARTIAL_MESSAGE =
	'rotate-secret partially applied: hook scripts on disk may not match cell.hook_secret_hash; manual reconciliation required';

/**
 * Resolve a repo as `resolve_repo_cell` does, and hold its cell's row until the
 * transaction ends. A mutation writes the cell's whole `data` back, so a push or a
 * rotation that landed between its read and its write would be undone.
 */
const resolve_and_lock_repo_cell = async (
	deps: Pick<FuzForgeRoutesDeps, 'query_deps' | 'runtime'>,
	log: Logger,
	method: string,
	input: { id?: string; slug?: string }
): ReturnType<typeof resolve_repo_cell> => {
	const resolved = await resolve_repo_cell(deps, log, method, input);
	// what the row held before the lock may be out of date
	const locked = await query_cell_lock_for_write(deps.query_deps, resolved.cell.id);
	const data = locked && narrow_repo_cell_data(locked.data);
	if (!data) throw jsonrpc_errors.not_found('repo');
	return { ...resolved, data, raw_data: locked.data as JsonObject };
};

/**
 * Time limit of the git run in a resync, which holds the cell's row. A push's callback
 * waits for that row, and the hook gives it 5 s, so the limit stays well under that.
 */
const RESYNC_GIT_TIMEOUT_MS = 2000;

interface AssembleRepoDeps {
	storage: RepoStorageDeps;
	runtime: RuntimeDeps;
	/** The request's transaction, so that the seeded-tip write rolls back with the create. */
	tx_deps: QueryDeps;
}

interface AssembleRepoOptions {
	/** Names the repo's directory, and is the repo id its hook scripts send. */
	cell_id: Uuid;
	/** The canonical seed URL, or `null` for an unseeded create. */
	seed_from: string | null;
	default_branch: string;
	/** The plaintext secret, for the hook scripts. The cell holds its digest. */
	hook_secret: string;
	/** The data the create wrote, which the seeded-tip write sends again with its `head_sha`. */
	cell_data: RepoCellData;
}

/**
 * Build a created repo on disk and, for a seeded one, record its default-branch tip in the
 * cell.
 *
 * Every step that can fail after the cell insert belongs in here, the tip's cell write
 * included, so that one `catch` at the callsite removes the directory and answers the
 * fixed message. A step outside it would leave the directory on disk after the cell rolls
 * back. The Rust twin draws the same boundary.
 *
 * @returns the cell with its tip, or `null` when there is none to record: an unseeded
 *   repo, or a seed without a branch of that name
 * @mutates `options.cell_data` - sets `head_sha` when a seeded tip resolves
 * @throws RepoStorageTimeoutError when a step runs out of time
 * @throws Error when a step fails otherwise
 */
const assemble_repo = async (
	deps: AssembleRepoDeps,
	options: AssembleRepoOptions
): Promise<CellRow | null> => {
	const { storage, runtime, tx_deps } = deps;
	const { cell_id, seed_from, default_branch, hook_secret, cell_data } = options;
	if (seed_from) {
		await clone_bare_repo(storage, cell_id, seed_from);
	} else {
		await init_bare_repo(storage, cell_id);
	}
	await set_default_head(storage, cell_id, default_branch);
	await install_hooks(storage, {
		id: cell_id,
		hook_secret,
		callback_url_base: build_callback_url_base(runtime)
	});
	if (!seed_from) return null;
	// `fuz_forge_repo_log` answers an empty first page while `head_sha` is null, so without
	// this a seeded repo would show no commits until its first push or a resync.
	//
	// `no_such_ref` is no failure: the upstream may have no branch by this name, as when a
	// `master` upstream seeds a `main` repo.
	const tip = await read_default_branch_tip(
		{ spawn_collect: storage.spawn_collect, runtime },
		{ repo_path: repo_path(runtime, cell_id), default_branch }
	);
	if (!tip.ok && tip.reason !== 'no_such_ref') {
		const message = `failed to read seeded default-branch tip: ${tip.detail}`;
		throw tip.reason === 'timed_out' ? new RepoStorageTimeoutError(message) : new Error(message);
	}
	if (!tip.ok) return null;
	cell_data.head_sha = tip.sha;
	// the updated row, so that the response agrees with a `fuz_forge_repo_get` that follows
	return query_cell_update(tx_deps, cell_id, {
		data: cell_data
	});
};

/** Create the mutation RPC actions for hosted repos. */
export const create_fuz_forge_repo_write_rpc_actions = (
	fuz_forge_deps: FuzForgeRoutesDeps
): Array<RpcAction> => {
	const { runtime, spawn_collect, seed_from_allow_private_hosts, log } = fuz_forge_deps;

	return [
		rpc_action(
			fuz_forge_repo_create_action_spec,
			async (input: FuzForgeRepoCreateInput, ctx): Promise<FuzForgeRepoCreateOutput> => {
				const storage: RepoStorageDeps = {
					...runtime,
					spawn_collect: require_spawn_collect(
						spawn_collect,
						log,
						'fuz_forge_repo_create',
						'forge subprocess unavailable'
					)
				};
				const tx_deps: QueryDeps = { db: ctx.db };
				// The schema admits the seed URL but leaves it as spelled. Only the canonical form
				// is used from here on, because the WHATWG parser and git disagree on spellings
				// like `https://host\user:pw@evil/x`: in the canonical form, the host that was
				// checked is the host git dials.
				//
				// Checked before the slug, as on the Rust twin, so that both backends refuse a
				// request that is bad in both ways with the same error.
				let seed_from: string | null = null;
				if (input.seed_from !== undefined) {
					seed_from = seed_from_url_canonical(input.seed_from);
					if (seed_from === null) {
						// unreachable, since the schema's check already ran
						throw jsonrpc_errors.validation_error(`invalid seed_from: ${SEED_FROM_URL_MESSAGE}`);
					}
					// On the canonical host, which is the one git dials. It isn't in the schema
					// because the operator can turn it off.
					if (
						!seed_from_allow_private_hosts &&
						seed_from_host_is_private(new URL(seed_from).hostname)
					) {
						throw jsonrpc_errors.invalid_params(`invalid params: ${SEED_FROM_HOST_MESSAGE}`);
					}
				}

				const { default_branch } = input;
				// the spec only bounds the length, so the `org/repo` shape is checked here
				const slug_parsed = parse(RepoSlug, input.slug);
				if (!slug_parsed.ok) {
					throw jsonrpc_errors.validation_error(
						`invalid slug: ${slug_parsed.issues.map((i) => i.message ?? format_issue(i)).join('; ')}`
					);
				}
				const slug = slug_parsed.value;
				const name = repo_name_from_slug(slug);

				// for a readable error: the unique index on the path is what settles a race
				const existing = await query_cell_get_by_path(tx_deps, repo_cell_path(slug));
				if (existing) throw jsonrpc_errors.conflict(`repo slug already exists: ${slug}`);

				const hook_secret = crypto.randomUUID();
				const seed_completed_at = seed_from ? to_iso8601_seconds(new Date()) : null;
				const cell_data: RepoCellData = {
					slug,
					name,
					default_branch,
					seed_from,
					seed_completed_at,
					hook_secret_hash: hash_hook_secret(hook_secret),
					head_sha: null,
					last_pushed_at: null,
					last_pushed_by: null,
					last_push_username: null
				};

				let seeded_cell: CellRow | null = null;

				// The cell comes first because its id names the directory and goes into the hook
				// scripts. A throw from here on rolls the cell back with the transaction, and the
				// `catch` removes the directory.
				const cell = await query_cell_create(tx_deps, {
					path: repo_cell_path(slug),
					data: cell_data,
					kind: 'repo',
					// an actor id, not an account id
					created_by: ctx.auth.actor.id
				});

				try {
					seeded_cell = await assemble_repo(
						{
							storage: {
								...storage,
								spawn_collect: spawn_collect_within(storage.spawn_collect, REPO_ASSEMBLY_TIMEOUT_MS)
							},
							runtime,
							tx_deps
						},
						{ cell_id: cell.id, seed_from, default_branch, hook_secret, cell_data }
					);
				} catch (err) {
					await remove_repo_dir(runtime, cell.id);
					const detail = to_error_message(err);
					log.error(`[fuz_forge_repo_create] failed for slug=${slug}: ${detail}`);
					// `detail` goes to the log alone, for the reason
					// `REPO_CREATE_SEED_FAILED_MESSAGE` gives
					if (err instanceof RepoStorageTimeoutError) {
						throw jsonrpc_errors.service_unavailable(
							seed_from
								? REPO_CREATE_SEED_TIMED_OUT_MESSAGE
								: REPO_CREATE_ASSEMBLY_TIMED_OUT_MESSAGE
						);
					}
					throw jsonrpc_errors.internal_error(
						seed_from ? REPO_CREATE_SEED_FAILED_MESSAGE : REPO_CREATE_ASSEMBLY_FAILED_MESSAGE
					);
				}

				const output = repo_cell_to_output(seeded_cell ?? cell);
				if (!output) {
					// unreachable, since `cell_data` was built above
					throw jsonrpc_errors.internal_error('repo create produced a malformed cell');
				}
				return { repo: output };
			}
		),
		rpc_action(
			fuz_forge_repo_resync_action_spec,
			async (input: FuzForgeRepoMutationInput, ctx): Promise<FuzForgeRepoResyncOutput> => {
				const sc = require_spawn_collect(
					spawn_collect,
					log,
					'fuz_forge_repo_resync',
					'forge subprocess unavailable'
				);
				const tx_deps: QueryDeps = { db: ctx.db };
				const {
					cell,
					data,
					raw_data,
					repo_path: resync_repo_path
				} = await resolve_and_lock_repo_cell(
					{ query_deps: tx_deps, runtime },
					log,
					'fuz_forge_repo_resync',
					input
				);
				const tip = await read_default_branch_tip(
					{ spawn_collect: spawn_collect_within(sc, RESYNC_GIT_TIMEOUT_MS), runtime },
					{ repo_path: resync_repo_path, default_branch: data.default_branch }
				);
				if (!tip.ok && tip.reason !== 'no_such_ref') {
					// git failing says nothing about the tip, so the known `head_sha` stays
					throw subprocess_failed_error(
						log,
						'fuz_forge_repo_resync',
						cell.path,
						tip.detail,
						'failed to read default-branch tip'
					);
				}
				const previous_head_sha = data.head_sha;
				const head_sha = tip.ok ? tip.sha : null;
				if (head_sha !== previous_head_sha) {
					// over the raw object, so that keys `RepoCellData` doesn't name survive
					const next_data: JsonObject = { ...raw_data, head_sha };
					await query_cell_update(tx_deps, cell.id, { data: next_data });
				}
				// TODO: insert fuz_forge_repo_event row
				// {event_type: 'resync', actor_id: ctx.auth.account.id,
				//  payload: {previous_head_sha, head_sha}}.
				return { previous_head_sha, head_sha };
			}
		),
		rpc_action(
			fuz_forge_repo_rotate_secret_action_spec,
			async (input: FuzForgeRepoMutationInput, ctx): Promise<FuzForgeRepoRotateSecretOutput> => {
				const storage: RepoStorageDeps = {
					...runtime,
					spawn_collect: require_spawn_collect(
						spawn_collect,
						log,
						'fuz_forge_repo_rotate_secret',
						'forge subprocess unavailable'
					)
				};
				const tx_deps: QueryDeps = { db: ctx.db };
				const { cell, raw_data } = await resolve_and_lock_repo_cell(
					{ query_deps: tx_deps, runtime },
					log,
					'fuz_forge_repo_rotate_secret',
					input
				);
				const new_secret = crypto.randomUUID();
				const callback_url_base = build_callback_url_base(runtime);

				// The cell holds only the old secret's digest, so undoing a failed rewrite takes
				// the old scripts' text, read before anything changes.
				let snapshot: HookSnapshot;
				// each call gets a budget of its own, so a rewrite that used up its time can still
				// be undone
				const within_hook_budget = (): RepoStorageDeps => ({
					...storage,
					spawn_collect: spawn_collect_within(storage.spawn_collect, HOOK_WRITE_TIMEOUT_MS)
				});
				try {
					snapshot = await snapshot_hooks(storage, cell.id);
				} catch (read_err) {
					log.error(
						`[fuz_forge_repo_rotate_secret] hook read failed for ${cell.path}: ${to_error_message(read_err)}`
					);
					throw jsonrpc_errors.internal_error(ROTATE_SECRET_UNREADABLE_MESSAGE);
				}

				// Written before the scripts, so that a failure to write it leaves them alone. A
				// throw further down rolls it back.
				//
				// The raw object is spread, as in resync, less a plaintext `hook_secret` that an
				// older cell may still carry.
				const { hook_secret: _legacy_plaintext, ...kept_data } = raw_data;
				const next_data: JsonObject = {
					...kept_data,
					hook_secret_hash: hash_hook_secret(new_secret)
				};
				await query_cell_update(tx_deps, cell.id, { data: next_data });

				try {
					await install_hooks(within_hook_budget(), {
						id: cell.id,
						hook_secret: new_secret,
						callback_url_base
					});
				} catch (forward_err) {
					const forward_detail = to_error_message(forward_err);
					log.error(
						`[fuz_forge_repo_rotate_secret] hook write failed for ${cell.path}: ${forward_detail}`
					);
					try {
						await restore_hooks(within_hook_budget(), cell.id, snapshot);
					} catch (rollback_err) {
						const rb_detail = to_error_message(rollback_err);
						log.error(
							`[fuz_forge_repo_rotate_secret] disk rollback failed for ${cell.path}: ${rb_detail}`
						);
						throw jsonrpc_errors.internal_error(ROTATE_SECRET_PARTIAL_MESSAGE);
					}
					throw jsonrpc_errors.internal_error(ROTATE_SECRET_REVERTED_MESSAGE);
				}
				// TODO: insert fuz_forge_repo_event row
				// {event_type: 'rotate_secret', actor_id: ctx.auth.account.id}.
				return { ok: true as const };
			}
		)
	];
};
