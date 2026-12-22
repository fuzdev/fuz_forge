/**
 * REST routes of the file store: upload, download, list, and delete.
 *
 * A file is two records. A `cell` of kind `file` at `files/<filename>` holds its metadata,
 * and a fact holds its bytes, embedded in the database or on disk by size. The cell's
 * `data` names the fact by its BLAKE3 hash. The Rust twin is
 * `crates/fuz_forge_server/src/files/handlers.rs`.
 *
 * ## Concurrency
 *
 * An upload first streams its bytes into the fact store, outside any transaction, so that
 * a slow client holds no connection. The cell is then written in a transaction of its own,
 * which confirms the caller's role grants again just before it commits: a revoke during
 * the stream refuses the write with 403 `role_revoked`. The fact stays in the store, as
 * after any refusal that follows the stream.
 *
 * The cell is read inside that transaction, so an upload creates, updates, or leaves the
 * file by what is there when its write runs. Nothing locks the path between the read and
 * the write:
 *
 * - An update that matches no row, because a delete committed in between, becomes a
 *   create.
 * - A create that loses the path to another upload fails on the unique index, and the
 *   upload tries once more in a new transaction, which sees the winner's file. Losing
 *   again answers 409 `cell_path_taken`.
 * - A delete that loses to another delete answers 404.
 *
 * ## Authority
 *
 * The upload, download and delete check the token's authority through
 * `enforce_capability`. The list leaves out the files a scoped token can't read instead of
 * refusing it, so it calls `enforce_surface` and then `policy_check` for each file.
 * `server/fuz_forge_token_surfaces.ts` has the rule.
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
	 * Holds the file bytes. An upload records the acting admin as the bytes' holder, which
	 * cell ref admission reads.
	 */
	fact_store: HeldFactStore;
	/**
	 * The fact store's disk root, whose free space an upload is checked against. Leaving it
	 * out skips the check, for a store that keeps every fact in the database.
	 */
	disk_root?: string;
	/**
	 * Free bytes to keep beyond a declared upload, which is refused with `507 storage_full`
	 * when `free < declared + margin`. What other uploads have still to write isn't counted,
	 * so concurrent ones can eat into the margin.
	 */
	free_space_margin_bytes: number;
	/** Bounds how many uploads stream at once. An upload past the bound waits for its turn. */
	upload_semaphore: AsyncSemaphore;
	log: Pick<Logger, 'warn' | 'error'>;
}

/**
 * Cell `data` of a file. `blake3` is a `blake3:` fact hash, which the cell layer copies
 * into `cell.refs`, so that a fact's cells can be found from its hash.
 */
interface FileCellData extends JsonObject {
	content_type: string;
	size: number;
	blake3: FactHash;
}

/**
 * The prefix of a file cell's `path`. Paths are unique across every kind of cell, so it
 * keeps files apart from repos.
 */
const FILE_PATH_PREFIX = 'files/';

/** Build the canonical `cell.path` for a file from its filename. */
const file_cell_path = (filename: string): string => `${FILE_PATH_PREFIX}${filename}`;

/** Recover the bare filename from a file cell's prefixed `cell.path`. */
const filename_from_cell_path = (path: string): string =>
	path.startsWith(FILE_PATH_PREFIX) ? path.slice(FILE_PATH_PREFIX.length) : path;

const FILE_KEY_CHARSET = /^[A-Za-z0-9._/-]+$/;

/**
 * Whether a filename is a key the store accepts: at most 512 characters of
 * `[A-Za-z0-9._/-]`, in segments split by `/` that aren't empty and don't start with `.`.
 * Must agree with the Rust `fuz_storage::validate_forge_key`.
 *
 * A key is only ever part of a cell's path. The bytes are stored by hash, so no file on
 * disk is named by one.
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
 * The key's grammar isn't checked here, where a failure would be a 400 ahead of the 401 and
 * the role check. The handler checks it (`is_valid_file_key`). An escape that doesn't decode
 * is still a 400 before auth.
 */
const FileKeyParams = object({ filename: string });

