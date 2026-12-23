/**
 * The cell a forge repo lives in: its `data` shape, and the `cell.path` it sits at.
 *
 * A repo is one cell with `kind = 'repo'`. The cell's `id` names the bare repo's
 * directory on disk, and is the id the browse URLs and the repo RPCs take. Its `path`
 * is `repos/<slug>`, whose unique index keeps slugs unique and serves the lookup by
 * slug.
 *
 * @module
 */

import type { JsonObject } from '@fuzdev/fuz_util/json.ts';
import { ISO8601_SECONDS } from '@fuzdev/fuz_app/timestamp.ts';

/**
 * The `data` of a forge repo's cell. The forge sets `slug` and `name` at create and never
 * changes them. The Rust twin is `RepoCellData` in `handlers/repo_cell.rs`.
 */
export interface RepoCellData extends JsonObject {
	/** Canonical `org/repo` clone handle; mirrored into `cell.path`. */
	slug: string;
	/** Repo-name segment of the slug (`fuzdev/fuz_app` → `fuz_app`). */
	name: string;
	default_branch: string;
	/**
	 * The canonical URL the repo was cloned from at create, or `null`. Nothing fetches
	 * it again.
	 */
	seed_from: string | null;
	/** When the seeded create ran, stamped before its clone, or `null` for an unseeded repo. */
	seed_completed_at: string | null;
	/**
	 * BLAKE3 digest (bare lowercase hex) of the per-repo hook secret. The
	 * plaintext lives only in the hook scripts on disk; see `hash_hook_secret`
	 * in `server/routes/fuz_forge_repo_cell.ts`.
	 */
	hook_secret_hash: string;
	/**
	 * The default branch's tip as the server last recorded it, `null` when there was
	 * none. `fuz_forge_repo_resync` reads it again from the repo.
	 */
	head_sha: string | null;
	/** When the last push landed, whichever refs it touched. UTC ISO 8601 with second precision. */
	last_pushed_at: string | null;
	/** Account id (uuid) backing the API token used for the most recent push. */
	last_pushed_by: string | null;
	/**
	 * The username of the account in `last_pushed_by` at push time. The HTTP Basic
	 * username isn't checked or kept.
	 */
	last_push_username: string | null;
}

/**
 * The prefix of a repo's `cell.path`, which keeps slugs apart from the paths of other
 * kinds, such as `files/<filename>`.
 */
export const REPO_PATH_PREFIX = 'repos/';

/** The `cell.path` of a repo. `slug` is the output of `RepoSlug`: nothing here lowercases it. */
export const repo_cell_path = (slug: string): string => `${REPO_PATH_PREFIX}${slug}`;

/**
 * Whether an optional string field is usable: absent, `null`, or a string. Another type
 * fails the narrow instead of reading as `null`, as serde does for the `Option<String>`
 * fields of the Rust twin.
 */
const is_optional_str = (v: unknown): v is string | null | undefined =>
	v === undefined || v === null || typeof v === 'string';

/**
 * Whether an optional timestamp is usable: absent, `null`, or shaped like the wire form
 * (`ISO8601_SECONDS`). Only the shape is checked, so an impossible date passes.
 *
 * An admin's `cell_update` can write any string here. The browser checks the repo list
 * against its schema, so one bad stamp sent to it would fail the whole list. Twin of
 * `deserialize_optional_stamp` in `handlers/repo_cell.rs`.
 */
const is_optional_stamp = (v: unknown): v is string | null | undefined =>
	v === undefined || v === null || (typeof v === 'string' && ISO8601_SECONDS.test(v));

/**
 * Reads a cell's `data` as `RepoCellData`. Returns `null` when `slug`, `name`,
 * `default_branch`, or `hook_secret_hash` is missing, when a field has the wrong type, or
 * when a timestamp isn't in the `ISO8601_SECONDS` form. Any other field reads as `null`
 * when absent. Callers treat a `null` result as a missing cell, so one corrupt cell doesn't
 * fail a listing. `cell.kind` is the caller's to check.
 *
 * Keys the shape doesn't name are left out of the result. An update spreads over the
 * cell's raw `data`, not over this, or it loses them.
 */
export const narrow_repo_cell_data = (data: unknown): RepoCellData | null => {
	if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
	const d = data as Record<string, unknown>;
	if (typeof d.slug !== 'string') return null;
	if (typeof d.name !== 'string') return null;
	if (typeof d.default_branch !== 'string') return null;
	if (typeof d.hook_secret_hash !== 'string') return null;
	if (!is_optional_str(d.seed_from)) return null;
	if (!is_optional_stamp(d.seed_completed_at)) return null;
	if (!is_optional_str(d.head_sha)) return null;
	if (!is_optional_stamp(d.last_pushed_at)) return null;
	if (!is_optional_str(d.last_pushed_by)) return null;
	if (!is_optional_str(d.last_push_username)) return null;
	return {
		slug: d.slug,
		name: d.name,
		default_branch: d.default_branch,
		seed_from: d.seed_from ?? null,
		seed_completed_at: d.seed_completed_at ?? null,
		hook_secret_hash: d.hook_secret_hash,
		head_sha: d.head_sha ?? null,
		last_pushed_at: d.last_pushed_at ?? null,
		last_pushed_by: d.last_pushed_by ?? null,
		last_push_username: d.last_push_username ?? null
	};
};
