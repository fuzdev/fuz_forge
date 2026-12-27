//! Git subprocess read layer.
//!
//! Port of `src/lib/server/git/read.ts`: the `git log` / `git show` /
//! `for-each-ref` / `ls-tree` / `cat-file` / `rev-parse` / `show-ref` runners
//! over the locked-down [`git_env`], each with its own byte cap and error
//! mapping, plus the blob body union ([`BlobBody`] + [`blob_response`]) and the
//! text/binary sniff. Parsing of the captured stdout is delegated to
//! [`super::parse`]; this module owns the process spawn + I/O.
//!
//! Every git call routes through one classifier ([`git_run`] → [`GitFail`]),
//! the twin of `read.ts`'s `run_git` → `GitRun`: a spawn failure, or an
//! output-cap overflow that the reader can't cut or mark as truncated, is a
//! *transient read failure* (503), never a `-32603`, and only a non-zero exit
//! reaches a caller's own `not_found` mapping. Argv-shape guards (ref name,
//! path) live in the `read_*` fn that spawns the argv, not in the handlers —
//! again mirroring `read.ts`.
//!
//! Below the shared spawn/classify/resolve prefix the readers appear in
//! `read.ts`'s order — log, default-branch tip, show, refs, tree, blob — so
//! the two files can be diffed against each other top to bottom.

use fuz_forge_wire::output::{
    BlobBody, CommitDetail, CommitDiff, CommitSummary, RefEntry, RepoBlobOutput, TreeEntry,
};
use fuz_http::{JsonrpcError, invalid_params, not_found, service_unavailable};
use fuz_sys::text::escape_untrusted;

use super::parse::{
    BARE_LOG_RECORD_FORMAT, COMMIT_DETAIL_FORMAT, LOG_RECORD_FORMAT, REF_RECORD_FORMAT,
    is_full_sha, is_invalid_pattern_stderr, is_no_such_path_stderr, is_no_such_ref_stderr,
    is_safe_path, is_safe_ref_name, parse_commit_detail, parse_log_cursor, parse_log_records,
    parse_ref_records, parse_tree_records,
};
use crate::subprocess::{SpawnCollectOptions, spawn_collect};

/// Wall-clock limit on one git read. A request runs a few in a row, and the first
/// to run out ends it, so it normally answers inside nginx's default 60 s. Twin of
/// `GIT_READ_TIMEOUT_MS` in `read.ts`.
pub const GIT_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Cap on `git log` stdout bytes.
const MAX_LOG_BYTES: usize = 1_000_000;
/// Cap on `git show --no-patch` commit metadata.
const MAX_COMMIT_META_BYTES: usize = 1_000_000;
/// Cap on `git show -p` diff body bytes.
const MAX_DIFF_BYTES: usize = 5_000_000;

/// Cap on `git for-each-ref` stdout bytes.
const MAX_REFS_BYTES: usize = 1_000_000;
/// Cap on `git ls-tree` stdout bytes.
const MAX_TREE_BYTES: usize = 5_000_000;
/// Cap on `git cat-file blob` stdout bytes.
const MAX_BLOB_BYTES: usize = 5_000_000;
/// Bytes of a blob scanned for a NUL when classifying text vs binary.
const BLOB_BINARY_SNIFF_BYTES: usize = 8192;

/// Fixed message both backends answer an uncompilable `--author` pattern with.
/// Fixed rather than git's stderr, which echoes the pattern back and carries a
/// platform-dependent `regcomp` message. Twin:
/// `read.ts:INVALID_AUTHOR_PATTERN_MESSAGE`.
const INVALID_AUTHOR_PATTERN_MESSAGE: &str = "invalid author pattern";

/// Fallback `PATH` for the forge's git subprocesses when the daemon's own
/// environment carries none.
///
/// Twin of `DEFAULT_GIT_PATH` in `src/lib/server/git/read.ts`, which pins the same
/// literal — a shorter list on either side would resolve `git` differently
/// than the other backend on a host that starts the server without `PATH`.
/// Both sides assert the literal in a unit test so a one-sided edit fails.
/// Applied at the env seam ([`crate::env::FuzForgeEnv::from_vars`]), which is
/// where the TS twin's `deps.env_get('PATH') ?? DEFAULT_GIT_PATH` sits too.
pub const DEFAULT_GIT_PATH: &str = "/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin";

