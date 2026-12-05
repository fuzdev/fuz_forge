/**
 * API route specs for the fuz_forge file store.
 *
 * Upload, download, list, and delete files. **Cell-primary**: file metadata
 * lives in a `cell` at the globally unique path `files/<filename>` with the
 * top-level `cell.kind = 'file'`; bytes live in the content-addressed `FactStore`
 * (embedded or disk-backed by size). The cell and the fact are the only two
 * records a file has — the Rust forge (`crates/fuz_forge_server/src/files/handlers.rs`)
 * is the twin of these handlers and both speak the same cell + fact contract.
 *
 * The file cell carries the BLAKE3 fact hash (for content addressing +
 * `extract_refs`), the file's only digest; a download sends it as the
 * `X-Blake3-Hash` header. No transaction spans the fact-store + cell boundary:
 * the bytes stream into the fact store first, outside any transaction (the
 * fact may land on disk, and a stream must not hold a connection). The cell
 * write that follows — the upload's create or update, the delete's soft-delete
 * — runs in a transaction of its own (`transaction_with_post_commit_rollback`),
 * so the spine's pre-commit role snapshot reconfirm holds it to the authority
 * the route was admitted on: a revoke that commits while the upload streams
 * refuses the cell write 403 `role_revoked`, and the fact it streamed is left
 * unreferenced, as a refused upload's always is.
 *
 * ## Concurrency
 *
 * The cell is read inside the write's transaction, never before the stream, so
 * a write is decided against the cell as it stands when it lands. An upload
 * reads the cell by path and answers `unchanged` (same hash, no write), updates
 * it, or creates it — and creates it as well when its update matches no row
 * because a delete committed since the read: the read takes no lock (one
 * engine has no row locks), so nothing holds the row between the two. Two
 * first uploads of one name can both read no cell, and with no row there is
 * nothing to lock on any engine: the second create fails on the live-path
 * unique index, and the upload retries once in a fresh transaction, which
 * reads the winner's cell and updates it or answers `unchanged`. A second
 * conflict answers 409 `cell_path_taken`. A delete reads and soft-deletes in
 * one transaction, and answers 404 `file_not_found` when the read finds no
 * cell or the delete matches no row (a concurrent delete won). Every
 * transaction that commits ends with the role snapshot reconfirm, whatever it
 * wrote; one rolled back on a lost create commits nothing and skips it.
 * The Rust twin does the same.
 *
 * ## Authority
 *
 * Every **per-file** route funnels through `enforce_capability`, which resolves
 * the two per-token axes in one place: the forge's resource-bound policy when
 * the token has one, and the spine's `api_token.scope` when it does not. The
 * list route is the one exception, by design: it filters to the readable set
 * rather than refusing, so it takes the scope half through `enforce_surface`
 * and applies `policy_check` per entry. See `fuz_forge_token_surfaces.ts` for
 * why a whole-surface refusal would be the wrong gate here.
 *
 * @module
 */

