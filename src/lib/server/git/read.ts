/**
 * The read-only git commands behind the browse RPCs, each run against one bare repo and
 * mapped to a result that tells a missing ref or path from a failed read.
 *
 * A client chooses the refs, paths, shas, and filters here, so every command runs under
 * the same limits:
 *
 * - `git_env` is its whole environment.
 * - A ref, sha, or path is checked first (`is_safe_ref_name`, `is_full_sha`,
 *   `is_safe_path`), or goes after `--` or an `--option=`, so none can be read as a
 *   flag.
 * - Its output is capped, and so is its time (`GIT_READ_TIMEOUT_MS`). Past either it is
 *   killed.
 *
 * Twin of `crates/fuz_forge_server/src/forge_git/read.rs`.
 *
 * @module
 */

import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import type { EnvDeps } from '@fuzdev/fuz_app/runtime/deps.ts';

import {
	type SpawnCollect,
	type SpawnCollectResult,
	is_output_too_large,
	is_spawn_timeout,
	spawn_collect_within
} from '../subprocess.ts';
import {
	BARE_LOG_RECORD_FORMAT,
	LOG_RECORD_FORMAT,
	COMMIT_DETAIL_FORMAT,
	REF_RECORD_FORMAT,
	type LogRecord,
	type CommitDetailRecord,
	type RefRecord,
	type TreeEntry,
	is_safe_ref_name,
	parse_log_cursor,
	is_safe_path,
	is_full_sha,
	is_no_such_ref_stderr,
	is_no_such_path_stderr,
	is_invalid_pattern_stderr,
	parse_log_records,
	parse_commit_detail,
	parse_ref_records,
	parse_tree_records
} from './parse.ts';

/**
 * Shared UTF-8 decoder. `decode()` is stateless for one-shot (non-streaming)
 * use, so a single module-level instance is safe to reuse everywhere stdout or
 * stderr bytes are turned into a string. `ignoreBOM` keeps a leading byte-order mark,
 * which is part of a file.
 */
const text_decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const decode = (bytes: Uint8Array): string => text_decoder.decode(bytes);

/**
 * Wall-clock limit on one git read. A request runs a few in a row at most, so
 * the whole of it answers inside nginx's default 60 s. Twin of
 * `GIT_READ_TIMEOUT` in `forge_git/read.rs`.
 */
export const GIT_READ_TIMEOUT_MS = 10_000;

/**
 * Max bytes captured from `git log` stdout before the subprocess is killed. `read_log` cuts a
 * page that is over it to the commits that fit.
 */
export const MAX_LOG_BYTES = 1_000_000;

/** Page size of `fuz_forge_repo_log`, and of `read_log`, when no `limit` is given. */
export const DEFAULT_LOG_LIMIT = 50;

/** Largest page `fuz_forge_repo_log` serves. The handler enforces it, not `read_log`. */
export const MAX_LOG_LIMIT = 200;

/**
 * Max bytes captured of a commit's metadata, its whole message included. Past it
 * `read_commit` fails.
 */
export const MAX_COMMIT_META_BYTES = 1_000_000;

/**
 * Max bytes captured of a commit's diff. Past it `read_commit` answers the commit with
 * an empty diff marked `truncated`.
 */
export const MAX_DIFF_BYTES = 5_000_000;

/**
 * Outcome of `read_log`. A branch, tag, or cursor the repo doesn't have is an empty page, with
 * `ok: true`. An absent sha as the `ref` is `subprocess_failed`. `no_such_ref` is only for a
 * `ref` or a `cursor` refused before git ran, as malformed.
 */
export type GitLogResult =
	| {
			ok: true;
			commits: Array<LogRecord>;
			/** The `cursor` of the next page, `null` on the last. */
			next_cursor: string | null;
	  }
	| {
			ok: false;
			reason: 'no_such_ref' | 'invalid_pattern' | 'subprocess_failed' | 'output_too_large';
			detail: string;
	  };

/**
 * The message for an `author` pattern that doesn't compile. It is fixed, since git's
 * own echoes the pattern and varies by platform. Twin of
 * `INVALID_AUTHOR_PATTERN_MESSAGE` in `forge_git/read.rs`.
 */
