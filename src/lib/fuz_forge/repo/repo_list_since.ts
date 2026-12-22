/**
 * The grammar of the `since` that `fuz_forge_repo_list` takes: a UTC ISO 8601 datetime,
 * `YYYY-MM-DDTHH:MM[:SS[.sss]]Z`, with no offset, local, or date-only form.
 *
 * Each backend reads the value with its own parser, `Date.parse` here and a
 * `timestamptz` cast on the Rust twin, and the two disagree. Postgres takes words such
 * as `yesterday` and `infinity`, which `Date.parse` reads as `NaN`, so the same request
 * would filter on one backend and list every repo on the other. The grammar admits only
 * what both can parse. The datetime regex alone is still wider than Postgres, so
 * `MIN_ISO8601_YEAR` and `SINCE_MAX_LENGTH` bound it.
 *
 * The `since` of `fuz_forge_repo_log` has no grammar here: it goes to
 * `git log --since=` as given.
 *
 * Twin of `crates/fuz_forge_server/src/handlers/repo_list_since.rs`, which has the same
 * two bounds.
 *
 * @module
 */

import {
	check,
	max_length,
	message,
	pipe,
	regex,
	string,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

/**
 * The message of a `since` issue. The two backends agree on the `-32602` code and not
 * on the text: here the dispatcher answers a plain `invalid params`, and this shows
 * only in the issues it adds in development.
 */
export const SINCE_DATETIME_MESSAGE =
	'since must be a UTC ISO 8601 datetime (YYYY-MM-DDTHH:MM[:SS[.sss]]Z)';

/**
 * Lowest year `since` admits. Postgres has no year zero, and `0000` is the only
 * four-digit year its `timestamptz` parser refuses.
 */
export const MIN_ISO8601_YEAR = 1;

/**
 * Cap on the whole `since` value, which leaves room for 43 fractional digits. Postgres
 * refuses a fraction with 129 of them.
 */
export const SINCE_MAX_LENGTH = 64;

/** A `YYYY-MM-DD` that exists in the calendar, leap years included. */
const DATE_SOURCE =
	'(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))';
/**
 * The seconds are optional, and the fraction has no limit of its own:
 * `SINCE_MAX_LENGTH` caps it.
 */
const SINCE_REGEX = new RegExp(
	`^${DATE_SOURCE}T(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d+)?)?Z$`
);

/**
 * The `since` of `fuz_forge_repo_list`: a UTC ISO 8601 datetime that both backends can
 * parse. This server drops what is finer than a millisecond, and the Rust one keeps
 * microseconds.
 */
export const RepoListSince = pipe(
	string,
	max_length(SINCE_MAX_LENGTH),
	message(regex(SINCE_REGEX), SINCE_DATETIME_MESSAGE),
	message(
		check((value: string) => Number(value.slice(0, 4)) >= MIN_ISO8601_YEAR),
		SINCE_DATETIME_MESSAGE
	)
);
export type RepoListSince = Infer<typeof RepoListSince>;