/// The whole environment of a forge subprocess, which inherits nothing of the
/// server's own.
///
/// `git_path` is the resolved `PATH` from [`crate::env::FuzForgeEnv::git_path`]
/// — read through the `from_vars` seam like every other var, not a
/// `std::env::var` here, so a test can inject it. Twin of the TS
/// `git_env(deps)`, which takes its `deps` for exactly the same reason.
///
/// Shared with [`crate::repo_storage`] (as `read.ts:git_env` is shared with
/// `storage.ts`), so the read layer and the `git clone --bare` seed path are
/// isolated identically.
///
/// `GIT_CONFIG_NOSYSTEM=1` is load-bearing, not hygiene: without it
/// `/etc/gitconfig` can carry a `url.<base>.insteadOf` that silently rewrites
/// the remote a validated `seed_from` names, or a `credential.helper` that
/// hands credentials to it. A `HOME` of `/dev/null` can hold no `~/.gitconfig`,
/// which could do the same. Leaving `HOME` unset isn't enough: git's HTTP client
/// then takes the home of the server's user from its passwd entry, and gives the
/// seed host a login from the `~/.netrc` there. `GIT_TERMINAL_PROMPT=0` keeps
/// git from blocking on an interactive credential prompt.
///
/// `GIT_NO_REPLACE_OBJECTS=1` makes a sha name the commit that was pushed:
/// without it, a `refs/replace/<sha>` in the repo stands in for that commit.
pub fn git_env(git_path: &str) -> std::collections::HashMap<String, String> {
    let mut env = std::collections::HashMap::new();
    env.insert("PATH".into(), git_path.to_owned());
    env.insert("LC_ALL".into(), "C.UTF-8".into());
    env.insert("HOME".into(), "/dev/null".into());
    env.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    env.insert("GIT_CONFIG_NOSYSTEM".into(), "1".into());
    env.insert("GIT_NO_REPLACE_OBJECTS".into(), "1".into());
    env
}

/// Most bytes of a git subprocess's output a log line shows, before escaping.
/// Twin of `MAX_SHOWN_GIT_TEXT` in `read.ts`, which counts UTF-16 code units.
const MAX_SHOWN_GIT_TEXT: usize = 4096;

/// Stands for what [`shown_git_text`] cut. Twin of `CUT_MARKER` in `read.ts`.
const CUT_MARKER: &str = " ... ";

/// What a git subprocess printed, or a message holding it, for the log: trimmed,
/// cut to [`MAX_SHOWN_GIT_TEXT`], then escaped onto one line, its own backslashes
/// doubled. The cut takes the middle out, since git's own cause is its last line.
///
/// The text is not the server's own. A seed clone's stderr carries what the
/// remote host sends, a read's the client's ref and path, a push's what the
/// pusher named. Twin of `read.ts:shown_git_text`, which quotes the text and
/// escapes it to ASCII.
pub fn shown_git_text(text: &str) -> String {
    let text = text.trim();
    if text.len() <= MAX_SHOWN_GIT_TEXT {
        return escape_untrusted(text);
    }
    let half = (MAX_SHOWN_GIT_TEXT - CUT_MARKER.len()) / 2;
    let head = &text[..text.floor_char_boundary(half)];
    let tail = &text[text.ceil_char_boundary(text.len() - half)..];
    escape_untrusted(&format!("{head}{CUT_MARKER}{tail}"))
}

/// Run `git -C <repo_path> <sub_args...>` with the locked-down [`git_env`] and
/// an output cap and a wall-clock limit. The exact structural twin of `read.ts:git_collect`: both
/// factor only the argv prefix + spawn options shared by every git read. The
/// error-mapping envelope is layered on top in [`git_run`].
async fn git_collect(
    git_path: &str,
    repo_path: &std::path::Path,
    sub_args: impl IntoIterator<Item = String>,
    cap: usize,
    timeout: std::time::Duration,
) -> Result<crate::subprocess::SpawnCollectResult, crate::error::FuzForgeError> {
    let mut args: Vec<String> = vec!["-C".into(), repo_path.display().to_string()];
    args.extend(sub_args);
    spawn_collect(
        "git",
        args,
        &SpawnCollectOptions {
            env: git_env(git_path),
            cwd: None,
            max_output_bytes: Some(cap),
            timeout,
        },
    )
    .await
}

/// The failure half of a [`git_run`] outcome — the twin of `read.ts:GitRun`'s
/// non-`ok` variants.
///
/// [`GitFail::TooLarge`] is split from [`GitFail::Thrown`] so a caller can
/// degrade a cap overflow into a structured outcome (the commit diff's
/// `truncated`, the blob body's [`BlobBody::Truncated`], a shorter page of the
/// log) instead of a failure,
/// and [`GitFail::Nonzero`] carries the stderr (decoded once) + exit code so
/// each caller keeps its own `not_found` mapping.
#[derive(Debug)]
enum GitFail {
    /// The spawn itself failed — missing binary, process limit, io error.
    Thrown(String),
    /// Output exceeded the caller's byte cap; the subprocess was killed. It has
    /// the stdout up to the cap.
    TooLarge { stdout: Vec<u8> },
    /// The run outlived its wall-clock limit; the subprocess was killed.
    TimedOut(String),
    /// git ran and exited non-zero.
    Nonzero { stderr: String, code: i32 },
}

/// [`git_collect`] wrapped in the shared error envelope: folds the spawn error
/// (splitting [`crate::error::FuzForgeError::PayloadTooLarge`] into
/// [`GitFail::TooLarge`]) and a non-zero exit into one classifier, so no caller
/// re-derives what a spawn failure means. The twin of `read.ts:run_git`.
async fn git_run(
    git_path: &str,
    repo_path: &std::path::Path,
    sub_args: impl IntoIterator<Item = String>,
    cap: usize,
) -> Result<Vec<u8>, GitFail> {
    git_run_within(git_path, repo_path, sub_args, cap, GIT_READ_TIMEOUT).await
}