export const INVALID_AUTHOR_PATTERN_MESSAGE = 'invalid author pattern';

export interface GitReadDeps {
	spawn_collect: SpawnCollect;
	runtime: Pick<EnvDeps, 'env_get'>;
}

/** The filters and paging of `read_log`. */
export interface ReadLogOptions {
	repo_path: string;
	ref: string;
	/**
	 * The most commits in a page, `DEFAULT_LOG_LIMIT` when omitted. It isn't capped here. A
	 * page over `MAX_LOG_BYTES` has fewer, with a cursor to the rest. A commit over it alone is
	 * a page of its own, with only its shas and its date (`BARE_LOG_RECORD_FORMAT`).
	 */
	limit?: number;
	/**
	 * The `next_cursor` of the previous page, which was read with the same filters.
	 *
	 * It holds the commit that the first page was read from, so a push between two pages
	 * changes neither. After a force push the old history goes on paging until git collects
	 * it, and then the page is empty.
	 *
	 * Git walks to the page from that commit each time, so a later page costs more.
	 */
	cursor?: string;
	/** A basic regex for `--author`, matched against the author's `Name <email>`. */
	author?: string;
	/** `--since=<approxidate>` (e.g. "2 weeks ago", ISO date). */
	since?: string;
	/**
	 * A git pathspec, not a plain path: glob characters such as `*`, and a leading `:`,
	 * are special. One git refuses, such as `../x`, comes back as `subprocess_failed`.
	 */
	path?: string;
}

/**
 * The `PATH` git runs with when the server has none. Twin of `DEFAULT_GIT_PATH` in
 * `forge_git/read.rs`.
 */
export const DEFAULT_GIT_PATH = '/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin';

/**
 * The whole environment of every `git` the forge runs, apart from `git http-backend`,
 * which `server/routes/git_cgi.ts` builds one for.
 *
 * It keeps the host's git config out: `GIT_CONFIG_NOSYSTEM` skips `/etc/gitconfig`, and
 * a `HOME` of `/dev/null` can hold no `~/.gitconfig`. A `url.<base>.insteadOf` in either
 * would send a seed clone somewhere other than the URL that was checked, and a
 * `credential.helper` would hand it credentials. Leaving `HOME` unset isn't enough: git's
 * HTTP client then takes the home of the server's user from its passwd entry, and gives
 * the seed host a login from the `~/.netrc` there. `GIT_TERMINAL_PROMPT=0` makes git fail
 * where it would wait for a password.
 *
 * `GIT_NO_REPLACE_OBJECTS` makes a sha name the commit that was pushed: without it, a
 * `refs/replace/<sha>` in the repo stands in for that commit.
 *
 * Twin of `git_env` in `forge_git/read.rs`.
 */
export const git_env = (deps: Pick<EnvDeps, 'env_get'>): Record<string, string> => ({
	PATH: deps.env_get('PATH') ?? DEFAULT_GIT_PATH,
	// UTF-8, so a `.` in an `--author` pattern matches a whole character, and English,
	// which the stderr classifiers match on.
	LC_ALL: 'C.UTF-8',
	HOME: '/dev/null',
	GIT_TERMINAL_PROMPT: '0',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_NO_REPLACE_OBJECTS: '1'
});

/**
 * Runs `git -C <repo_path>` under `git_env`, with an output cap and
 * `GIT_READ_TIMEOUT_MS`. It rejects as a `SpawnCollect` does. Twin of `git_collect` in
 * `forge_git/read.rs`.
 */
const git_collect = (
	deps: GitReadDeps,
	repo_path: string,
	sub_args: Array<string>,
	cap: number
): Promise<SpawnCollectResult> =>
	deps.spawn_collect('git', ['-C', repo_path, ...sub_args], {
		env: git_env(deps.runtime),
		max_output_bytes: cap,
		timeout_ms: GIT_READ_TIMEOUT_MS
	});

/**
 * Outcome of `run_git`. `thrown` is a spawn that failed, `nonzero` an exit code,
 * with git's stderr, and `too_large` has the stdout up to the cap. Twin of `GitFail`
 * in `forge_git/read.rs`.
 */