import { define_route, type RouteSpec } from '@fuzdev/fuz_app/http/route_spec.ts';
import {
	route_fail,
	route_ok,
	route_raw,
	type RouteFailOf
} from '@fuzdev/fuz_app/http/route_result.ts';
import {
	array,
	boolean,
	literal,
	loose_object,
	object,
	string,
	unknown
} from '@fuzdev/fuz_schema/schema.ts';
import {
	ERROR_PAYLOAD_TOO_LARGE,
	REST_INVALID_QUERY_PARAMS,
	REST_INVALID_ROUTE_PARAMS,
	REST_TOKEN_SCOPE_REQUIRED,
	rest_error
} from '@fuzdev/fuz_app/http/error_schemas.ts';
import { ActingActor, type Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import {
	transaction_with_post_commit_rollback,
	type RequestEffectsContext
} from '@fuzdev/fuz_app/http/pending_effects.ts';
import { is_pg_unique_violation } from '@fuzdev/fuz_app/db/pg_error.ts';
import { ERROR_CELL_PATH_TAKEN } from '@fuzdev/fuz_app/auth/cell_action_specs.ts';
import type { JsonObject } from '@fuzdev/fuz_util/json.ts';
import type { AsyncSemaphore } from '@fuzdev/fuz_util/async.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { HeldFactStore } from '@fuzdev/fuz_app/db/fact_store.ts';
import { FACT_HASH_PREFIX, is_fact_hash, type FactHash } from '@fuzdev/fuz_util/hash_schemas.ts';
import {
	FactPayloadTooLargeError,
	FactStorageFullError
} from '@fuzdev/fuz_app/db/fact_store_errors.ts';
import { free_space_bytes, has_sufficient_free_space } from '../free_space.ts';
import {
	enforce_capability,
	enforce_surface,
	load_request_authority,
	REST_FORBIDDEN
} from '../fuz_forge_token_policy_hydrate.ts';
import { policy_check } from '../fuz_forge_token_policy.ts';
import { SURFACE_FILE_STORE } from '../fuz_forge_token_surfaces.ts';
import {
	query_cell_create,
	query_cell_delete,
	query_cell_get_by_path,
	query_cell_update
} from '@fuzdev/fuz_app/db/cell_queries.ts';
import { query_addressed_cells_by_kind } from '../db/fuz_forge_cell_queries.ts';
import { first_query_param } from '../query_params.ts';
import type { FileMetaOutput } from '../../fuz_forge/file_meta.ts';

/** The code of a file-store miss: no file at the key, or its bytes are gone. */
export const ERROR_FILE_NOT_FOUND = 'file_not_found';

/** The code of an upload whose body is empty. */
export const ERROR_EMPTY_BODY = 'empty_body';

/** The code of an upload refused for disk space, before or while streaming. */
export const ERROR_STORAGE_FULL = 'storage_full';

/** A file-store miss, at 404. */
export const REST_FILE_NOT_FOUND = rest_error(404, ERROR_FILE_NOT_FOUND, { message: string });

/** An upload with an empty body, at 400. */
export const REST_EMPTY_BODY = rest_error(400, ERROR_EMPTY_BODY, { message: string });

/**
 * An upload over `max_upload_bytes`, at 413 — fuz_app's `payload_too_large`
 * code, with the cap in `message`. The upload route is outside the generic
 * body cap, so this is the only 413 it answers.
 */
export const REST_FILE_TOO_LARGE = rest_error(413, ERROR_PAYLOAD_TOO_LARGE, { message: string });

/** An upload the fact-store volume can't hold, at 507. */
export const REST_STORAGE_FULL = rest_error(507, ERROR_STORAGE_FULL);

/**
 * An upload whose create lost the file's path to concurrent writers twice —
 * the first conflict is retried (module doc §Concurrency) — at 409, the
 * spine's `cell_path_taken` code.
 */
export const REST_CELL_PATH_TAKEN = rest_error(409, ERROR_CELL_PATH_TAKEN);

/** The answer to a file-store miss, the body every per-file route shares. */
const file_not_found = (): RouteFailOf<typeof REST_FILE_NOT_FOUND> =>
	route_fail(REST_FILE_NOT_FOUND, { message: 'File not found' });

/** The answer to an upload with an empty body. */
const empty_body = (): RouteFailOf<typeof REST_EMPTY_BODY> =>
	route_fail(REST_EMPTY_BODY, { message: 'Empty body' });

/** The answer to an upload over `max_upload_bytes`. */
const file_too_large = (message: string): RouteFailOf<typeof REST_FILE_TOO_LARGE> =>
	route_fail(REST_FILE_TOO_LARGE, { message });

/** Dependencies for file store routes. */
export interface FileRoutesDeps {
	query_deps: QueryDeps;
	max_upload_bytes: number;
	/**
	 * Content-addressed fact substrate — file bytes live here. Held, so every
	 * upload records the acting admin as the bytes' holder (cell ref admission).
	 */
	fact_store: HeldFactStore;
	/**
	 * Disk root backing the fact store (`env.FUZ_FORGE_FACT_STORE_PATH`), for the
	 * free-space preflight. `undefined` (embedded-only, no disk overflow) skips
	 * the preflight — there's no volume whose free space to probe.
	 */
	disk_root?: string;
	/**
	 * Free-space headroom (bytes) kept beyond a declared upload — the upload is
	 * rejected with `507 storage_full` when `free < declared + margin`. The
	 * per-request cap bounds one upload; this bounds the *aggregate* so
	 * concurrent uploads can't fill the disk to zero.
	 */
	free_space_margin_bytes: number;
	/**
	 * Bounds how many uploads stream to disk concurrently — a permit is held
	 * across `put_stream`, so excess uploads wait rather than racing to fill the
	 * disk (caps aggregate in-flight temp churn on top of the preflight).
	 */
	upload_semaphore: AsyncSemaphore;
	/**
	 * Logged on the free-space-probe-rejected + probe-failed-open paths, and on
	 * a failed token-policy read (`hydrate_policy`).
	 */
	log: Pick<Logger, 'warn' | 'error'>;
}

/**
 * Cell `data` shape for a file. BLAKE3 string is set explicitly so
 * `extract_refs` lifts it into `cell.refs` for reverse-lookup ("which
 * cells reference this fact?").
 *
 * Extends `JsonObject` so the literal is directly assignable to
 * `cell.data: Json` without a cast.
 */
interface FileCellData extends JsonObject {
	content_type: string;
	size: number;
	blake3: FactHash;
}

/**
 * Global `cell.path` prefix for file-store cells. A file's cell lives at
 * `${FILE_PATH_PREFIX}${filename}` — the prefix keeps file paths from
 * colliding with other cell kinds (e.g. repos) now that `path` is
 * globally unique rather than hub-scoped.
 */
const FILE_PATH_PREFIX = 'files/';

/** Build the canonical `cell.path` for a file from its filename. */
const file_cell_path = (filename: string): string => `${FILE_PATH_PREFIX}${filename}`;

/** Recover the bare filename from a file cell's prefixed `cell.path`. */
const filename_from_cell_path = (path: string): string =>
	path.startsWith(FILE_PATH_PREFIX) ? path.slice(FILE_PATH_PREFIX.length) : path;

/** Allowed key charset — `[A-Za-z0-9._/-]`, matching `validate_forge_key`. */
const FILE_KEY_CHARSET = /^[A-Za-z0-9._/-]+$/;

/**
 * Traversal-safe filename validation — the TS twin of Rust's
 * `fuz_storage::validate_forge_key`. Allows interior `/` (the release layout is
 * path-structured, `tools/<name>/<version>/...`); rejects empty, over-length
 * (>512), absolute (leading `/`), trailing `/`, empty / `.` / `..` /
 * leading-dot segments, and out-of-charset keys. Both backends must accept and
 * reject the same keys (cross-backend parity).
 *
 * Filenames here are DB cell-path keys (`files/<filename>`), not filesystem
 * paths — bytes are content-addressed by blake3 in the `FactStore` — so this is
 * key hygiene + producer parity, not an FS-escape defense (there is no
 * filename-derived filesystem path to traverse).
 */
const is_valid_file_key = (key: string): boolean => {
	if (key.length === 0 || key.length > 512) return false;
	if (key.startsWith('/') || key.endsWith('/')) return false;
	for (const segment of key.split('/')) {
		if (segment.length === 0) return false;
		if (segment === '.' || segment === '..') return false;
		if (segment.startsWith('.')) return false;
	}
	return FILE_KEY_CHARSET.test(key);
};

/**
 * The catch-all `filename` param. Every decoded key passes the schema; its
 * grammar (`is_valid_file_key`) is checked in-handler, so a malformed key's 400
 * comes after the auth gates — no route shape to a caller they refuse. An
 * escape that doesn't decode is the spine's 400 ahead of them, where the Rust
 * twin's `Path` keeps it literal and answers the auth refusal.
 */
const FileKeyParams = object({ filename: string });

/**
 * Create the file store API route specs.
 *
 * File metadata cells live at the globally unique `files/<filename>`
 * path with the top-level `cell.kind = 'file'`; there is no hub to resolve.
 */
export const create_file_route_specs = (deps: FileRoutesDeps): Array<RouteSpec> => {
	const {
		query_deps,
		max_upload_bytes,
		fact_store,
		disk_root,
		free_space_margin_bytes,
		upload_semaphore,
		log
	} = deps;
	const policy_deps = { query_deps, log };

	return [
		// POST /:filename{.+} — upload a file (admin, not keeper — stores bytes, doesn't execute).
		// Catch-all param so path-structured keys (`tools/<name>/...`) match.
		define_route({
			method: 'POST',
			path: '/:filename{.+}',
			auth: { account: 'required', actor: 'required', roles: ['admin'] },
			description: 'Upload a file to the file store',
			input: literal(null),
			raw_body: true,
			query: object({ acting: ActingActor }),
			params: FileKeyParams,
			output: loose_object({ filename: string }),
			errors: [
				REST_INVALID_ROUTE_PARAMS,
				REST_EMPTY_BODY,
				REST_TOKEN_SCOPE_REQUIRED,
				REST_FORBIDDEN,
				REST_FILE_TOO_LARGE,
				REST_STORAGE_FULL,
				REST_CELL_PATH_TAKEN
			],
			// The fact-store and cell writes can't share a single PG transaction
			// (the fact bytes may land on a different substrate, and the stream
			// must not hold a connection), so skip the framework's
			// auto-transaction wrap: the stream runs on its own, and the cell
			// write opens its own transaction, which the role snapshot reconfirm
			// closes.
			transaction: false,
			handler: async (route) => {
				const { filename } = route.params;
				if (!is_valid_file_key(filename)) {
					return route_fail(REST_INVALID_ROUTE_PARAMS);
				}

				const authority = await load_request_authority(policy_deps, route.credential);
				const denied = enforce_capability(
					authority,
					{ kind: 'files.write', filename },
					SURFACE_FILE_STORE
				);
				if (denied) return denied;

				// Reject an over-cap upload from the declared `Content-Length` before
				// reading a byte — the cheap, common path. `put_stream`'s byte counter
				// is the backstop for a chunked / mis-declared length. A missing or
				// non-numeric header is `NaN` (never `> max`), so chunked uploads pass
				// here and rely on the mid-stream counter.
				const declared_content_length = parse_content_length(
					route.request.headers.get('Content-Length')
				);
				if (declared_content_length !== null && declared_content_length > max_upload_bytes) {
					// The size and storage refusals close the connection: the client
					// may still be sending a large body, nothing reads the rest, and a
					// keep-alive answer leaves `@hono/node-server` draining it until its
					// window passes, failing the next request on the connection.
					route.close_connection();
					return file_too_large(
						`File too large: ${declared_content_length} bytes exceeds ${max_upload_bytes} byte limit`
					);
				}

				// the acting admin: stamped on the cell write and recorded as the
				// fact's holder, which cell ref admission reads
				const actor_id = route.auth.actor.id;

				// Bound concurrent streaming uploads: hold a permit across the
				// preflight + `put_stream` so at most `max_concurrent_uploads` stream
				// to disk at once. Taken after the cheap rejects above so an over-cap
				// or actorless upload doesn't consume a permit. `try`/`finally` releases
				// it on every exit (success, 413, 507, throw).
				await upload_semaphore.acquire();
				try {
					// Disk-budget preflight: reject before streaming when the volume
					// wouldn't hold the declared upload plus the configured headroom
					// (`507 storage_full`). Best-effort + fail-open — no-op without both
					// a disk root and a declared length; a probe failure proceeds.
					const budget = await check_disk_budget(
						disk_root,
						declared_content_length,
						free_space_margin_bytes,
						log
					);
					if (!budget) {
						route.close_connection();
						return route_fail(REST_STORAGE_FULL);
					}

					const content_type = infer_content_type(filename);
					const cell_path = file_cell_path(filename);

					// Stream the body into the fact store: bounded memory,
					// content-addressed, cap enforced mid-stream. An absent body (e.g. a
					// GET-shaped request) is treated as an empty upload → 400 below.
					const body = route.request.body ?? empty_stream();
					let outcome;
					try {
						outcome = await fact_store.put_stream(body, max_upload_bytes, {
							content_type,
							refs: [],
							holder: actor_id
						});
					} catch (err) {
						if (err instanceof FactPayloadTooLargeError) {
							route.close_connection();
							return file_too_large(`File too large: exceeds ${max_upload_bytes} byte limit`);
						}
						// Mid-stream disk-full (ENOSPC) — the backstop for what the
						// free-space preflight can't catch (chunked uploads, TOCTOU races).
						if (err instanceof FactStorageFullError) {
							route.close_connection();
							return route_fail(REST_STORAGE_FULL);
						}
						throw err;
					}

					if (outcome.size === 0) {
						return empty_body();
					}

					const blake3_hash = outcome.hash.slice(FACT_HASH_PREFIX.length);
					const cell_data: FileCellData = {
						content_type,
						size: outcome.size,
						blake3: outcome.hash
					};

					// The cell write in a transaction of its own, decided against the
					// cell as it stands inside it (module doc §Concurrency), so the
					// spine's role snapshot reconfirm runs last before its commit: a
					// grant revoked while the body streamed refuses it.
					const write_cell = (tx_ctx: RequestEffectsContext): Promise<UploadStatus> =>
						write_file_cell(tx_ctx, cell_path, cell_data, actor_id);
					let status: UploadStatus;
					try {
						status = await transaction_with_post_commit_rollback(route, write_cell);
					} catch (err) {
						if (!is_pg_unique_violation(err)) throw err;
						// a concurrent upload created the path first: once more, in a
						// fresh transaction, which reads the winner's cell
						try {
							status = await transaction_with_post_commit_rollback(route, write_cell);
						} catch (retry_err) {
							if (!is_pg_unique_violation(retry_err)) throw retry_err;
							return route_fail(REST_CELL_PATH_TAKEN);
						}
					}

					return route_ok({
						filename,
						blake3_hash,
						size_bytes: outcome.size,
						content_type,
						status
					});
				} finally {
					upload_semaphore.release();
				}
			}
		}),

		// GET / — list all files. Distinct path from the catch-all `/:filename{.+}`
		// (which needs ≥1 trailing segment), so no shadowing.
		define_route({
			method: 'GET',
			path: '/',
			auth: { account: 'required', actor: 'none' },
			description: 'List all files in the file store',
			input: literal(null),
			output: loose_object({ files: array(unknown) }),
			errors: [REST_TOKEN_SCOPE_REQUIRED],
			handler: async (route) => {
				const authority = await load_request_authority(policy_deps, route.credential);
				// Ahead of the listing query, matching every other route's
				// refuse-before-work placement: a token with no policy row has
				// nothing to filter *by*, so it is refused outright rather than
				// shown everything (which is what the policy-less branch used to
				// do) — and it should not cost a full store enumeration to be told.
				const denied = enforce_surface(authority, SURFACE_FILE_STORE);
				if (denied) return denied;

				// TODO: unbounded — the whole `file` kind is read into memory and
				// serialized as one response, so a store of N files costs N rows
				// and N metadata objects per list call. Bounding it is a
				// **product** change, not an internal one: the store is the
				// namespace, so a page cap would silently hide files from a
				// client that asked for the list, and paging needs a cursor on
				// the wire, in `fuzf file list`, and on both backends at once.
				// Revisit when a real store outgrows one response. Twin TODO:
				// `crates/fuz_forge_server/src/files/handlers.rs`. Only cells at a
				// path: a pathless `file` cell is no entry, and the scan never loads
				// one (`query_addressed_cells_by_kind`).
				const cells = await query_addressed_cells_by_kind(query_deps, 'file');

				const merged: Array<FileMetaOutput> = [];
				for (const cell of cells) {
					if (!cell.path) continue;
					const file_data = narrow_file_cell_data(cell.data);
					if (!file_data) continue;
					merged.push(
						file_meta_view(
							filename_from_cell_path(cell.path),
							file_data,
							cell.updated_at ?? cell.created_at
						)
					);
				}

				// Byte/codepoint order, not locale collation — file keys are ASCII
				// (`FILE_KEY_CHARSET`), so this is identical to the Rust twin's
				// `str::cmp` (UTF-8 byte order) in `files/handlers.rs`. `localeCompare` would
				// diverge (it reorders case and punctuation per the runtime locale).
				merged.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));

				// Scoped tokens see only entries their policy permits to read.
				// Filter rather than 403 — list is the entry point CLIs use to
				// discover what they CAN read. The scope half already ran above.
				const { policy } = authority;
				const visible = policy
					? merged.filter((entry) =>
							policy_check(policy, { kind: 'files.read', filename: entry.filename })
						)
					: merged;
				return route_ok({ files: visible });
			}
		}),

		// GET /:filename{.+} — download a file, or (with `?meta`) its metadata JSON.
		// One handler for both: they share the `files.read` gate, validation, and
		// cell lookup; `?meta` only flips whether the bytes are fetched. The
		// metadata endpoint can't be a `/:filename/meta` suffix because the Rust
		// twin's axum 0.8 catch-all must be terminal, so it rides as a query param
		// on the same GET (keeping one validation + capability path, no drift).
		define_route({
			method: 'GET',
			path: '/:filename{.+}',
			auth: { account: 'required', actor: 'none' },
			description: 'Download a file (or its metadata with ?meta) from the file store',
			input: literal(null),
			// The `?meta` branch returns JSON (validated in DEV); the download branch
			// returns raw bytes (non-JSON → output validation skips it).
			params: FileKeyParams,
			output: loose_object({ filename: string }),
			errors: [
				REST_INVALID_ROUTE_PARAMS,
				REST_INVALID_QUERY_PARAMS,
				REST_TOKEN_SCOPE_REQUIRED,
				REST_FORBIDDEN,
				REST_FILE_NOT_FOUND
			],
			handler: async (route) => {
				const { filename } = route.params;
				if (!is_valid_file_key(filename)) {
					return route_fail(REST_INVALID_ROUTE_PARAMS);
				}

				const authority = await load_request_authority(policy_deps, route.credential);
				const denied = enforce_capability(
					authority,
					{ kind: 'files.read', filename },
					SURFACE_FILE_STORE
				);
				if (denied) return denied;

				const cell = await query_cell_get_by_path(query_deps, file_cell_path(filename));
				const file_data = cell ? narrow_file_cell_data(cell.data) : null;
				if (!cell || !file_data) {
					return file_not_found();
				}

				// `?meta`: metadata only — no fact-store byte fetch. Presence
				// selects the branch whatever the value (a bare `?meta` reads as
				// the empty string), and any other key is ignored. Read off the
				// strictly read query rather than through Hono's `c.req.query`,
				// which decodes leniently — the same convergence the git route's
				// `?service=` made, and what lets the Rust twin drop its axum
				// `Query<T>` extractor (whose pre-auth 400 on a duplicate key
				// had no counterpart here). A query that doesn't decode is
				// refused here, past the gates above, as the Rust twin refuses it.
				const meta = first_query_param(route.query_pairs, 'meta');
				if (!meta.ok) return route_fail(REST_INVALID_QUERY_PARAMS);
				if (meta.value !== undefined) {
					return route_ok(file_meta_view(filename, file_data, cell.updated_at ?? cell.created_at));
				}

				const bytes = await fact_store.get(file_data.blake3);
				if (!bytes) {
					return file_not_found();
				}

				// `Content-Length` is intentionally NOT set here: the body is a
				// fully-buffered `Uint8Array`, so every runtime derives the length
				// from it (`@hono/node-server`, `Bun.serve`).
				return route_raw({
					status: 200,
					headers: {
						'Content-Type': file_data.content_type,
						'Content-Disposition': `attachment; filename="${filename}"`,
						'X-Blake3-Hash': file_data.blake3.slice(FACT_HASH_PREFIX.length)
					},
					body: bytes
				});
			}
		}),

		// DELETE /:filename{.+} — delete a file (admin, not keeper — data management, not execution)
		define_route({
			method: 'DELETE',
			path: '/:filename{.+}',
			auth: { account: 'required', actor: 'required', roles: ['admin'] },
			description: 'Delete a file from the file store',
			input: literal(null),
			query: object({ acting: ActingActor }),
			params: FileKeyParams,
			output: loose_object({ deleted: boolean }),
			errors: [
				REST_INVALID_ROUTE_PARAMS,
				REST_TOKEN_SCOPE_REQUIRED,
				REST_FORBIDDEN,
				REST_FILE_NOT_FOUND
			],
			// Matches POST: the soft-delete opens its own transaction, which the
			// role snapshot reconfirm closes. See POST's `transaction: false`
			// comment.
			transaction: false,
			handler: async (route) => {
				const { filename } = route.params;
				if (!is_valid_file_key(filename)) {
					return route_fail(REST_INVALID_ROUTE_PARAMS);
				}

				const authority = await load_request_authority(policy_deps, route.credential);
				const denied = enforce_capability(
					authority,
					{ kind: 'files.delete', filename },
					SURFACE_FILE_STORE
				);
				if (denied) return denied;

				// Read and soft-delete in one transaction, which the role snapshot
				// reconfirm closes: no cell, or a delete that matches no row (a
				// concurrent delete won), is a miss (module doc §Concurrency). The
				// fact is intentionally left in the store (the forge runs no sweep
				// of unreferenced facts).
				const actor_id = route.auth.actor.id;
				const deleted = await transaction_with_post_commit_rollback(route, async (tx_ctx) => {
					const cell = await query_cell_get_by_path(tx_ctx, file_cell_path(filename));
					return cell !== null && query_cell_delete(tx_ctx, cell.id, { deleted_by: actor_id });
				});
				if (!deleted) return file_not_found();

				return route_ok({ deleted: true, filename });
			}
		})
	];
};