/// [`git_run`] under a limit of the caller's, for a read inside a larger budget.
async fn git_run_within(
    git_path: &str,
    repo_path: &std::path::Path,
    sub_args: impl IntoIterator<Item = String>,
    cap: usize,
    timeout: std::time::Duration,
) -> Result<Vec<u8>, GitFail> {
    match git_collect(git_path, repo_path, sub_args, cap, timeout).await {
        Ok(result) if result.success() => Ok(result.stdout),
        Ok(result) => Err(GitFail::Nonzero {
            stderr: String::from_utf8_lossy(&result.stderr).into_owned(),
            code: result.code,
        }),
        Err(crate::error::FuzForgeError::PayloadTooLarge { stdout }) => {
            Err(GitFail::TooLarge { stdout })
        }
        Err(e @ crate::error::FuzForgeError::SubprocessTimedOut(_)) => {
            Err(GitFail::TimedOut(e.to_string()))
        }
        Err(e) => Err(GitFail::Thrown(e.to_string())),
    }
}

/// Render the log detail for a failed git read: the stderr as
/// [`shown_git_text`] has it (or `exit code N` when stderr is empty) for a
/// non-zero exit, else the failure's own message.
/// Twin of `read.ts:fail_detail`.
fn fail_detail(fail: &GitFail) -> String {
    match fail {
        GitFail::Thrown(detail) | GitFail::TimedOut(detail) => detail.clone(),
        GitFail::TooLarge { .. } => "output too large".to_owned(),
        GitFail::Nonzero { stderr, code } => {
            if stderr.is_empty() {
                format!("exit code {code}")
            } else {
                shown_git_text(stderr)
            }
        }
    }
}

/// Log a failed git read and build its 503. Every [`GitFail`] a caller doesn't
/// map itself lands here — a spawn failure, a cap overflow and a timeout included, so a
/// missing `git` binary answers `service_unavailable` like the TS twin's
/// `subprocess_failed` / `output_too_large` rather than a `-32603` that reads
/// as a server bug.
fn git_unavailable(label: &str, message: &str, fail: &GitFail) -> JsonrpcError {
    tracing::warn!(label = %label, detail = %fail_detail(fail), "git read failed");
    service_unavailable(message)
}

/// The failure half of a [`resolve_sha`] outcome — the twin of
/// `read.ts:resolve_sha`'s `no_such_ref` / `subprocess_failed` reason split.
/// The kinds stay unmapped here because the same failure is a 404 for the tree
/// reader and a `null` tip for the resync reader.
#[derive(Debug)]
enum ResolveFail {
    /// git exited non-zero with its no-such-ref vocabulary
    /// ([`is_no_such_ref_stderr`]), or exited 0 and printed nothing, as
    /// `--revs-only` has it: absent branch, empty repo.
    NoSuchRef,
    /// A spawn failure, a cap overflow, a timeout, or a non-zero exit whose stderr git's
    /// no-such-ref vocabulary doesn't cover.
    ReadFailed(GitFail),
    /// git exited 0 but stdout wasn't a full SHA-1.
    NonSha,
}

/// Run a git command that prints one SHA and read it, mapping the outcome to the
/// [`ResolveFail`] split shared by [`read_default_branch_tip`] and
/// [`resolve_ref`]. Twin of `read.ts:resolve_sha`.
async fn resolve_sha(
    git_path: &str,
    repo_path: &std::path::Path,
    args: Vec<String>,
    timeout: std::time::Duration,
) -> Result<String, ResolveFail> {
    let stdout = match git_run_within(git_path, repo_path, args, 4096, timeout).await {
        Ok(stdout) => stdout,
        Err(GitFail::Nonzero { ref stderr, .. }) if is_no_such_ref_stderr(stderr) => {
            return Err(ResolveFail::NoSuchRef);
        }
        Err(fail) => return Err(ResolveFail::ReadFailed(fail)),
    };
    let sha = String::from_utf8_lossy(&stdout).trim().to_owned();
    if sha.is_empty() {
        Err(ResolveFail::NoSuchRef)
    } else if is_full_sha(&sha) {
        Ok(sha)
    } else {
        Err(ResolveFail::NonSha)
    }
}

/// Read the SHA of `HEAD` or of a ref by its full name, and find no other ref for
/// it. `git rev-parse` would take the tag `refs/tags/refs/heads/main` for a
/// missing `refs/heads/main`. Twin of `read.ts:resolve_full_ref`.
async fn resolve_full_ref(
    git_path: &str,
    repo_path: &std::path::Path,
    ref_: &str,
    timeout: std::time::Duration,
) -> Result<String, ResolveFail> {
    let args: Vec<String> = vec![
        "show-ref".into(),
        "--verify".into(),
        "--hash".into(),
        ref_.to_owned(),
    ];
    resolve_sha(git_path, repo_path, args, timeout).await
}