type GitRun =
	| { ok: true; stdout: Uint8Array }
	| { ok: false; kind: 'thrown'; detail: string }
	| { ok: false; kind: 'too_large'; detail: string; stdout: Uint8Array }
	| { ok: false; kind: 'timed_out'; detail: string }
	| { ok: false; kind: 'nonzero'; stderr: string; code: number };

/**
 * Runs `git_collect` and sorts every way it can fail into a `GitRun`, so it never
 * rejects. Twin of `git_run` in `forge_git/read.rs`.
 */
const run_git = async (
	deps: GitReadDeps,
	repo_path: string,
	sub_args: Array<string>,
	cap: number
): Promise<GitRun> => {
	let result;
	try {
		result = await git_collect(deps, repo_path, sub_args, cap);
	} catch (err) {
		const detail = to_error_message(err);
		if (is_output_too_large(err)) {
			return { ok: false, kind: 'too_large', detail, stdout: err.stdout };
		}
		if (is_spawn_timeout(err)) return { ok: false, kind: 'timed_out', detail };
		return { ok: false, kind: 'thrown', detail };
	}
	if (!result.success) {
		return { ok: false, kind: 'nonzero', stderr: decode(result.stderr), code: result.code };
	}
	return { ok: true, stdout: result.stdout };
};

/** The `detail` of a failed `GitRun`: git's stderr, or `exit code N` when it printed none. */
const fail_detail = (r: Extract<GitRun, { ok: false }>): string =>
	r.kind === 'nonzero' ? r.stderr || `exit code ${r.code}` : r.detail;

/**
 * Runs a `git log -z` and parses it. A run killed at `MAX_LOG_BYTES` has the commits that were
 * whole by then, with `is_cut`.
 */
const collect_git_log = async (
	deps: GitReadDeps,
	repo_path: string,
	args: Array<string>
): Promise<
	{ ok: true; commits: Array<LogRecord>; is_cut: boolean } | Extract<GitLogResult, { ok: false }>
> => {
	const r = await run_git(deps, repo_path, args, MAX_LOG_BYTES);
	if (r.ok || r.kind === 'too_large') {
		return { ok: true, commits: parse_log_records(r.stdout), is_cut: !r.ok };
	}
	// The pattern check runs FIRST, and the order is load-bearing rather than
	// stylistic: git echoes the client's `--author` pattern into this stderr,
	// so `--author=bad revision [` produces a message the substring
	// `is_no_such_ref_stderr` below also matches — and would answer the empty
	// page where `-32602` is the truth. `is_invalid_pattern_stderr` is anchored
	// (a line must *start with* git's prefix), so it can only fire on a real
	// compile failure; asking it first therefore cannot steal a genuine ref
	// miss, while asking it second would let a client forge one. Same order,
	// same reason, in the Rust `read_log`.
	if (r.kind === 'nonzero' && is_invalid_pattern_stderr(r.stderr)) {
		return { ok: false, reason: 'invalid_pattern', detail: r.stderr };
	}
	// The ref is resolved by now, so a "no such ref" exit is a cursor whose tip git has
	// collected: an empty page, not an error.
	if (r.kind === 'nonzero' && is_no_such_ref_stderr(r.stderr)) {
		return { ok: true, commits: [], is_cut: false };
	}
	return { ok: false, reason: 'subprocess_failed', detail: fail_detail(r) };
};

/** Outcome of `resolve_sha`, and of what is built on it. */
type ResolvedSha =
	| { ok: true; sha: string }
	| { ok: false; reason: 'no_such_ref' | 'subprocess_failed' | 'timed_out'; detail: string };

/**
 * Runs a git command that prints one SHA and reads it, telling a missing ref from a failure.
 * A run that succeeds and prints nothing is a missing ref, as `rev-parse --revs-only` has it.
 * Twin of `resolve_sha` in `forge_git/read.rs`.
 */