/** Create the route specs of the file store. */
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
		// upload: the param spans `/`, for keys such as `tools/<name>/…`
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
			// the handler opens its own transaction, after the stream (module doc §Concurrency)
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

				// the cheap refusal, before a byte is read: `put_stream` counts too, for a length
				// that is missing or wrong
				const declared_content_length = parse_content_length(
					route.request.headers.get('Content-Length')
				);
				if (declared_content_length !== null && declared_content_length > max_upload_bytes) {
					// The refusals for size and space close the connection. The client may still be
					// sending, and on a kept-alive connection `@hono/node-server` would go on
					// reading a body nobody wants, in the way of the next request.
					route.close_connection();
					return file_too_large(
						`File too large: ${declared_content_length} bytes exceeds ${max_upload_bytes} byte limit`
					);
				}

				const actor_id = route.auth.actor.id;

				// taken after the refusals above, so that those don't wait for a turn
				await upload_semaphore.acquire();
				try {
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
						// the disk filled up during the stream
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

					const write_cell = (tx_ctx: RequestEffectsContext): Promise<UploadStatus> =>
						write_file_cell(tx_ctx, cell_path, cell_data, actor_id);
					let status: UploadStatus;
					try {
						status = await transaction_with_post_commit_rollback(route, write_cell);
					} catch (err) {
						if (!is_pg_unique_violation(err)) throw err;
						// another upload created the file first: once more, in a new transaction that
						// sees it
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
				// Without a policy row there is nothing to filter by, so the token's scope
				// decides, before the listing is read.
				const denied = enforce_surface(authority, SURFACE_FILE_STORE);
				if (denied) return denied;

				// TODO: unbounded, since every file's cell is read into memory and answered at
				// once. A cap would hide files from a client that asked for the list, so bounding
				// it takes a cursor on the wire, on both backends and in `fuzf file list`. Twin
				// TODO: `crates/fuz_forge_server/src/files/handlers.rs`.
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

				// Keys are ASCII, so this is the byte order the Rust twin sorts by.
				// `localeCompare` would differ.
				merged.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));

				// filtered, not refused: a CLI lists the files to find out what it can read
				const { policy } = authority;
				const visible = policy
					? merged.filter((entry) =>
							policy_check(policy, { kind: 'files.read', filename: entry.filename })
						)
					: merged;
				return route_ok({ files: visible });
			}
		}),

		// Download, or the metadata with `?meta`, on one route so that both pass the same
		// checks. It is a query param because the Rust router allows no suffix after its
		// catch-all.
		define_route({
			method: 'GET',
			path: '/:filename{.+}',
			auth: { account: 'required', actor: 'none' },
			description: 'Download a file (or its metadata with ?meta) from the file store',
			input: literal(null),
			params: FileKeyParams,
			// the `?meta` answer: a raw download is not validated against it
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

				// The key selects the metadata whatever its value, and other keys are ignored. A
				// query that doesn't decode is refused only here, after the checks above, as on
				// the Rust twin.
				const meta = first_query_param(route.query_pairs, 'meta');
				if (!meta.ok) return route_fail(REST_INVALID_QUERY_PARAMS);
				if (meta.value !== undefined) {
					return route_ok(file_meta_view(filename, file_data, cell.updated_at ?? cell.created_at));
				}

				const bytes = await fact_store.get(file_data.blake3);
				if (!bytes) {
					return file_not_found();
				}

				// no `Content-Length`, since the runtime sets it from the buffered bytes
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
			// as for the upload, the handler opens its own transaction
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

				// soft-deletes the cell and leaves the fact: nothing here sweeps unreferenced
				// facts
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
 * Write an upload's cell, inside the caller's transaction. An upload of the bytes the file
 * already has is `unchanged` and writes nothing.
 *
 * @throws Error a unique violation when another upload took the path first, for the caller
 *   to retry in a new transaction
 */
const write_file_cell = async (
	tx_ctx: RequestEffectsContext,
	cell_path: string,
	cell_data: FileCellData,
	actor_id: Uuid
): Promise<UploadStatus> => {
	const existing = await query_cell_get_by_path(tx_ctx, cell_path);
	if (existing) {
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
		kind: 'file',
		created_by: actor_id
	});
	return 'created';
};

/**
 * The metadata of a file, as the `?meta` answer and each entry of the list. An upload
 * answers another shape, with a `status` and no `uploaded_at`. The Rust twin is
 * `FileMetaOutput` in `fuz_forge_wire`.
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
	uploaded_at
});

/**
 * Narrow a cell's `data` to `FileCellData`. `null` when a field is missing or malformed,
 * which the routes treat as no file.
 */
const narrow_file_cell_data = (data: unknown): FileCellData | null => {
	if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
	const d = data as Record<string, unknown>;
	if (typeof d.content_type !== 'string') return null;
	if (typeof d.size !== 'number') return null;
	if (typeof d.blake3 !== 'string' || !is_fact_hash(d.blake3)) return null;
	return d as unknown as FileCellData;
};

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
 * Parse a declared `Content-Length`. `null` when it is absent, as for a chunked upload, or
 * not a non-negative integer. An upload without one skips the two early refusals, for size
 * and for space, and is held to the size cap as it streams.
 */
const parse_content_length = (header: string | null): number | null => {
	if (header === null) return null;
	const n = Number(header);
	return Number.isInteger(n) && n >= 0 ? n : null;
};

/**
 * Whether the disk has room for a declared upload and the margin. Also `true` when that
 * can't be told: no `disk_root`, no declared length, or a failed probe, which is logged. A
 * disk that does fill up still fails the write. Twin of the Rust `check_disk_budget`.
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

/** An already-closed stream, in place of an absent request body. */
const empty_stream = (): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			controller.close();
		}
	});