/// Resolve the `ref` of a request to a SHA, `Ok(None)` when the repo has no such
/// ref. A name that a branch and a tag share is the branch, where git would take
/// the tag. `HEAD` and a name under `refs/` are that ref alone. Git reads what is
/// left: a full sha, and a name that is no branch or tag.
/// Check [`is_safe_ref_name`] first. `label` and `message` are the log line and
/// the 503 of a failed read. Twin of `read.ts:resolve_ref`.
async fn resolve_ref(
    git_path: &str,
    repo_path: &std::path::Path,
    ref_: &str,
    label: &str,
    message: &str,
) -> Result<Option<String>, JsonrpcError> {
    let exact =
        async |full: &str| resolve_full_ref(git_path, repo_path, full, GIT_READ_TIMEOUT).await;
    let by_git = async || {
        let args: Vec<String> = vec![
            "rev-parse".into(),
            "--revs-only".into(),
            "--default".into(),
            ref_.to_owned(),
        ];
        resolve_sha(git_path, repo_path, args, GIT_READ_TIMEOUT).await
    };
    let is_sha = ref_.len() == 40 && ref_.bytes().all(|b| b.is_ascii_hexdigit());
    let resolved = if ref_ == "HEAD" || ref_.starts_with("refs/") {
        exact(ref_).await
    } else if is_sha {
        by_git().await
    } else {
        let mut named = exact(&format!("refs/heads/{ref_}")).await;
        if matches!(named, Err(ResolveFail::NoSuchRef)) {
            named = exact(&format!("refs/tags/{ref_}")).await;
        }
        match named {
            Err(ResolveFail::NoSuchRef) => by_git().await,
            named => named,
        }
    };
    match resolved {
        Ok(sha) => Ok(Some(sha)),
        Err(ResolveFail::NoSuchRef) => Ok(None),
        Err(ResolveFail::ReadFailed(fail)) => Err(git_unavailable(label, message, &fail)),
        Err(ResolveFail::NonSha) => Err(service_unavailable(message)),
    }
}

/// Optional `git log` filters mirroring `read.ts:ReadLogOptions`'s
/// `author` / `since` / `path`. Empty strings are treated as absent so
/// the argv stays tight (matching the TS `length > 0` guards).
#[derive(Debug, Default)]
pub struct LogFilters<'a> {
    /// `--author=<pattern>` regex, passed through unmodified.
    pub author: Option<&'a str>,
    /// `--since=<approxidate>` (e.g. "2 weeks ago", ISO date).
    pub since: Option<&'a str>,
    /// Path filter applied after the `--` separator.
    pub path: Option<&'a str>,
}

/// One page of [`read_log`].
#[derive(Debug, Default)]
pub struct LogPage {
    pub commits: Vec<CommitSummary>,
    /// The `cursor` of the next page, `None` on the last.
    pub next_cursor: Option<String>,
}