const resolve_sha = async (
	deps: GitReadDeps,
	repo_path: string,
	args: Array<string>
): Promise<ResolvedSha> => {
	const r = await run_git(deps, repo_path, args, 4096);
	if (!r.ok) {
		if (r.kind === 'nonzero' && is_no_such_ref_stderr(r.stderr)) {
			return { ok: false, reason: 'no_such_ref', detail: r.stderr };
		}
		return {
			ok: false,
			reason: r.kind === 'timed_out' ? 'timed_out' : 'subprocess_failed',
			detail: fail_detail(r)
		};
	}
	const sha = decode(r.stdout).trim();
	if (sha === '') return { ok: false, reason: 'no_such_ref', detail: 'git printed no sha' };
	if (!is_full_sha(sha)) {
		return { ok: false, reason: 'subprocess_failed', detail: 'git printed a non-sha' };
	}
	return { ok: true, sha };
};

/**
 * Reads the SHA of `HEAD` or of a ref by its full name, and finds no other ref for it.
 * `git rev-parse` would take the tag `refs/tags/refs/heads/main` for a missing
 * `refs/heads/main`. Twin of `resolve_full_ref` in `forge_git/read.rs`.
 */
const resolve_full_ref = (
	deps: GitReadDeps,
	repo_path: string,
	ref: string
): Promise<ResolvedSha> => resolve_sha(deps, repo_path, ['show-ref', '--verify', '--hash', ref]);

/**
 * Resolves the `ref` of a request to a SHA. A name that a branch and a tag share is the
 * branch, where git would take the tag. `HEAD` and a name under `refs/` are that ref alone.
 * Git reads what is left: a full sha, of 40 or 64 digits, and a name that is no branch or
 * tag. Check `is_safe_ref_name` first. Twin of `resolve_ref` in `forge_git/read.rs`.
 */
const resolve_ref = async (
	deps: GitReadDeps,
	repo_path: string,
	ref: string
): Promise<ResolvedSha> => {
	if (ref === 'HEAD' || ref.startsWith('refs/')) return resolve_full_ref(deps, repo_path, ref);
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) {
		for (const full of [`refs/heads/${ref}`, `refs/tags/${ref}`]) {
			const named = await resolve_full_ref(deps, repo_path, full);
			if (named.ok || named.reason !== 'no_such_ref') return named;
		}
	}
	return resolve_sha(deps, repo_path, ['rev-parse', '--revs-only', '--default', ref]);
};

/** Reads one page of a filtered `git log`, from a ref, or from a cursor in its place. */
export const read_log = async (
	deps: GitReadDeps,
	options: ReadLogOptions
): Promise<GitLogResult> => {
	const { repo_path, ref, cursor, author, since, path } = options;
	const limit = options.limit ?? DEFAULT_LOG_LIMIT;
	if (!is_safe_ref_name(ref)) {
		return { ok: false, reason: 'no_such_ref', detail: `unsafe ref name: ${ref}` };
	}
	let tip: string;
	let rev: string;
	let offset = 0;
	if (cursor === undefined) {
		const resolved = await resolve_ref(deps, repo_path, ref);
		if (!resolved.ok) {
			// an empty repo or a branch never pushed is an empty page
			if (resolved.reason === 'no_such_ref') return { ok: true, commits: [], next_cursor: null };
			return { ok: false, reason: 'subprocess_failed', detail: resolved.detail };
		}
		tip = resolved.sha;
		rev = tip;
	} else {
		// both halves go into an argv
		const parsed = parse_log_cursor(cursor);
		if (!parsed) {
			return { ok: false, reason: 'no_such_ref', detail: `invalid cursor: ${cursor}` };
		}
		({ tip, offset } = parsed);
		// with the peel, a tip that git has collected is a `bad revision`, and so an empty page
		rev = `${tip}^{commit}`;
	}

	// `--author` matches the names a `.mailmap` on the default branch gives by default,
	// while the format prints the ones the commits record.
	const args = ['-z', '--no-mailmap'];
	// git counts what it skips after the filters
	if (offset > 0) args.push(`--skip=${offset}`);
	if (author !== undefined && author.length > 0) {
		// A regex passed through unmodified: git compiles it, and an
		// uncompilable one comes back as the `invalid_pattern` reason via
		// `is_invalid_pattern_stderr` rather than a transient failure.
		args.push(`--author=${author}`);
	}
	if (since !== undefined && since.length > 0) {
		args.push(`--since=${since}`);
	}
	args.push(rev, '--');
	if (path !== undefined && path.length > 0) {
		// `path` lands after `--`; git treats it as a pathspec, not a
		// flag, so leading-dash strings are safe here. Skip empties to
		// keep the argv tight.
		args.push(path);
	}
	// one past the page, so that a longer result means there are more pages
	const read = (
		read_deps: GitReadDeps,
		format: string,
		size: number
	): ReturnType<typeof collect_git_log> =>
		collect_git_log(read_deps, repo_path, [
			'log',
			'-n',
			String(size + 1),
			`--format=${format}`,
			...args
		]);

	// a second read has what the first left of its time limit
	const rest_deps = {
		...deps,
		spawn_collect: spawn_collect_within(deps.spawn_collect, GIT_READ_TIMEOUT_MS)
	};
	let size = limit;
	let result = await read(deps, LOG_RECORD_FORMAT, size);
	if (result.ok && result.is_cut && result.commits.length === 0) {
		// one commit alone is over the cap
		size = 1;
		result = await read(rest_deps, BARE_LOG_RECORD_FORMAT, size);
	}
	if (!result.ok) return result;
	const commits = result.commits.slice(0, size);
	if (result.is_cut && commits.length === 0) {
		// a cursor to the same page would have a client ask for it forever
		return { ok: false, reason: 'output_too_large', detail: `git log over ${MAX_LOG_BYTES} bytes` };
	}
	// what a cut page has no room for is on the next one
	const has_more = result.is_cut || result.commits.length > size;
	return {
		ok: true,
		commits,
		next_cursor: has_more ? `${tip}:${offset + commits.length}` : null
	};
};