/** What an upload did to its file's cell. */
type UploadStatus = 'created' | 'updated' | 'unchanged';

/**
 * An upload's cell write, in its transaction: read the cell at `cell_path` as
 * it stands there, then answer `unchanged` on the same hash (no write), update
 * it, or create it — a create as well when the update matches no row, a
 * delete having committed since the read. A create that loses the path to a
 * concurrent upload throws the unique violation, for the caller's retry
 * (module doc §Concurrency).
 *
 * @param tx_ctx - the write's transaction
 * @param cell_path - the file's `files/<filename>` cell path
 * @param cell_data - the uploaded file's cell data
 * @param actor_id - the acting admin, stamped on the write
 * @returns what the write did
 * @throws Error the create's unique violation when the path was taken concurrently
 */
const write_file_cell = async (
	tx_ctx: RequestEffectsContext,
	cell_path: string,
	cell_data: FileCellData,
	actor_id: Uuid
): Promise<UploadStatus> => {
	const existing = await query_cell_get_by_path(tx_ctx, cell_path);
	if (existing) {
		// Idempotent: identical bytes → no cell write (the fact deduped).
		if (narrow_file_cell_data(existing.data)?.blake3 === cell_data.blake3) return 'unchanged';
		const updated = await query_cell_update(tx_ctx, existing.id, {
			data: cell_data,
			updated_by: actor_id
		});
		if (updated) return 'updated';
	}
	await query_cell_create(tx_ctx, {
		path: cell_path,
		data: cell_data,
		// `kind` is the write-once top-level `cell.kind` column — not a `data`
		// field (a `kind` inside `data` is rejected upstream).
		kind: 'file',
		created_by: actor_id
	});
	return 'created';
};

