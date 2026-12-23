/**
 * Parsers for what the read-only git commands print, the checks a client's ref, sha, or
 * path passes before it goes on a git command line, and the classifiers that tell a
 * missing ref or path from a failed read by git's stderr.
 *
 * Twin of `crates/fuz_forge_server/src/forge_git/parse.rs`. A change to a format, a
 * check, or a classifier goes in both, or the two backends answer differently for the
 * same repo.
 *
 * @module
 */

/**
 * The `git log` format that `parse_log_records` reads, in the field order of
 * `LogRecord`. It doesn't end a record: the caller appends `%x1e` to it.
 */
export const LOG_RECORD_FORMAT = '%H%x00%h%x00%s%x00%an%x00%ae%x00%aI%x00%P';

/**
 * The `git show` format that `parse_commit_detail` reads: the fields of
 * `LOG_RECORD_FORMAT` with the committer's three before the parents, then the whole
 * message (`%B`). It takes no `%x1e`, which would end up in `body`.
 */
export const COMMIT_DETAIL_FORMAT =
	'%H%x00%h%x00%s%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%P%x00%B';

const RECORD_SEPARATOR = 0x1e;
const FIELD_SEPARATOR = 0x00;

/**
 * One commit of a `git log`. `FuzForgeRepoCommitSummary` in `action_specs.ts` has the
 * same fields, and the handlers send these records as they are.
 */
export interface LogRecord {
	/** Full 40-char object id. */
	sha: string;
	/** Abbreviated object id, as long as git makes it. */
	short_sha: string;
	subject: string;
	author_name: string;
	author_email: string;
	/** ISO-8601 author date. */
	author_date: string;
	/** Parent SHAs, empty for a root commit. */
	parents: Array<string>;
}

/**
 * Whether a client's ref name may go on a git command line.
 *
 * It takes what `git check-ref-format` takes for a branch, except a name that starts with
 * `-`, which git would read as a flag, and a lone `@` or a name longer than 255, which
 * `refs/heads/` doesn't count toward. The Rust twin has the same rules but counts
 * characters for the length, where this counts UTF-16 units.
 */
export const is_safe_ref_name = (ref: string): boolean => {
	// A sanity cap, since git has none.
	const name = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
	if (ref.length === 0 || name.length > 255) return false;
	// Leading `-` is stricter than git itself — an arg-injection guard so a ref
	// can never be read as a `git` flag.
	if (ref.startsWith('-') || ref.startsWith('.') || ref.startsWith('/')) return false;
	if (ref.endsWith('.') || ref.endsWith('/') || ref.endsWith('.lock')) return false;
	// `..`, `//`, `@{`, and the single `@` are all rejected by check-ref-format.
	if (ref.includes('..') || ref.includes('//') || ref.includes('@{') || ref === '@') return false;
	// Per-component rules: no slash-separated component may begin with `.` or
	// end with `.lock` (the whole-ref checks above only cover the first/last).
	for (const segment of ref.split('/')) {
		if (segment.startsWith('.') || segment.endsWith('.lock')) return false;
	}
	for (const ch of ref) {
		const code = ch.codePointAt(0)!;
		if (code <= 0x20 || code === 0x7f) return false;
		if (
			ch === '~' ||
			ch === '^' ||
			ch === ':' ||
			ch === '?' ||
			ch === '*' ||
			ch === '[' ||
			ch === '\\'
		) {
			return false;
		}
	}
	return true;
};

/**
 * Whether `s` is a full SHA-1 object id, 40 characters of lowercase hex.
 *
 * Uppercase is refused though git resolves it, so that both backends answer a client's
 * sha alike. Twin of `is_full_sha` in `forge_git/parse.rs`.
 */
export const is_full_sha = (s: string): boolean => /^[0-9a-f]{40}$/.test(s);

/** Parses the output of `git log` in `LOG_RECORD_FORMAT`, with a `%x1e` after each record. */
export const parse_log_records = (output: Uint8Array): Array<LogRecord> => {
	if (output.length === 0) return [];
	const records: Array<LogRecord> = [];
	const decoder = new TextDecoder('utf-8');

	// Trim a trailing record separator so the final split doesn't yield
	// a blank record. `git log` appends `%x1e` after the last record
	// with the format strings fuz_forge uses; the leading-trim path catches
	// the (less common) case where the output starts with one too.
	let start = 0;
	let end = output.length;
	while (start < end && output[start] === RECORD_SEPARATOR) start++;
	while (end > start && output[end - 1] === RECORD_SEPARATOR) end--;
	// `--format=` is a tformat, so git writes `<record> RS LF` for EVERY
	// record including the last — the per-record leading-LF trim in
	// `parse_record` is what makes records 2..n parse; this strips the
	// stream's own final LF so the last split doesn't yield a blank record.
	if (end > start && output[end - 1] === 0x0a) end--;

	let cursor = start;
	while (cursor < end) {
		const record_end_idx = index_of_byte(output, RECORD_SEPARATOR, cursor, end);
		const record_end = record_end_idx === -1 ? end : record_end_idx;
		// Skip empty records (consecutive separators).
		if (record_end > cursor) {
			const record = output.subarray(cursor, record_end);
			const parsed = parse_record(record, decoder);
			if (parsed) records.push(parsed);
		}
		cursor = record_end + 1;
	}

	return records;
};