/**
 * Outcome of `read_default_branch_tip`. `no_such_ref` means the branch isn't there, as
 * in a repo never pushed to. The other reasons say nothing about the branch, so don't
 * clear a recorded `head_sha` on them.
 */
export type GitDefaultBranchTipResult = ResolvedSha;

/** Reads the SHA at the tip of `refs/heads/<default_branch>`, and of no other ref. */
export const read_default_branch_tip = async (
	deps: GitReadDeps,
	options: { repo_path: string; default_branch: string }
): Promise<GitDefaultBranchTipResult> => {
	const { repo_path, default_branch } = options;
	if (!is_safe_ref_name(default_branch)) {
		return { ok: false, reason: 'no_such_ref', detail: `unsafe ref name: ${default_branch}` };
	}
	return resolve_full_ref(deps, repo_path, `refs/heads/${default_branch}`);
};

export interface ReadCommitOptions {
	repo_path: string;
	/** Full 40-char SHA-1 of the commit. Validated as hex before spawn. */
	sha: string;
}

/**
 * Outcome of `read_commit`. A diff past `MAX_DIFF_BYTES` is
 * `{ text: '', truncated: true }`, with the commit still answered. `no_such_ref` also
 * covers a sha that names something other than a commit, such as an annotated tag.
 */
export type GitCommitResult =
	| {
			ok: true;
			commit: CommitDetailRecord;
			diff: { text: string; truncated: boolean };
	  }
	| { ok: false; reason: 'no_such_ref' | 'subprocess_failed'; detail: string };

/**
 * Reads one commit's metadata and its diff.
 *
 * The diff of a merge is git's combined form, which leaves out what the merge took whole
 * from one parent. So a merge that drops a side's changes can show an empty diff.
 *
 * It runs `git show` twice, so that a diff over its cap doesn't cost the metadata.
 */