/// Read one page of `git log` against `repo_path`, from `ref_`, or from `cursor`
/// in its place. `limit` is the most commits in it. A page over [`MAX_LOG_BYTES`]
/// has fewer, with a cursor to the rest. A commit over it alone is a page of its
/// own, with only its shas and its date ([`BARE_LOG_RECORD_FORMAT`]).
///
/// A `cursor` holds the commit that the first page was read from, so a push
/// between two pages changes neither. After a force push the old history goes on
/// paging until git collects it, and then the page is empty. Git walks to the page
/// from that commit each time, so a later page costs more.
///
/// `filters` add `--author` / `--since` before the rev and the path
/// pathspec after the `--` separator, mirroring `read.ts:read_log`'s argv
/// construction exactly (same flag forms, same `length > 0` skip, same
/// post-`--` path placement).
///
/// An argv-unsafe `ref_`, a malformed `cursor`, and an absent branch or tag are
/// all the **empty page**, never an error: they are the same "nothing to show"
/// answer to the client. `read.ts:read_log` returns `no_such_ref` for the first
/// two and an empty page for the third, and the handler renders all three as
/// `{commits: [], next_cursor: null}`. A full sha the repo doesn't have, given as
/// `ref_`, is a 503.
/// Over-long values are still `-32602`, refused by the handler's length bounds
/// before this layer is reached — as is an `author` pattern git's regex
/// compiler refuses, which this layer classifies from git's own stderr.
pub async fn read_log(
    git_path: &str,
    repo_path: &std::path::Path,
    ref_: &str,
    cursor: Option<&str>,
    limit: usize,
    filters: &LogFilters<'_>,
) -> Result<LogPage, JsonrpcError> {
    if !is_safe_ref_name(ref_) {
        return Ok(LogPage::default());
    }
    let (tip, rev, offset) = if let Some(c) = cursor {
        // both halves go into an argv
        let Some((tip, offset)) = parse_log_cursor(c) else {
            return Ok(LogPage::default());
        };
        // with the peel, a tip that git has collected is a `bad revision`, and
        // so an empty page
        (tip.to_owned(), format!("{tip}^{{commit}}"), offset)
    } else {
        let resolved = resolve_ref(
            git_path,
            repo_path,
            ref_,
            "fuz_forge_repo_log: resolve",
            "failed to read repo history",
        )
        .await?;
        // an empty repo or a branch never pushed is an empty page
        let Some(tip) = resolved else {
            return Ok(LogPage::default());
        };
        (tip.clone(), tip, 0)
    };
    let mut args: Vec<String> = vec![
        "-z".into(),
        // `--author` matches the names a `.mailmap` on the default branch gives by
        // default, while the format prints the ones the commits record.
        "--no-mailmap".into(),
    ];
    if offset > 0 {
        // git counts what it skips after the filters
        args.push(format!("--skip={offset}"));
    }
    if let Some(author) = filters.author
        && !author.is_empty()
    {
        // A regex passed through unmodified: git compiles it, and an
        // uncompilable one becomes the `-32602` below via
        // [`is_invalid_pattern_stderr`] rather than a transient failure.
        args.push(format!("--author={author}"));
    }
    if let Some(since) = filters.since
        && !since.is_empty()
    {
        args.push(format!("--since={since}"));
    }
    args.push(rev);
    args.push("--".into());
    if let Some(path) = filters.path
        && !path.is_empty()
    {
        args.push(path.to_owned());
    }
    // a second read has what the first left of its time limit
    let deadline = tokio::time::Instant::now() + GIT_READ_TIMEOUT;
    // one past the page, so that a longer result means there are more pages
    let read = async |format: &str, size: usize| {
        let mut read_args: Vec<String> = vec![
            "log".into(),
            "-n".into(),
            (size + 1).to_string(),
            format!("--format={format}"),
        ];
        read_args.extend(args.iter().cloned());
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        match git_run_within(git_path, repo_path, read_args, MAX_LOG_BYTES, left).await {
            Ok(stdout) => Ok((log_records(&stdout), false)),
            // the commits that were whole by then
            Err(GitFail::TooLarge { stdout }) => Ok((log_records(&stdout), true)),
            Err(fail) => Err(fail),
        }
    };
    let mut size = limit;
    let mut result = read(LOG_RECORD_FORMAT, size).await;
    if matches!(&result, Ok((commits, true)) if commits.is_empty()) {
        // one commit alone is over the cap
        size = 1;
        result = read(BARE_LOG_RECORD_FORMAT, size).await;
    }
    let (mut commits, is_cut) = match result {
        Ok(read) => read,
        // An uncompilable `--author` pattern is a client-input miss, so it is
        // `-32602` with a fixed message rather than the 503 every other stderr
        // produces. Same code, same words on the TS twin (`read_log`'s
        // `invalid_pattern` reason, mapped in
        // `src/lib/server/routes/fuz_forge_repo_read.ts`).
        //
        // This arm runs FIRST, and the order is load-bearing rather than
        // stylistic: git echoes the client's pattern into this stderr, so
        // `--author=bad revision [` produces a message the substring
        // [`is_no_such_ref_stderr`] below also matches — and would answer the
        // empty page where `-32602` is the truth. [`is_invalid_pattern_stderr`]
        // is anchored (a line must *start with* git's prefix), so it can only
        // fire on a real compile failure; asking it first therefore cannot
        // steal a genuine ref miss, while asking it second would let a client
        // forge one. Same order, same reason, in `read.ts:collect_git_log`.
        Err(GitFail::Nonzero { ref stderr, .. }) if is_invalid_pattern_stderr(stderr) => {
            return Err(invalid_params(INVALID_AUTHOR_PATTERN_MESSAGE, None));
        }
        // The ref is resolved by now, so a "no such ref" exit is a cursor whose
        // tip git has collected: an empty page, not an error.
        Err(GitFail::Nonzero { ref stderr, .. }) if is_no_such_ref_stderr(stderr) => {
            return Ok(LogPage::default());
        }
        Err(fail) => {
            return Err(git_unavailable(
                "fuz_forge_repo_log",
                "failed to read repo history",
                &fail,
            ));
        }
    };
    if is_cut && commits.is_empty() {
        // a cursor to the same page would have a client ask for it forever
        tracing::warn!(label = "fuz_forge_repo_log", "git log over its byte cap");
        return Err(service_unavailable("failed to read repo history"));
    }
    // what a cut page has no room for is on the next one
    let has_more = is_cut || commits.len() > size;
    commits.truncate(size);
    let next_cursor = has_more.then(|| format!("{tip}:{}", offset + commits.len()));
    Ok(LogPage {
        commits,
        next_cursor,
    })
}

/// The commits that are whole in the stdout of a `git log -z`.
fn log_records(stdout: &[u8]) -> Vec<CommitSummary> {
    parse_log_records(&String::from_utf8_lossy(stdout))
}