const index_of_byte = (buf: Uint8Array, byte: number, from: number, to: number): number => {
	for (let i = from; i < to; i++) {
		if (buf[i] === byte) return i;
	}
	return -1;
};

/** One commit's full metadata. */
export interface CommitDetailRecord extends LogRecord {
	committer_name: string;
	committer_email: string;
	/** ISO-8601 committer date. */
	committer_date: string;
	/** The whole commit message, its subject line and trailing newline included. */
	body: string;
}

/** Splits `%P`, git's space-separated parent SHAs. A root commit's is empty. */
const parse_parents = (raw: string): Array<string> => {
	const trimmed = raw.trim();
	return trimmed.length === 0 ? [] : trimmed.split(/\s+/);
};

/**
 * Parses the output of `git show --no-patch` in `COMMIT_DETAIL_FORMAT`, or returns
 * `null` when it has fewer than 11 fields.
 *
 * `git show` also succeeds on a tag, a tree, or a blob, and what it prints can still
 * parse. Compare `sha` with the one asked for.
 */
export const parse_commit_detail = (output: Uint8Array): CommitDetailRecord | null => {
	if (output.length === 0) return null;
	const decoder = new TextDecoder('utf-8');
	// Strip a single trailing newline if git appended one.
	let end = output.length;
	if (end > 0 && output[end - 1] === 0x0a) end--;
	const trimmed = output.subarray(0, end);
	const fields: Array<Uint8Array> = [];
	let cursor = 0;
	// Everything past the tenth separator is the body.
	while (fields.length < 10) {
		const sep = index_of_byte(trimmed, FIELD_SEPARATOR, cursor, trimmed.length);
		if (sep === -1) return null;
		fields.push(trimmed.subarray(cursor, sep));
		cursor = sep + 1;
	}
	// Remainder is the body field — NULs inside it are preserved.
	fields.push(trimmed.subarray(cursor));
	const sha = decoder.decode(fields[0]);
	const short_sha = decoder.decode(fields[1]);
	const subject = decoder.decode(fields[2]);
	const author_name = decoder.decode(fields[3]);
	const author_email = decoder.decode(fields[4]);
	const author_date = decoder.decode(fields[5]);
	const committer_name = decoder.decode(fields[6]);
	const committer_email = decoder.decode(fields[7]);
	const committer_date = decoder.decode(fields[8]);
	const parents = parse_parents(decoder.decode(fields[9]));
	const body = decoder.decode(fields[10]);
	return {
		sha,
		short_sha,
		subject,
		author_name,
		author_email,
		author_date,
		committer_name,
		committer_email,
		committer_date,
		parents,
		body
	};
};

/**
 * The `git for-each-ref` format that `parse_ref_records` reads, one ref to a line, in
 * the field order of `RefRecord`.
 */
export const REF_RECORD_FORMAT =
	'%(refname)%00%(objecttype)%00%(objectname)%00%(*objectname)%00%(committerdate:iso-strict)';

/** One branch or tag. */
export interface RefRecord {
	/** The full ref path, such as `refs/heads/main` or `refs/tags/v1.0`. */
	name: string;
	/**
	 * The type of the object at `sha`: `commit` for a branch or a lightweight tag on a
	 * commit, `tag` for an annotated tag. A lightweight tag can also name a `tree` or a
	 * `blob`.
	 */
	object_type: string;
	/** What the ref points at. For an annotated tag that is the tag object, not its commit. */
	sha: string;
	/**
	 * The SHA an annotated tag leads to, through any nested tags. Empty for any other ref.
	 */
	target_sha: string;
	/**
	 * ISO-8601 committer date. Empty unless the ref points straight at a commit, as an
	 * annotated tag doesn't.
	 */
	committer_date: string;
}