export const read_commit = async (
	deps: GitReadDeps,
	options: ReadCommitOptions
): Promise<GitCommitResult> => {
	const { repo_path, sha } = options;
	if (!is_full_sha(sha)) {
		// The SHA lands in an argv slot before `--`. A non-hex value
		// could be interpreted as a `-flag` if anything slipped past
		// the spec's max-length check.
		return { ok: false, reason: 'no_such_ref', detail: `invalid sha: ${sha}` };
	}
	// Metadata fetch — `--no-patch` suppresses the diff so the small
	// cap is sufficient.
	const meta = await run_git(
		deps,
		repo_path,
		['show', '--no-patch', `--format=${COMMIT_DETAIL_FORMAT}`, sha, '--'],
		MAX_COMMIT_META_BYTES
	);
	if (!meta.ok) {
		if (
			meta.kind === 'nonzero' &&
			(is_no_such_ref_stderr(meta.stderr) || meta.stderr.includes('bad object'))
		) {
			return { ok: false, reason: 'no_such_ref', detail: meta.stderr };
		}
		return { ok: false, reason: 'subprocess_failed', detail: fail_detail(meta) };
	}
	// Unparseable metadata is a *client* miss, not a server bug: `git show
	// --no-patch --format=… <sha> --` exits 0 with non-commit output whenever
	// `sha` names a blob or a tree — and `read_blob` hands clients blob SHAs to
	// paste back here. `no_such_ref` → the handler's `not_found('commit')`,
	// matching the Rust twin's `read_commit`.
	const commit = parse_commit_detail(meta.stdout);
	if (!commit) {
		return { ok: false, reason: 'no_such_ref', detail: 'malformed commit metadata' };
	}
	// The parse succeeding is not enough: `git show --no-patch --format=…
	// <annotated-tag-sha> --` exits **0** and prints git's tag preamble
	// (`tag <name>` / `Tagger: …` / the tag message) followed by the *peeled*
	// commit's full 11-field record — so the parse succeeds and `%H` comes back
	// carrying the preamble ahead of the commit sha. `read_refs` hands clients
	// exactly that sha for every `refs/tags/*` annotated tag, so it is trivially
	// reachable. Requiring `%H` to be the sha the client asked for rejects it
	// (and, by construction, every other non-commit object: a blob or tree
	// prints bytes that either fail the field-count check or can't echo the
	// requested sha). 404 `commit`, matching the Rust twin's `read_commit`.
	// It is *not* what rejects a case-variant sha: `is_full_sha` is
	// lowercase-only on both backends, so an uppercase sha is refused by the
	// argv guard above and never reaches git (which would happily resolve it).
	if (commit.sha !== sha) {
		return { ok: false, reason: 'no_such_ref', detail: 'sha does not name a commit' };
	}

	// Diff body fetch — empty `--format=` makes show emit only the
	// patch (no header), so the body field is pure unified diff.
	// `--no-color` blocks ANSI escapes if the repo's own config sets `color.ui=always`;
	// `--full-index` prints whole blob ids.
	const diff = await run_git(
		deps,
		repo_path,
		['show', '-p', '--format=', '--no-color', '--full-index', sha, '--'],
		MAX_DIFF_BYTES
	);
	let diff_text = '';
	let truncated = false;
	if (diff.ok) {
		diff_text = decode(diff.stdout);
	} else if (diff.kind === 'too_large') {
		// Cap-on-overflow surfaces structured rather than blowing up the whole
		// response — the metadata is still useful.
		truncated = true;
	} else {
		return { ok: false, reason: 'subprocess_failed', detail: fail_detail(diff) };
	}

	return { ok: true, commit, diff: { text: diff_text, truncated } };
};

/**
 * Max bytes captured from `git for-each-ref`. Past it `read_refs` fails with
 * `output_too_large`.
 */
export const MAX_REFS_BYTES = 1_000_000;

/**
 * Max bytes captured from `git ls-tree`, for one level of a tree. Past it `read_tree`
 * fails with `output_too_large`.
 */
export const MAX_TREE_BYTES = 5_000_000;

/**
 * Largest blob whose contents `read_blob` returns. A larger one comes back as
 * `truncated`, with its size.
 */
export const MAX_BLOB_BYTES = 5_000_000;

export type GitRefsResult =
	| { ok: true; refs: Array<RefRecord> }
	| { ok: false; reason: 'subprocess_failed' | 'output_too_large'; detail: string };

/** Lists a repo's branches and tags. Refs outside `refs/heads` and `refs/tags` are left out. */
export const read_refs = async (
	deps: GitReadDeps,
	options: { repo_path: string }
): Promise<GitRefsResult> => {
	const { repo_path } = options;
	const r = await run_git(
		deps,
		repo_path,
		['for-each-ref', `--format=${REF_RECORD_FORMAT}`, 'refs/heads', 'refs/tags'],
		MAX_REFS_BYTES
	);
	if (r.ok) return { ok: true, refs: parse_ref_records(r.stdout) };
	if (r.kind === 'too_large') return { ok: false, reason: 'output_too_large', detail: r.detail };
	return { ok: false, reason: 'subprocess_failed', detail: fail_detail(r) };
};