/**
 * The shared file-metadata projection — served by the `?meta` branch and each
 * list entry, so the shape is single-sourced (no drift between the two). Its
 * type is `FileMetaOutput` (`fuz_forge/file_meta.ts`), which the admin
 * dashboard reads back. The Rust twin hand-writes the same shape once, as
 * `FileMetaOutput` in the `fuz_forge_wire` crate, which its server constructs
 * (`FileCellData::to_meta_output`) and its `fuzf` client deserializes; the
 * cross-backend file suite holds this literal and that struct to the same key
 * set. Note the upload response is a *different* shape: it carries `status`
 * and no `uploaded_at`.
 */
const file_meta_view = (
	filename: string,
	file_data: FileCellData,
	uploaded_at: string
): FileMetaOutput => ({
	filename,
	blake3_hash: file_data.blake3.slice(FACT_HASH_PREFIX.length),
	size_bytes: file_data.size,
	content_type: file_data.content_type,
	// Both backends read this column as the canonical second-precision string
	// — the Rust twin through `iso8601_timestamp_column`, the cell layer here.
	uploaded_at
});

/**
 * Narrow a cell's `data` JSON to `FileCellData`. Returns `null`
 * when any required field is missing or the wrong type — read handlers
 * treat that as a file miss (404).
 */
