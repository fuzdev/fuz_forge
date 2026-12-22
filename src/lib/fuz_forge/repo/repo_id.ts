/**
 * The two names of a forge repo: `RepoId`, the UUID of its cell, and `RepoSlug`, its
 * human `org/repo`.
 *
 * The id never changes and has no slash, so it is what the browse URLs, the repo RPCs,
 * and the bare repo's directory on disk (`<id>.git`) use. The slug is the clone URL's
 * path.
 *
 * @module
 */

import {
	check,
	max_length,
	message,
	min_length,
	pipe,
	regex,
	string,
	to_lower_case,
	uuid,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

/** Min length for one segment of a `RepoSlug`. */
export const REPO_SEGMENT_LENGTH_MIN = 1;

/** Max length for one segment of a `RepoSlug`. */
export const REPO_SEGMENT_LENGTH_MAX = 64;

/**
 * One segment of a `RepoSlug`: letters and digits, with single `-` or `_` between them.
 * Unanchored, so the regex it goes in adds `^` and `$`.
 */
const REPO_SEGMENT_PATTERN = '[a-zA-Z0-9](?:[a-zA-Z0-9]|[_-][a-zA-Z0-9])*';

/**
 * A forge repo's id: the UUID of its cell.
 *
 * Takes either case and outputs lowercase, the form Postgres renders. So a parsed id
 * equals the same id read back from the database, which ids kept as strings rely on,
 * such as the `repo_ids` of a token template. It is unbranded, since route params and the
 * RPC client carry it as a plain string.
 *
 * It is narrower than a Postgres `uuid` cast: only the hyphenated form, with an RFC
 * 9562 version and variant, or the nil or max UUID. The Rust twin is `is_valid_repo_id`
 * in the `fuz_forge_wire` crate, and the two refuse the same strings.
 */
export const RepoId = pipe(string, uuid, to_lower_case);
export type RepoId = Infer<typeof RepoId>;

/**
 * A forge repo's `org/repo` name, such as `fuzdev/fuz_app`. Takes either case and
 * outputs lowercase.
 *
 * The clone URL ends in `<slug>.git`. The repo's `cell.path` is `repos/<slug>`, whose
 * unique index keeps slugs unique across the forge. The Rust twin is
 * `validate_repo_slug` in the `fuz_forge_wire` crate.
 */
export const RepoSlug = pipe(
	pipe(
		string,
		min_length(REPO_SEGMENT_LENGTH_MIN * 2 + 1),
		max_length(REPO_SEGMENT_LENGTH_MAX * 2 + 1),
		message(
			regex(new RegExp(`^${REPO_SEGMENT_PATTERN}/${REPO_SEGMENT_PATTERN}$`)),
			'RepoSlug must be <segment>/<segment> with exactly one `/`; each segment is [a-zA-Z0-9] with optional single `-`/`_` between alphanumerics'
		)
	),
	// The whole-slug `max_length` above admits one oversized segment paired with a
	// short one (e.g. a 100-char half + a 1-char half is under 129); cap each
	// segment to match the canonical Rust `fuz_forge_wire` rule.
	message(
		check((s: string) =>
			s.split('/').every((segment) => segment.length <= REPO_SEGMENT_LENGTH_MAX)
		),
		`RepoSlug segment exceeds ${REPO_SEGMENT_LENGTH_MAX} chars`
	),
	to_lower_case
);
export type RepoSlug = Infer<typeof RepoSlug>;

/**
 * The repo segment of a slug: `fuzdev/fuz_app` → `fuz_app`. A string with no `/`, which
 * no parsed `RepoSlug` is, comes back whole.
 */
export const repo_name_from_slug = (slug: string): string => slug.slice(slug.indexOf('/') + 1);