export const parse_ref_records = (output: Uint8Array): Array<RefRecord> => {
	if (output.length === 0) return [];
	const records: Array<RefRecord> = [];
	const decoder = new TextDecoder('utf-8');
	let end = output.length;
	if (end > 0 && output[end - 1] === 0x0a) end--;
	// `for-each-ref` defaults to LF between records, not RS. Split on LF.
	let cursor = 0;
	while (cursor < end) {
		const line_end_idx = index_of_byte(output, 0x0a, cursor, end);
		const line_end = line_end_idx === -1 ? end : line_end_idx;
		if (line_end > cursor) {
			const parsed = parse_ref_record(output.subarray(cursor, line_end), decoder);
			if (parsed) records.push(parsed);
		}
		cursor = line_end + 1;
	}
	return records;
};

const parse_ref_record = (record: Uint8Array, decoder: TextDecoder): RefRecord | null => {
	const fields: Array<Uint8Array> = [];
	let cursor = 0;
	while (cursor <= record.length) {
		const sep = index_of_byte(record, FIELD_SEPARATOR, cursor, record.length);
		const end = sep === -1 ? record.length : sep;
		fields.push(record.subarray(cursor, end));
		if (sep === -1) break;
		cursor = sep + 1;
	}
	if (fields.length !== 5) return null;
	return {
		name: decoder.decode(fields[0]),
		object_type: decoder.decode(fields[1]),
		sha: decoder.decode(fields[2]),
		target_sha: decoder.decode(fields[3]),
		committer_date: decoder.decode(fields[4])
	};
};

/** One entry of a `git ls-tree -l` listing. */
export interface TreeEntry {
	/** Git mode string, e.g. `'100644'`, `'100755'`, `'040000'`, `'120000'`, `'160000'`. */
	mode: string;
	/** `'blob' | 'tree' | 'commit'` (commit = submodule). */
	type: string;
	sha: string;
	/** Decimal byte count for blobs; `'-'` for trees / submodules. */
	size: string;
	/**
	 * Entry name, a single path segment.
	 *
	 * One that holds a quote, a backslash, a control character, or anything outside
	 * ASCII comes as git quotes it, in double quotes with C escapes: `é.txt` is
	 * `"\303\251.txt"`. That form isn't a path `read_blob` or `read_tree` finds.
	 */
	name: string;
}

/**
 * Parses the output of `git ls-tree -l`, skipping any line off the format
 * `<mode> <type> <sha> <size><tab><name>`.
 */
export const parse_tree_records = (output: Uint8Array): Array<TreeEntry> => {
	if (output.length === 0) return [];
	const decoder = new TextDecoder('utf-8');
	const text = decoder.decode(output);
	const entries: Array<TreeEntry> = [];
	for (const raw_line of text.split('\n')) {
		if (raw_line.length === 0) continue;
		const tab = raw_line.indexOf('\t');
		if (tab === -1) continue;
		const header = raw_line.slice(0, tab);
		const name = raw_line.slice(tab + 1);
		// `<mode> SP <type> SP <sha> SP* <size>` — collapse runs of
		// spaces, then split into exactly 4 fields.
		const parts = header.split(/\s+/).filter((p) => p.length > 0);
		if (parts.length !== 4) continue;
		entries.push({
			mode: parts[0]!,
			type: parts[1]!,
			sha: parts[2]!,
			size: parts[3]!,
			name
		});
	}
	return entries;
};

/**
 * Whether a client's path may go in the `<rev>:<path>` of a git command. The empty
 * string passes and means the root tree.
 *
 * Refuses an absolute path, a leading `-`, an empty, `.`, or `..` segment, a control
 * character other than tab, and a path longer than 4096.
 */
export const is_safe_path = (path: string): boolean => {
	if (path.length === 0) return true;
	if (path.length > 4096) return false;
	if (path.startsWith('-') || path.startsWith('/')) return false;
	if (path.endsWith('/')) return false;
	for (const ch of path) {
		const code = ch.codePointAt(0)!;
		if (code === 0 || code === 0x7f) return false;
		if (code < 0x20 && ch !== '\t') return false;
	}
	for (const seg of path.split('/')) {
		if (seg.length === 0) return false; // empty segment / "//"
		if (seg === '..' || seg === '.') return false;
	}
	return true;
};

/**
 * Whether git's stderr says that a rev doesn't exist. A miss this doesn't recognize is
 * answered as a 503.
 *
 * Git words the same miss by the shape of the command, so each shape has its branch
 * (wordings from git 2.47):
 *
 * - `git log <rev> --`: `bad revision '<rev>'`. For an absent full sha, it and
 *   `git show <sha> --` print `bad object`, which only `read_commit` checks for.
 * - `git rev-parse <ref>` (`read_tree`):
 *   `ambiguous argument '<ref>': unknown revision or path not in the working tree.`
 * - `git rev-parse --verify refs/heads/<branch>` (`read_default_branch_tip`):
 *   `Needed a single revision`, whether the repo is empty or only lacks the branch.
 * - `git log` with no rev, which nothing here runs: `does not have any commits yet`.
 *
 * `git rev-parse --verify <ref>:<path>` prints `Needed a single revision` for a missing
 * path too, so `read_blob` goes by the exit code instead. Twin of
 * `is_no_such_ref_stderr` in `forge_git/parse.rs`.
 */