const narrow_file_cell_data = (data: unknown): FileCellData | null => {
	if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
	const d = data as Record<string, unknown>;
	if (typeof d.content_type !== 'string') return null;
	if (typeof d.size !== 'number') return null;
	if (typeof d.blake3 !== 'string' || !is_fact_hash(d.blake3)) return null;
	return d as unknown as FileCellData;
};

/** Infer content type from filename extension. */
const infer_content_type = (filename: string): string => {
	if (filename.endsWith('.tar.xz')) return 'application/x-xz';
	if (filename.endsWith('.tar.gz') || filename.endsWith('.tgz')) return 'application/gzip';
	if (filename.endsWith('.zip')) return 'application/zip';
	if (filename.endsWith('.png')) return 'image/png';
	if (filename.endsWith('.ts')) return 'text/typescript';
	if (filename.endsWith('.json')) return 'application/json';
	return 'application/octet-stream';
};

/**
 * Parse a declared `Content-Length` header to a non-negative integer, or `null`
 * when absent / non-numeric (a chunked upload sends none). `null` skips the
 * cheap over-cap pre-check + the free-space preflight, deferring to the
 * mid-stream byte counter / ENOSPC backstop.
 */
const parse_content_length = (header: string | null): number | null => {
	if (header === null) return null;
	const n = Number(header);
	return Number.isInteger(n) && n >= 0 ? n : null;
};