export type GitTreeResult =
	| { ok: true; entries: Array<TreeEntry>; resolved_sha: string }
	| {
			ok: false;
			reason: 'no_such_ref' | 'no_such_path' | 'subprocess_failed' | 'output_too_large';
			detail: string;
	  };

/**
 * Lists the entries of one directory of a tree, `''` being the root.
 *
 * `resolved_sha` is what `ref` pointed at, to link to after the ref moves. For an
 * annotated tag it is the tag object's SHA, not the commit's.
 */
export const read_tree = async (
	deps: GitReadDeps,
	options: { repo_path: string; ref: string; path: string }
): Promise<GitTreeResult> => {
	const { repo_path, ref, path } = options;
	if (!is_safe_ref_name(ref)) {
		return { ok: false, reason: 'no_such_ref', detail: `unsafe ref name: ${ref}` };
	}
	if (!is_safe_path(path)) {
		return { ok: false, reason: 'no_such_path', detail: `unsafe path: ${path}` };
	}
	const resolved = await resolve_ref(deps, repo_path, ref);
	if (!resolved.ok) {
		return {
			ok: false,
			reason: resolved.reason === 'no_such_ref' ? 'no_such_ref' : 'subprocess_failed',
			detail: resolved.detail
		};
	}
	const resolved_sha = resolved.sha;

	// When `path` is empty, `<sha>:` resolves to the root tree of the commit.
	const rev = `${resolved_sha}:${path}`;
	const tr = await run_git(deps, repo_path, ['ls-tree', '-l', rev], MAX_TREE_BYTES);
	if (tr.ok) return { ok: true, entries: parse_tree_records(tr.stdout), resolved_sha };
	if (tr.kind === 'too_large') return { ok: false, reason: 'output_too_large', detail: tr.detail };
	if (tr.kind === 'nonzero' && is_no_such_path_stderr(tr.stderr)) {
		return { ok: false, reason: 'no_such_path', detail: tr.stderr };
	}
	return { ok: false, reason: 'subprocess_failed', detail: fail_detail(tr) };
};

export type BlobBody =
	{ kind: 'text'; text: string } | { kind: 'binary' } | { kind: 'truncated'; size: number };

export type GitBlobResult =
	| {
			ok: true;
			sha: string;
			size: number;
			body: BlobBody;
	  }
	| {
			ok: false;
			reason: 'no_such_ref' | 'no_such_path' | 'not_a_blob' | 'subprocess_failed';
			detail: string;
	  };

/**
 * How many leading bytes of a blob are searched for a NUL, which marks it `binary`.
 * Twin of `BLOB_BINARY_SNIFF_BYTES` in `forge_git/read.rs`.
 */
export const BLOB_BINARY_SNIFF_BYTES = 8192;

/** Whether a NUL turns up in the first `BLOB_BINARY_SNIFF_BYTES`. */
const looks_binary = (bytes: Uint8Array): boolean => {
	const sniff_len = Math.min(bytes.length, BLOB_BINARY_SNIFF_BYTES);
	for (let i = 0; i < sniff_len; i++) {
		if (bytes[i] === 0) return true;
	}
	return false;
};

/**
 * Reads one file at a ref. The size is read before the contents, so an oversize blob is
 * never loaded. Text that isn't valid UTF-8 comes back with replacement characters.
 */
