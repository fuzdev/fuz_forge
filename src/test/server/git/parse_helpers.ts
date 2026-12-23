/**
 * Shared record framers for the `server/git/parse` suites.
 *
 * `git log -z` with our format ends every field with a NUL, the last one of a record
 * included. The framer below builds that shape by hand, so a parser change that moves
 * the framing fails against bytes the tests own rather than against a captured stream.
 *
 * @module
 */

/** What ends each field of a `git log -z` record, and separates those of the others. */
export const FS = '\x00';

/** UTF-8 bytes of a hand-built stream, the shape every parser takes. */
export const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Build one record the way real `git log -z` writes it. */
export const make_record = (
	sha: string,
	short: string,
	subject: string,
	author_name: string,
	email: string,
	date: string,
	parents: string
): string => [sha, short, subject, author_name, email, date, parents].join(FS) + FS;