/**
 * Free-space preflight — `true` to proceed, `false` to reject with `507
 * storage_full`. The TS twin of the Rust `check_disk_budget`.
 *
 * No-op (`true`) without both a `disk_root` *and* a declared `Content-Length` —
 * a chunked upload relies on the mid-stream ENOSPC backstop instead. The probe
 * **fails open**: `free_space_bytes` returns `null` on any probe failure, which
 * is logged and treated as proceed (the backstop still catches a real ENOSPC,
 * and a valid upload isn't rejected because the probe couldn't run). Rejects
 * only when the probe succeeds AND `free < declared + margin`.
 */
const check_disk_budget = async (
	disk_root: string | undefined,
	declared_content_length: number | null,
	margin_bytes: number,
	log: Pick<Logger, 'warn'>
): Promise<boolean> => {
	if (disk_root === undefined || declared_content_length === null) return true;
	const free = await free_space_bytes(disk_root);
	if (free === null) {
		log.warn(
			'files.upload free-space preflight probe failed; proceeding (ENOSPC backstop applies)'
		);
		return true;
	}
	if (has_sufficient_free_space(free, declared_content_length, margin_bytes)) return true;
	log.warn(
		`files.upload rejected: insufficient disk space (free=${free} declared=${declared_content_length} margin=${margin_bytes})`
	);
	return false;
};

/** An already-closed empty byte stream — stand-in for an absent request body. */
const empty_stream = (): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			controller.close();
		}
	});