export const is_no_such_ref_stderr = (stderr: string): boolean =>
	stderr.includes('unknown revision') ||
	stderr.includes('ambiguous argument') ||
	stderr.includes('bad revision') ||
	stderr.includes('Needed a single revision') ||
	stderr.includes('does not have any commits yet');

/**
 * Whether git's stderr says that a path isn't in a tree. A miss this doesn't recognize
 * is answered as a 503.
 *
 * - `Not a valid object name <rev>:<path>`: what `git ls-tree` prints for a missing
 *   path. It prints the same for a missing rev, so resolve the rev first.
 *   `read_tree` does, but `git rev-parse` passes an absent full sha through.
 * - `not a tree object`: from `git ls-tree` when the path names a file, or a submodule
 *   whose commit isn't in this repo. A tree object that is missing or corrupt reads the
 *   same, and so is answered as a missing path.
 * - `path '<path>' does not exist in '<rev>'`, and
 *   `path '<path>' exists on disk, but not in '<rev>'`: from `git show` and
 *   `git cat-file`, which nothing here runs on a `<rev>:<path>`. A bare repo gives the
 *   second for a name such as `config`, which its own directory holds.
 *
 * Twin of `is_no_such_path_stderr` in `forge_git/parse.rs`.
 */
export const is_no_such_path_stderr = (stderr: string): boolean =>
	(stderr.includes("path '") && stderr.includes('does not exist')) ||
	stderr.includes('Not a valid object name') ||
	// TODO: disambiguate a missing or corrupt tree with a `cat-file -t <sha>:<path>`
	// probe, if operators ever need it to surface as a 503.
	stderr.includes('not a tree object') ||
	stderr.includes('exists on disk, but not in');

/**
 * How git's error starts when it can't compile an `--author` pattern. The pattern
 * follows it. Twin of `FATAL_HEADER_PREFIX` in `forge_git/parse.rs`.
 */
const FATAL_HEADER_PREFIX = "fatal: header, '";

/**
 * Whether git's stderr says that an `--author` pattern isn't a valid regex, such as
 * `[`.
 *
 * Check this before `is_no_such_ref_stderr`. Git echoes the client's pattern into the
 * message, so `--author='bad revision ['` also matches that one. This one looks
 * only at how a line starts, which the echoed pattern doesn't reach. It looks at every line because
 * git can print a `warning:` first.
 *
 * Git's reason, after the pattern, comes from the platform's regex library, so don't
 * match on it. Twin of `is_invalid_pattern_stderr` in `forge_git/parse.rs`.
 */
export const is_invalid_pattern_stderr = (stderr: string): boolean =>
	stderr.split('\n').some((line) => line.startsWith(FATAL_HEADER_PREFIX));

/**
 * Parse one RS-delimited `git log` record (NUL-separated fields). Twin of
 * `parse_log_record` in `forge_git/parse.rs`, including the leading-LF trim:
 * `git log --format=<fmt>%x1e` is a tformat, so git writes `<record> RS LF`
 * and every record after the first arrives with the previous record's LF
 * still attached (which would otherwise land inside `sha`).
 */
const parse_record = (record: Uint8Array, decoder: TextDecoder): LogRecord | null => {
	let record_start = 0;
	while (
		record_start < record.length &&
		(record[record_start] === 0x0a || record[record_start] === 0x0d)
	) {
		record_start++;
	}
	const fields: Array<Uint8Array> = [];
	let cursor = record_start;
	while (cursor <= record.length) {
		const sep = index_of_byte(record, FIELD_SEPARATOR, cursor, record.length);
		const end = sep === -1 ? record.length : sep;
		fields.push(record.subarray(cursor, end));
		if (sep === -1) break;
		cursor = sep + 1;
	}
	// Need exactly 7 fields (H h s an ae aI P). Fewer means we got a
	// malformed record — defensively skip rather than blow up the whole
	// parse.
	if (fields.length !== 7) return null;
	const sha = decoder.decode(fields[0]);
	const short_sha = decoder.decode(fields[1]);
	const subject = decoder.decode(fields[2]);
	const author_name = decoder.decode(fields[3]);
	const author_email = decoder.decode(fields[4]);
	const author_date = decoder.decode(fields[5]);
	const parents = parse_parents(decoder.decode(fields[6]));
	return { sha, short_sha, subject, author_name, author_email, author_date, parents };
};