/// Read the default-branch tip from disk via `git show-ref --verify`. `Ok(Some)`
/// is the tip SHA, `Ok(None)` is `no_such_ref` (empty repo / branch never
/// pushed / branch deleted), and `Err` is a transient subprocess failure
/// (mapped to 503 so a known-good `head_sha` isn't clobbered). Mirrors
/// `read.ts:read_default_branch_tip`.
pub async fn read_default_branch_tip(
    git_path: &str,
    repo_path: &std::path::Path,
    default_branch: &str,
    timeout: std::time::Duration,
) -> Result<Option<String>, TipReadError> {
    if !is_safe_ref_name(default_branch) {
        return Ok(None);
    }
    let ref_ = format!("refs/heads/{default_branch}");
    let message = "failed to read default-branch tip";
    match resolve_full_ref(git_path, repo_path, &ref_, timeout).await {
        Ok(sha) => Ok(Some(sha)),
        Err(ResolveFail::NoSuchRef) => Ok(None),
        Err(ResolveFail::ReadFailed(fail)) => Err(TipReadError {
            error: git_unavailable("read_default_branch_tip", message, &fail),
            timed_out: matches!(fail, GitFail::TimedOut(_)),
        }),
        Err(ResolveFail::NonSha) => Err(TipReadError {
            error: service_unavailable(message),
            timed_out: false,
        }),
    }
}

/// A failed [`read_default_branch_tip`], logged where it failed.
#[derive(Debug)]
pub struct TipReadError {
    /// The 503 a read answers.
    pub error: JsonrpcError,
    /// Whether the read outlived its limit, which a create answers differently.
    pub timed_out: bool,
}

impl From<TipReadError> for JsonrpcError {
    fn from(e: TipReadError) -> Self {
        e.error
    }
}

/// Run `git show --no-patch` for commit metadata, then `git show -p`
/// for the diff body. Two subprocesses with independent byte caps so
/// metadata never gets poisoned by a too-large diff.
pub async fn read_commit(
    git_path: &str,
    repo_path: &std::path::Path,
    sha: &str,
) -> Result<(CommitDetail, CommitDiff), JsonrpcError> {
    // --- metadata ---
    let meta_args: Vec<String> = vec![
        "show".into(),
        "--no-patch".into(),
        format!("--format={COMMIT_DETAIL_FORMAT}"),
        sha.into(),
        "--".into(),
    ];
    let meta_stdout = match git_run(git_path, repo_path, meta_args, MAX_COMMIT_META_BYTES).await {
        Ok(stdout) => stdout,
        // `bad object <sha>` is git's miss for a well-formed-but-absent SHA;
        // map it to 404 like the TS twin (`read_commit` checks it alongside
        // `is_no_such_ref_stderr`) rather than letting it fall through to 503.
        Err(GitFail::Nonzero { ref stderr, .. })
            if is_no_such_ref_stderr(stderr) || stderr.contains("bad object") =>
        {
            return Err(not_found("commit", None));
        }
        Err(fail) => {
            return Err(git_unavailable(
                "fuz_forge_repo_commit: meta",
                "failed to read commit",
                &fail,
            ));
        }
    };
    let meta_stdout = String::from_utf8_lossy(&meta_stdout);
    // Unparseable metadata is a *client* miss, not a server bug: `git show
    // --no-patch --format=… <sha> --` exits 0 with non-commit output whenever
    // `sha` names a blob or a tree — and `fuz_forge_repo_blob` hands clients
    // blob SHAs to paste back here. 404 like the TS twin, whose `read_commit`
    // answers `no_such_ref` for the same input and lets the handler render
    // `not_found('commit')`.
    let commit_obj = parse_commit_detail(&meta_stdout).ok_or_else(|| not_found("commit", None))?;
    // An annotated **tag** sha is the case the parse alone doesn't catch: git
    // exits 0 and prints its tag preamble (`tag <name>` / `Tagger: …` / the tag
    // message) followed by the *peeled* commit's full 11-field record, so the
    // parse succeeds with `%H` carrying the preamble ahead of the commit sha.
    // `fuz_forge_repo_refs` hands clients exactly that sha for every
    // `refs/tags/*` annotated tag, so it is trivially reachable. Requiring `%H`
    // to echo the requested sha rejects it — and covers blob/tree by
    // construction. Same guard, same 404, in `read.ts:read_commit`. It is *not*
    // what rejects a case-variant sha: `is_full_sha` is lowercase-only on both
    // backends, so an uppercase sha never reaches git in the first place (the
    // guard sits in `repo_read.rs`'s `fuz_forge_repo_commit` handler here).
    if commit_obj.sha != sha {
        return Err(not_found("commit", None));
    }

    // --- diff body ---
    let diff_args: Vec<String> = vec![
        "show".into(),
        "-p".into(),
        "--format=".into(),
        // Match the TS twin's diff flags: `--no-color` blocks ANSI escapes if
        // the host sets `color.ui=always`; `--full-index` emits stable full
        // blob hashes. Without them the commit diff text diverges from TS.
        "--no-color".into(),
        "--full-index".into(),
        sha.into(),
        "--".into(),
    ];
    let diff = match git_run(git_path, repo_path, diff_args, MAX_DIFF_BYTES).await {
        Ok(stdout) => CommitDiff {
            text: String::from_utf8_lossy(&stdout).into_owned(),
            truncated: false,
        },
        // Only the byte-cap overflow degrades to `truncated: true` — the
        // metadata is still useful. Every other failure, a non-zero
        // `git show -p` included (e.g. a corrupt object surfacing only in the
        // diff pass), is the TS twin's `subprocess_failed` -> 503.
        Err(GitFail::TooLarge { .. }) => CommitDiff {
            text: String::new(),
            truncated: true,
        },
        Err(fail) => {
            return Err(git_unavailable(
                "fuz_forge_repo_commit: diff",
                "failed to read commit",
                &fail,
            ));
        }
    };
    Ok((commit_obj, diff))
}