export const read_blob = async (
	deps: GitReadDeps,
	options: { repo_path: string; ref: string; path: string }
): Promise<GitBlobResult> => {
	const { repo_path, ref, path } = options;
	if (!is_safe_ref_name(ref)) {
		return { ok: false, reason: 'no_such_ref', detail: `unsafe ref name: ${ref}` };
	}
	if (!is_safe_path(path) || path.length === 0) {
		return { ok: false, reason: 'no_such_path', detail: `unsafe or empty path: ${path}` };
	}
	const at = await resolve_ref(deps, repo_path, ref);
	if (!at.ok) {
		return {
			ok: false,
			reason: at.reason === 'no_such_ref' ? 'no_such_ref' : 'subprocess_failed',
			detail: at.detail
		};
	}
	// `<sha>:<path>` names the object directly via `git rev-parse`. Do NOT
	// append a `^{blob}` peel suffix — git parses the trailing `^{blob}` as
	// part of the *path* (`<path>^{blob}`), turning a valid blob into a
	// no-such-path miss. The object's type is asserted separately below via
	// `cat-file -t` so a tree (directory) path still maps to `not_a_blob`.
	const rev = `${at.sha}:${path}`;

	const sha_run = await run_git(deps, repo_path, ['rev-parse', '--verify', rev], 4096);
	if (!sha_run.ok) {
		// A throw (process limit, ENOMEM, cap overflow, timeout) is a real failure;
		// only a non-zero exit triggers the ref-vs-path disambiguation.
		if (sha_run.kind !== 'nonzero') {
			return { ok: false, reason: 'subprocess_failed', detail: sha_run.detail };
		}
		// `resolve_ref` takes a full sha as it is, whether or not the repo has it, and
		// an absent sha and an absent path share stderr shape. A second probe
		// against the sha alone disambiguates: if it resolves, the path is
		// the problem. The probe's own failure (throw or non-zero) falls back
		// to the conservative `no_such_ref` bucket — the caller maps both to
		// 404 anyway, and a partial 5xx here would lose the original stderr —
		// except a timeout, which says nothing about the ref: the transient
		// failure.
		const ref_only = await run_git(
			deps,
			repo_path,
			['rev-parse', '--verify', `${at.sha}^{commit}`],
			4096
		);
		if (!ref_only.ok && ref_only.kind === 'timed_out') {
			return { ok: false, reason: 'subprocess_failed', detail: ref_only.detail };
		}
		return ref_only.ok
			? { ok: false, reason: 'no_such_path', detail: sha_run.stderr }
			: { ok: false, reason: 'no_such_ref', detail: sha_run.stderr };
	}
	const sha = decode(sha_run.stdout).trim();
	if (!is_full_sha(sha)) {
		return { ok: false, reason: 'subprocess_failed', detail: 'rev-parse returned non-sha' };
	}

	// Assert the resolved object is a blob — `<sha>:<dir>` resolves to a tree
	// SHA, which would otherwise fail confusingly at the body fetch.
	const type_run = await run_git(deps, repo_path, ['cat-file', '-t', sha], 64);
	if (!type_run.ok) {
		return { ok: false, reason: 'subprocess_failed', detail: fail_detail(type_run) };
	}
	const object_type = decode(type_run.stdout).trim();
	if (object_type !== 'blob') {
		return { ok: false, reason: 'not_a_blob', detail: `object is a ${object_type}, not a blob` };
	}

	const size_run = await run_git(deps, repo_path, ['cat-file', '-s', sha], 64);
	if (!size_run.ok) {
		return { ok: false, reason: 'subprocess_failed', detail: fail_detail(size_run) };
	}
	const size = Number.parseInt(decode(size_run.stdout).trim(), 10);
	if (!Number.isFinite(size) || size < 0) {
		return { ok: false, reason: 'subprocess_failed', detail: 'cat-file -s returned non-number' };
	}

	if (size > MAX_BLOB_BYTES) {
		return { ok: true, sha, size, body: { kind: 'truncated', size } };
	}

	const body_run = await run_git(deps, repo_path, ['cat-file', 'blob', sha], MAX_BLOB_BYTES);
	if (!body_run.ok) {
		// A cap overflow degrades to the structured `truncated` body rather than
		// a failure — the same arm the Rust twin's `read_blob` takes on
		// `GitFail::TooLarge`. Unreachable while the `size > MAX_BLOB_BYTES`
		// pre-check above fires first, but the two unions have to match
		// branch-for-branch or a future change to that pre-check silently
		// diverges the backends (503 here, `truncated` there).
		if (body_run.kind === 'too_large') {
			return { ok: true, sha, size, body: { kind: 'truncated', size } };
		}
		return { ok: false, reason: 'subprocess_failed', detail: fail_detail(body_run) };
	}
	if (looks_binary(body_run.stdout)) {
		return { ok: true, sha, size, body: { kind: 'binary' } };
	}
	return { ok: true, sha, size, body: { kind: 'text', text: decode(body_run.stdout) } };
};