/// `git for-each-ref` over `refs/heads` + `refs/tags`, NUL-delimited fields.
pub async fn read_refs(
    git_path: &str,
    repo_path: &std::path::Path,
) -> Result<Vec<RefEntry>, JsonrpcError> {
    let args: Vec<String> = vec![
        "for-each-ref".into(),
        format!("--format={REF_RECORD_FORMAT}"),
        "refs/heads".into(),
        "refs/tags".into(),
    ];
    let stdout = git_run(git_path, repo_path, args, MAX_REFS_BYTES)
        .await
        .map_err(|fail| git_unavailable("fuz_forge_repo_refs", "failed to read refs", &fail))?;
    let stdout = String::from_utf8_lossy(&stdout);
    Ok(parse_ref_records(&stdout))
}

/// Resolve `ref` with [`resolve_ref`], then `git ls-tree -l <sha>:<path>`.
///
/// The argv guards live here rather than in the handler (mirroring
/// `read.ts:read_tree`): the fn that builds the argv owns the validation, so
/// every caller gets the same `not_found` shape.
pub async fn read_tree(
    git_path: &str,
    repo_path: &std::path::Path,
    ref_: &str,
    path: &str,
) -> Result<(Vec<TreeEntry>, String), JsonrpcError> {
    if !is_safe_ref_name(ref_) {
        return Err(not_found("ref", None));
    }
    if !is_safe_path(path) {
        return Err(not_found("path", None));
    }
    // One message for every non-ok read in this fn, matching the TS twin:
    // `read.ts:read_tree`'s resolve failure falls through to the handler's
    // single `'failed to read tree'` 503, which never names the rev-parse
    // sub-step.
    let resolved_sha = resolve_ref(
        git_path,
        repo_path,
        ref_,
        "fuz_forge_repo_tree: rev-parse",
        "failed to read tree",
    )
    .await?
    .ok_or_else(|| not_found("ref", None))?;
    let args: Vec<String> = vec![
        "ls-tree".into(),
        "-l".into(),
        format!("{resolved_sha}:{path}"),
    ];
    let stdout = match git_run(git_path, repo_path, args, MAX_TREE_BYTES).await {
        Ok(stdout) => stdout,
        Err(GitFail::Nonzero { ref stderr, .. }) if is_no_such_path_stderr(stderr) => {
            return Err(not_found("path", None));
        }
        Err(fail) => {
            return Err(git_unavailable(
                "fuz_forge_repo_tree",
                "failed to read tree",
                &fail,
            ));
        }
    };
    let stdout = String::from_utf8_lossy(&stdout);
    Ok((parse_tree_records(&stdout), resolved_sha))
}

/// Build the `{sha, size, body}` blob response from the typed [`BlobBody`].
/// The blob union itself is single-sourced in [`fuz_forge_wire::output`].
fn blob_response(sha: &str, size: u64, body: BlobBody) -> RepoBlobOutput {
    RepoBlobOutput {
        sha: sha.to_owned(),
        size,
        body,
    }
}

/// Text/binary heuristic: a NUL in the first [`BLOB_BINARY_SNIFF_BYTES`]
/// classifies the blob as binary (mirrors `read.ts:looks_binary`).
fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(BLOB_BINARY_SNIFF_BYTES).any(|&b| b == 0)
}

/// Resolve `ref` with [`resolve_ref`] and the path under it to a blob SHA, read
/// its size, then its body (capped).
///
/// Argv guards live here, not in the handler — the twin of
/// `read.ts:read_blob`, which rejects an unsafe ref, an unsafe path, and the
/// empty path (the root tree is never a blob) before spawning.
pub async fn read_blob(
    git_path: &str,
    repo_path: &std::path::Path,
    ref_: &str,
    path: &str,
) -> Result<RepoBlobOutput, JsonrpcError> {
    if !is_safe_ref_name(ref_) {
        return Err(not_found("ref", None));
    }
    // The empty path is the root tree, valid for `tree` and never a blob. The
    // RPC handler's length bound refuses it earlier; the guard stays here so
    // the fn's contract matches its TS twin for every caller.
    if !is_safe_path(path) || path.is_empty() {
        return Err(not_found("path", None));
    }
    // --- resolve to object SHA ---
    let at = resolve_ref(
        git_path,
        repo_path,
        ref_,
        "fuz_forge_repo_blob: rev-parse",
        "failed to read blob",
    )
    .await?
    .ok_or_else(|| not_found("ref", None))?;
    // `<sha>:<path>` names the object directly via `git rev-parse`; do NOT
    // append a `^{blob}` peel suffix — git 2.47.x parses the trailing
    // `^{blob}` as part of the *path* (`<path>^{blob}`), turning a valid
    // blob into a 404 path-not-found. The object's type is asserted
    // separately below via `cat-file -t` so a tree (directory) path still
    // maps to `not_a_blob`.
    let resolve_spec = format!("{at}:{path}");
    let resolve_args: Vec<String> = vec!["rev-parse".into(), "--verify".into(), resolve_spec];
    // One source for the read-failure response reused at every step below.
    let blob_unavailable = || service_unavailable("failed to read blob");
    let resolved = match git_run(git_path, repo_path, resolve_args, 4096).await {
        Ok(stdout) => stdout,
        // Only a non-zero exit disambiguates missing sha vs missing path (by
        // re-resolving the sha alone); a spawn failure, cap overflow or timeout
        // is a transient read failure, matching `read.ts:read_blob`.
        Err(GitFail::Nonzero { .. }) => {
            return Err(blob_resolve_error(git_path, repo_path, &at).await);
        }
        Err(fail) => {
            return Err(git_unavailable(
                "fuz_forge_repo_blob: resolve",
                "failed to read blob",
                &fail,
            ));
        }
    };
    let sha = String::from_utf8_lossy(&resolved).trim().to_owned();
    if !is_full_sha(&sha) {
        return Err(blob_unavailable());
    }

    // --- assert the object is a blob ---
    // `<sha>:<dir>` resolves to a tree SHA; without this guard a directory
    // path would fail confusingly at the body fetch instead of as a 404 blob.
    let type_args: Vec<String> = vec!["cat-file".into(), "-t".into(), sha.clone()];
    let type_stdout = git_run(git_path, repo_path, type_args, 64)
        .await
        .map_err(|fail| {
            git_unavailable("fuz_forge_repo_blob: type", "failed to read blob", &fail)
        })?;
    let object_type = String::from_utf8_lossy(&type_stdout).trim().to_owned();
    if object_type != "blob" {
        return Err(not_found("blob", None));
    }

    // --- size ---
    let size_args: Vec<String> = vec!["cat-file".into(), "-s".into(), sha.clone()];
    let size_stdout = git_run(git_path, repo_path, size_args, 64)
        .await
        .map_err(|fail| {
            git_unavailable("fuz_forge_repo_blob: size", "failed to read blob", &fail)
        })?;
    let size: u64 = String::from_utf8_lossy(&size_stdout)
        .trim()
        .parse()
        .map_err(|_| blob_unavailable())?;

    // --- body (only when under the cap) ---
    if size > MAX_BLOB_BYTES as u64 {
        return Ok(blob_response(&sha, size, BlobBody::Truncated { size }));
    }
    let body_args: Vec<String> = vec!["cat-file".into(), "blob".into(), sha.clone()];
    let bytes = match git_run(git_path, repo_path, body_args, MAX_BLOB_BYTES).await {
        Ok(stdout) => stdout,
        Err(GitFail::TooLarge { .. }) => {
            return Ok(blob_response(&sha, size, BlobBody::Truncated { size }));
        }
        Err(fail) => {
            return Err(git_unavailable(
                "fuz_forge_repo_blob: body",
                "failed to read blob",
                &fail,
            ));
        }
    };
    let body = if looks_binary(&bytes) {
        BlobBody::Binary
    } else {
        BlobBody::Text {
            text: String::from_utf8_lossy(&bytes).to_string(),
        }
    };
    Ok(blob_response(&sha, size, body))
}

/// On a failed blob resolve, decide whether the commit or the `path` was the
/// miss: [`resolve_ref`] takes a full sha as it is, whether or not the repo has
/// it.
async fn blob_resolve_error(
    git_path: &str,
    repo_path: &std::path::Path,
    sha: &str,
) -> JsonrpcError {
    let args: Vec<String> = vec![
        "rev-parse".into(),
        "--verify".into(),
        format!("{sha}^{{commit}}"),
    ];
    // The probe's own failure falls back to the conservative `ref` bucket —
    // the caller maps both to 404 anyway (mirrors `read.ts:read_blob`) — except
    // a timeout, which says nothing about the ref: the transient failure.
    match git_run(git_path, repo_path, args, 4096).await {
        Ok(_) => not_found("path", None),
        Err(fail @ GitFail::TimedOut(_)) => git_unavailable(
            "fuz_forge_repo_blob: resolve ref",
            "failed to read blob",
            &fail,
        ),
        Err(_) => not_found("ref", None),
    }
}

#[cfg(test)]
mod tests;
