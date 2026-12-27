//! Unit coverage for the failure classifier and its caller mappings.
//!
//! The `#[tokio::test]`s here spawn a **real `git`** — they need `git` on
//! `PATH` (as does every cross-backend suite, where both backends spawn it)
//! and they write a throwaway bare repo under the system temp dir.
//! Everything else is a pure-function assertion.

use fuz_http::JsonrpcErrorCode;

use super::*;
use crate::parity::{field, parity_rows};

const READ_BOUNDS_FIXTURE: &str =
    include_str!("../../../../../src/test/fixtures/parity/git_read_bounds.json");
const GIT_ENV_FIXTURE: &str = include_str!("../../../../../src/test/fixtures/parity/git_env.json");

/// The `PATH` the real-subprocess cases hand the git spawns — the process
/// env's, falling back to [`DEFAULT_GIT_PATH`], exactly as the env seam
/// resolves it in production.
fn test_git_path() -> String {
    std::env::var("PATH").unwrap_or_else(|_| DEFAULT_GIT_PATH.to_owned())
}

/// Every bound this layer applies is declared twice, and each one is a
/// *wire* contract rather than an implementation detail: a smaller diff cap
/// on one backend answers `truncated: true` where the other returns the
/// patch, a smaller blob cap answers `{kind: "truncated"}` where the other
/// returns the bytes, and a narrower sniff window calls a blob binary where
/// the other calls it text. Asserted against
/// `src/test/fixtures/parity/git_read_bounds.json`, which the TS twin
/// (`src/test/server/git/read.test.ts` § read-layer bounds) reads too. The
/// page limits live with the handler that clamps them —
/// `handlers::repo_read`, whose own test reads the same fixture's other table.
#[test]
fn read_layer_bounds_match_the_ts_twin() {
    for row in parity_rows(READ_BOUNDS_FIXTURE, "byte_caps") {
        let declared = match field(&row, "name") {
            "MAX_LOG_BYTES" => MAX_LOG_BYTES,
            "MAX_COMMIT_META_BYTES" => MAX_COMMIT_META_BYTES,
            "MAX_DIFF_BYTES" => MAX_DIFF_BYTES,
            "MAX_REFS_BYTES" => MAX_REFS_BYTES,
            "MAX_TREE_BYTES" => MAX_TREE_BYTES,
            "MAX_BLOB_BYTES" => MAX_BLOB_BYTES,
            "BLOB_BINARY_SNIFF_BYTES" => BLOB_BINARY_SNIFF_BYTES,
            other => panic!("no such read-layer bound: {other}"),
        };
        assert_eq!(row["value"], declared, "{}", field(&row, "name"));
    }
    for row in parity_rows(READ_BOUNDS_FIXTURE, "timeouts_ms") {
        assert_eq!(field(&row, "name"), "GIT_READ_TIMEOUT_MS");
        assert_eq!(
            row["value"].as_u64().map(std::time::Duration::from_millis),
            Some(GIT_READ_TIMEOUT)
        );
    }
}

/// The env is a security surface — it keeps `/etc/gitconfig`, `~/.gitconfig`
/// and the server's own environment out of every `git` the forge runs — and it
/// is hand-written twice, so both halves are asserted against
/// `src/test/fixtures/parity/git_env.json`, which the TS twin's `git_env`
/// suite reads too. A shorter `DEFAULT_GIT_PATH` resolves `git` differently on
/// a host that starts the server without `PATH`.
#[test]
fn git_env_carries_the_injected_path_and_the_locked_down_keys() {
    for row in parity_rows(GIT_ENV_FIXTURE, "constants") {
        assert_eq!(field(&row, "name"), "DEFAULT_GIT_PATH");
        assert_eq!(field(&row, "value"), DEFAULT_GIT_PATH);
    }
    let env = git_env("/injected/bin");
    assert_eq!(env["PATH"], "/injected/bin", "PATH comes from the seam");
    // The exact key set the TS `git_env(deps)` builds — no server env leaks in.
    let mut keys: Vec<&str> = env.keys().map(String::as_str).collect();
    keys.sort_unstable();
    let expected: Vec<String> = parity_rows(GIT_ENV_FIXTURE, "keys")
        .iter()
        .map(|row| field(row, "name").to_owned())
        .collect();
    assert_eq!(keys, expected);
    for row in parity_rows(GIT_ENV_FIXTURE, "env") {
        let name = field(&row, "name");
        assert_eq!(env[name], field(&row, "value"), "{name}");
    }
}

/// `HOME` holds no file, so git and its HTTP client find no `~/.netrc`. Without
/// a `HOME`, the passwd entry of the server's user stands in for it.
#[test]
fn git_env_home_holds_no_file() {
    let env = git_env("/injected/bin");
    let home = env.get("HOME").expect("a HOME");
    let err = std::fs::metadata(std::path::Path::new(home).join(".netrc")).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::NotADirectory);
}

/// A throwaway `git init --bare` repo under the system temp dir, removed on
/// drop. The forge workspace deliberately doesn't dep `tempfile` (same
/// hand-rolled scratch-dir posture as `tests/signed_tool_install.rs`).
struct ScratchBareRepo(std::path::PathBuf);

impl ScratchBareRepo {
    fn create() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "fuz_forge_git_read_{}.git",
            fuz_sys::rand::random_hex_suffix()
        ));
        let status = std::process::Command::new("git")
            .args(["init", "--bare", "--quiet", "--initial-branch=main"])
            .arg(&dir)
            .status()
            .expect("spawn `git init --bare` (this test needs `git` on PATH)");
        // Construct the guard *before* asserting: `git init` can fail after
        // having created the dir, and a panic here would leak it into the
        // system temp dir on every run. `Drop` runs during the unwind.
        let repo = Self(dir);
        assert!(status.success(), "`git init --bare` failed");
        repo
    }

    fn path(&self) -> &std::path::Path {
        &self.0
    }

    /// Put one commit on `refs/heads/main` with git plumbing — an empty
    /// tree, `commit-tree`, `update-ref` — so a reader that needs the rev
    /// to *resolve* has something to walk. A bare repo has no work tree, so
    /// there is no `git commit` to reach for.
    ///
    /// Load-bearing for the `--author` cases: git resolves the rev before
    /// it compiles a header pattern, so on an empty repo an uncompilable
    /// pattern never reaches the compiler and the reader answers the
    /// empty page for the *ref*, not the pattern.
    fn seed_commit(&self) {
        self.commit("main", "seed", &[], &[]);
    }

    /// Commit a tree of exactly `files` as `message` over `parents`, and move
    /// `refs/heads/<branch>` to it. Returns the commit's sha.
    fn commit(
        &self,
        branch: &str,
        message: &str,
        files: &[(&str, &str)],
        parents: &[&str],
    ) -> String {
        let entries: Vec<String> = files
            .iter()
            .map(|(name, content)| {
                let blob = self.git_stdin(&["hash-object", "-w", "--stdin"], content);
                format!("100644 blob {blob}\t{name}\n")
            })
            .collect();
        let tree = self.git_stdin(&["mktree"], &entries.concat());
        let mut args = vec!["commit-tree", &tree];
        for parent in parents {
            args.extend(["-p", parent]);
        }
        let commit = self.git_stdin(&args, message);
        self.git(&["update-ref", &format!("refs/heads/{branch}"), &commit]);
        commit
    }

    /// Run git in the repo, apart from the host's config, and return its
    /// trimmed stdout.
    fn git(&self, args: &[&str]) -> String {
        self.git_stdin(args, "")
    }

    fn git_stdin(&self, args: &[&str], stdin: &str) -> String {
        use std::io::Write as _;
        let mut child = std::process::Command::new("git")
            .arg("-C")
            .arg(&self.0)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_AUTHOR_NAME", "Forge Test")
            .env("GIT_AUTHOR_EMAIL", "test@fuz.dev")
            .env("GIT_COMMITTER_NAME", "Forge Test")
            .env("GIT_COMMITTER_EMAIL", "test@fuz.dev")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("spawn git (this test needs `git` on PATH)");
        child
            .stdin
            .take()
            .expect("piped stdin")
            .write_all(stdin.as_bytes())
            .expect("write git's stdin");
        let out = child.wait_with_output().expect("wait for git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }
}

impl Drop for ScratchBareRepo {
    fn drop(&mut self) {
        drop(std::fs::remove_dir_all(&self.0));
    }
}

/// The classifier's contract: a spawn failure and a cap overflow are both
/// *transient read failures* (`-32007`/503), never the `-32603`/500 that
/// reads as a server bug. Matches `read.ts`, where both fold into
/// `subprocess_failed` / `output_too_large` and every handler maps those to
/// `service_unavailable`.
#[test]
fn spawn_failure_and_cap_overflow_map_to_service_unavailable() {
    let thrown = GitFail::Thrown("spawn git: No such file or directory".to_owned());
    let err = git_unavailable("test", "failed to read repo history", &thrown);
    assert_eq!(err.code, JsonrpcErrorCode::ServiceUnavailable);
    assert_eq!(err.message, "failed to read repo history");
    let too_large = git_unavailable(
        "test",
        "failed to read tree",
        &GitFail::TooLarge { stdout: vec![] },
    );
    assert_eq!(too_large.code, JsonrpcErrorCode::ServiceUnavailable);
    assert_eq!(too_large.message, "failed to read tree");
}

#[test]
fn fail_detail_mirrors_the_ts_rendering() {
    assert_eq!(fail_detail(&GitFail::Thrown("boom".to_owned())), "boom");
    assert_eq!(
        fail_detail(&GitFail::Nonzero {
            stderr: "fatal: nope".to_owned(),
            code: 128,
        }),
        "fatal: nope"
    );
    // Empty stderr falls back to the exit code (`read.ts:fail_detail`).
    assert_eq!(
        fail_detail(&GitFail::Nonzero {
            stderr: String::new(),
            code: 128,
        }),
        "exit code 128"
    );
}

/// git echoes the client's ref and path text into the stderr a failed read
/// logs, so the detail is one line with no control character.
#[test]
fn fail_detail_escapes_stderr() {
    assert_eq!(
        fail_detail(&GitFail::Nonzero {
            stderr: "fatal: \u{1b}[31mred\nerror: forged\n".to_owned(),
            code: 128,
        }),
        "fatal: \\u{1b}[31mred\\nerror: forged"
    );
    // a backslash of the text's own is doubled, so it can't pass for an escape
    assert_eq!(
        shown_git_text("fatal: a\\nb \"c\"\n"),
        "fatal: a\\\\nb \"c\""
    );
}

/// A long stderr is cut in the middle, so git's own cause, its last line,
/// survives.
#[test]
fn fail_detail_keeps_the_last_line_of_a_long_stderr() {
    let long = fail_detail(&GitFail::Nonzero {
        stderr: format!(
            "remote: {}\nfatal: the remote end hung up unexpectedly\n",
            "x".repeat(1_000_000)
        ),
        code: 128,
    });
    assert!(long.starts_with("remote: xxx"), "{long}");
    assert!(long.contains("xxx ... xxx"), "{long}");
    assert!(
        long.ends_with("xxx\\nfatal: the remote end hung up unexpectedly"),
        "{long}"
    );
}

/// The cut starts past [`MAX_SHOWN_GIT_TEXT`], leaves no more than it, and
/// splits no character.
#[test]
fn shown_git_text_is_cut_to_the_limit() {
    let fits = "x".repeat(MAX_SHOWN_GIT_TEXT);
    assert_eq!(shown_git_text(&fits), fits);
    let half = "x".repeat(2045);
    assert_eq!(
        shown_git_text(&"x".repeat(MAX_SHOWN_GIT_TEXT + 1)),
        format!("{half} ... {half}")
    );
    // `é` is two bytes, and each half's bound falls inside one.
    let half = "é".repeat(1022);
    assert_eq!(
        shown_git_text(&"é".repeat(MAX_SHOWN_GIT_TEXT)),
        format!("{half} ... {half}")
    );
}

/// Real subprocess against a real bare repo: an absent ref exits non-zero,
/// and its stderr is wording [`is_no_such_ref_stderr`] admits — the arm
/// every caller's `not_found` / empty-page / `None`-tip mapping keys off.
/// The repo has to be real for the stderr half to mean anything (pointed at
/// an arbitrary cwd, git can fail for unrelated reasons and the assertion
/// passes by accident).
///
/// This argv shape — `show-ref --verify --hash refs/heads/<absent>` — is the
/// default-branch tip's, and git answers it with `not a valid ref`, not the log
/// reader's `bad revision`.
#[tokio::test]
async fn git_run_classifies_a_real_nonzero_exit() {
    let repo = ScratchBareRepo::create();
    let fail = git_run(
        &test_git_path(),
        repo.path(),
        vec![
            "show-ref".to_owned(),
            "--verify".to_owned(),
            "--hash".to_owned(),
            "refs/heads/fuz-forge-no-such-ref-xyz".to_owned(),
        ],
        4096,
    )
    .await
    .unwrap_err();
    let GitFail::Nonzero { code, stderr } = fail else {
        panic!("expected a non-zero exit, got {fail:?}");
    };
    assert_ne!(code, 0);
    assert!(
        is_no_such_ref_stderr(&stderr),
        "the classifier must admit git's real wording: {stderr:?}"
    );
}

/// A ref that git finds nothing for is [`read_log`]'s documented **empty
/// page**, not a 503. Real subprocess against an empty bare repo — the shape a client hits on
/// a never-pushed repo.
#[tokio::test]
async fn read_log_maps_an_absent_ref_to_the_empty_page() {
    let repo = ScratchBareRepo::create();
    let page = read_log(
        &test_git_path(),
        repo.path(),
        "main",
        None,
        10,
        &LogFilters::default(),
    )
    .await
    .expect("an absent ref is the empty page, never an error");
    assert!(
        page.commits.is_empty() && page.next_cursor.is_none(),
        "expected the empty page, got {page:?}"
    );
}

/// The other caller mapping: `show-ref --verify refs/heads/<absent>`'s
/// `not a valid ref` is the `null` tip
/// [`read_default_branch_tip`] documents (and `fuz_forge_repo_resync`
/// writes), not a 503 that would leave a stale `head_sha` in place.
#[tokio::test]
async fn read_default_branch_tip_is_none_on_an_empty_repo() {
    let repo = ScratchBareRepo::create();
    let tip = read_default_branch_tip(&test_git_path(), repo.path(), "main", GIT_READ_TIMEOUT)
        .await
        .expect("an absent default branch is `None`, never a 503");
    assert_eq!(tip, None);
}

/// Real subprocess against a real repo with real history: an `--author`
/// pattern git's regex compiler refuses is `-32602` with the fixed message,
/// not the 503 an unclassified stderr produces and not the empty page a
/// forged ref-miss vocabulary would produce.
///
/// The pattern is the adversarial one on purpose. git echoes it into the
/// stderr the classifiers read, so `bad revision [` yields
/// `fatal: header, 'bad revision [': ...` — which [`is_no_such_ref_stderr`]
/// *also* matches. This case is therefore the pin on the classifier
/// **order** in [`read_log`], which no predicate test can express: with
/// the arms swapped the call returns `Ok(vec![])` and this fails. The
/// assertion below on the raw stderr proves the collision is live rather
/// than hypothetical. Twin: `read.test.ts`'s injected-stderr case, and the
/// `repo_read_shapes` cross case that drives the same pattern over both
/// wires.
#[tokio::test]
async fn read_log_refuses_an_uncompilable_author_pattern() {
    let repo = ScratchBareRepo::create();
    // git resolves the rev before compiling the pattern, so the repo needs
    // a reachable `main` or the pattern is never reached at all.
    repo.seed_commit();
    let git_path = test_git_path();
    // The collision is real: git's own stderr for this pattern satisfies
    // the ref-miss predicate as well as the pattern one.
    let raw = git_run(
        &git_path,
        repo.path(),
        vec![
            "log".to_owned(),
            "-n".to_owned(),
            "5".to_owned(),
            "--author=bad revision [".to_owned(),
            "main".to_owned(),
            "--".to_owned(),
        ],
        4096,
    )
    .await
    .unwrap_err();
    let GitFail::Nonzero { stderr, .. } = raw else {
        panic!("expected a non-zero exit, got {raw:?}");
    };
    assert!(is_invalid_pattern_stderr(&stderr), "{stderr:?}");
    assert!(
        is_no_such_ref_stderr(&stderr),
        "the echoed pattern forges a ref miss, which is why order matters: {stderr:?}"
    );

    let err = read_log(
        &git_path,
        repo.path(),
        "main",
        None,
        10,
        &LogFilters {
            author: Some("bad revision ["),
            ..LogFilters::default()
        },
    )
    .await
    .expect_err("an uncompilable author pattern is a refusal, never the empty page");
    assert_eq!(err.code, JsonrpcErrorCode::InvalidParams);
    assert_eq!(err.message, INVALID_AUTHOR_PATTERN_MESSAGE);
}

/// Real subprocess: `git --version` writes ~20 bytes, so a 1-byte cap
/// trips `PayloadTooLarge` — which must classify as `TooLarge` (the arm the
/// diff / blob-body callers degrade to `truncated`), not `Thrown`.
#[tokio::test]
async fn git_run_classifies_a_real_cap_overflow() {
    let fail = git_run(
        &test_git_path(),
        std::path::Path::new("."),
        vec!["--version".to_owned()],
        1,
    )
    .await
    .unwrap_err();
    assert!(
        matches!(&fail, GitFail::TooLarge { stdout } if stdout == b"g"),
        "expected TooLarge, got {fail:?}"
    );
}

/// A run past its limit classifies as `TimedOut`, whose log detail names the
/// limit and whose wire answer is the 503 a spawn failure gets. The alias's
/// shell is git's child, so this also crosses the real `git` process group.
#[tokio::test]
async fn git_run_classifies_a_timeout() {
    let fail = git_run_within(
        &test_git_path(),
        std::path::Path::new("."),
        vec![
            "-c".to_owned(),
            "alias.hang=!sleep 300".to_owned(),
            "hang".to_owned(),
        ],
        1024,
        std::time::Duration::from_millis(500),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(fail, GitFail::TimedOut(_)),
        "expected TimedOut, got {fail:?}"
    );
    assert_eq!(fail_detail(&fail), "subprocess timed out after 500ms");
    let error = git_unavailable("test", "failed to read repo history", &fail);
    assert_eq!(error.code, JsonrpcErrorCode::ServiceUnavailable);
}

/// A replace ref changes nothing the viewer answers: a commit, a log and a
/// blob are the ones a clone would show.
#[tokio::test]
async fn a_replace_ref_changes_nothing_the_viewer_answers() {
    let repo = ScratchBareRepo::create();
    let base = repo.commit("main", "base", &[("f", "good\n")], &[]);
    let harmless = repo.commit(
        "main",
        "harmless",
        &[("f", "good\n"), ("g", "other\n")],
        &[&base],
    );
    let real = repo.commit("main", "real change", &[("f", "changed\n")], &[&harmless]);
    repo.git(&["update-ref", &format!("refs/replace/{real}"), &harmless]);

    let (commit, diff) = read_commit(&test_git_path(), repo.path(), &real)
        .await
        .expect("the commit reads");
    assert_eq!(commit.subject, "real change");
    assert!(diff.text.contains("+changed"), "{}", diff.text);

    let log = read_log(
        &test_git_path(),
        repo.path(),
        "main",
        None,
        10,
        &LogFilters::default(),
    )
    .await
    .expect("the log reads");
    let subjects: Vec<&str> = log.commits.iter().map(|c| c.subject.as_str()).collect();
    assert_eq!(subjects, ["real change", "harmless", "base"]);
}

/// The author filter matches the author a commit records, which is the one the
/// page shows, whatever a `.mailmap` on the default branch says.
#[tokio::test]
async fn the_author_filter_reads_past_a_mailmap() {
    let repo = ScratchBareRepo::create();
    let first = repo.commit("main", "first", &[("f", "1")], &[]);
    repo.commit(
        "main",
        "add a mailmap",
        &[(".mailmap", "Someone Else <else@fuz.dev> <test@fuz.dev>\n")],
        &[&first],
    );
    for (author, expected) in [
        ("test@fuz.dev", vec!["add a mailmap", "first"]),
        ("else@fuz.dev", vec![]),
    ] {
        let filters = LogFilters {
            author: Some(author),
            ..LogFilters::default()
        };
        let log = read_log(&test_git_path(), repo.path(), "main", None, 10, &filters)
            .await
            .expect("the log reads");
        let subjects: Vec<&str> = log.commits.iter().map(|c| c.subject.as_str()).collect();
        assert_eq!(subjects, expected, "{author}");
    }
}

/// The log has every commit, whatever control characters one holds, and a page
/// is of the size asked for.
#[tokio::test]
async fn the_log_has_a_commit_that_holds_control_characters() {
    let repo = ScratchBareRepo::create();
    let first = repo.commit("main", "first", &[("f", "1")], &[]);
    let second = repo.commit("main", "a\u{1e}b", &[("f", "2")], &[&first]);
    let tree = repo.git(&["rev-parse", "main:"]);
    let author = "x\u{1e}y <x@fuz.dev> 1700000000 +0000";
    let third = repo.git_stdin(
        &["hash-object", "-t", "commit", "-w", "--stdin"],
        &format!(
            "tree {tree}\nparent {second}\nauthor {author}\ncommitter {author}\n\nan author\n"
        ),
    );
    repo.git(&["update-ref", "refs/heads/main", &third]);

    let filters = LogFilters::default();
    let log = read_log(&test_git_path(), repo.path(), "main", None, 10, &filters)
        .await
        .expect("the log reads");
    let shas: Vec<&str> = log.commits.iter().map(|c| c.sha.as_str()).collect();
    assert_eq!(shas, [&third, &second, &first]);
    assert_eq!(log.commits[0].author_name, "x\u{1e}y");
    assert_eq!(log.commits[1].subject, "a\u{1e}b");

    let page = read_log(&test_git_path(), repo.path(), "main", None, 2, &filters)
        .await
        .expect("the page reads");
    assert_eq!(page.commits.len(), 2);
}

/// A `ref` is a branch before a tag, unless it is a sha or a full name.
#[tokio::test]
async fn a_ref_is_a_branch_before_a_tag() {
    let repo = ScratchBareRepo::create();
    let older = repo.commit("main", "older", &[("f", "older\n")], &[]);
    let newer = repo.commit("main", "newer", &[("f", "newer\n")], &[&older]);
    let sha_named = format!("refs/heads/{older}");
    // no sha has this many digits here
    let digits = "a1".repeat(32);
    let digits_branch = format!("refs/heads/{digits}");
    let digits_tag = format!("refs/tags/{digits}");
    for (name, sha) in [
        ("refs/heads/both", &newer),
        ("refs/tags/both", &older),
        ("refs/tags/only-a-tag", &older),
        ("refs/heads/feat/é!", &newer),
        ("refs/tags/feat/é!", &older),
        // a branch named as the repo's `HEAD`, and a ref the refs page doesn't list
        ("refs/heads/HEAD", &older),
        ("refs/tags/unlisted", &older),
        ("refs/unlisted", &newer),
        // git would find this one for `refs/heads/only-a-tag`
        ("refs/tags/refs/heads/only-a-tag", &newer),
        // branches named as another ref's full name or as a commit's sha
        ("refs/heads/refs/tags/both", &newer),
        (&sha_named, &newer),
        (&digits_branch, &newer),
        (&digits_tag, &older),
    ] {
        repo.git(&["update-ref", name, sha]);
    }

    let git_path = test_git_path();
    let upper = older.to_uppercase();
    for (ref_, sha) in [
        ("both", &newer),
        ("feat/é!", &newer),
        ("refs/heads/both", &newer),
        ("refs/tags/both", &older),
        ("only-a-tag", &older),
        ("tags/both", &older),
        ("HEAD", &newer),
        ("refs/heads/HEAD", &older),
        ("unlisted", &older),
        ("refs/unlisted", &newer),
        (older.as_str(), &older),
        (upper.as_str(), &older),
        (&older[..12], &older),
        (digits.as_str(), &newer),
    ] {
        let filters = LogFilters::default();
        let log = read_log(&git_path, repo.path(), ref_, None, 10, &filters)
            .await
            .expect("the log reads");
        assert_eq!(&log.commits[0].sha, sha, "the log of {ref_}");

        let (_, resolved_sha) = read_tree(&git_path, repo.path(), ref_, "")
            .await
            .expect("the tree reads");
        assert_eq!(&resolved_sha, sha, "the tree of {ref_}");

        let blob = read_blob(&git_path, repo.path(), ref_, "f")
            .await
            .expect("the blob reads");
        let expected = if *sha == newer { "newer\n" } else { "older\n" };
        assert!(
            matches!(&blob.body, BlobBody::Text { text } if text == expected),
            "the blob at {ref_}"
        );
    }
}

/// A `ref` the repo has none of is an empty log, and a missing ref to a tree or
/// a blob.
#[tokio::test]
async fn an_absent_ref_is_an_empty_log_and_a_missing_ref() {
    let repo = ScratchBareRepo::create();
    repo.commit("main", "only", &[("f", "1")], &[]);
    let git_path = test_git_path();
    let missing = |what: &str| not_found(what, None).message;
    // a bare repo holds a file by the second name
    for ref_ in ["nope", "description"] {
        let filters = LogFilters::default();
        let log = read_log(&git_path, repo.path(), ref_, None, 10, &filters)
            .await
            .expect("an empty page");
        assert!(log.commits.is_empty(), "{ref_}");
        let tree = read_tree(&git_path, repo.path(), ref_, "").await;
        assert_eq!(tree.unwrap_err().message, missing("ref"), "{ref_}");
        let blob = read_blob(&git_path, repo.path(), ref_, "f").await;
        assert_eq!(blob.unwrap_err().message, missing("ref"), "{ref_}");
    }
    let blob = read_blob(&git_path, repo.path(), "main", "nope").await;
    assert_eq!(blob.unwrap_err().message, missing("path"));
}

/// A ref by its full name is that ref alone, whatever a tag is named.
#[tokio::test]
async fn a_full_ref_name_is_that_ref_alone() {
    let repo = ScratchBareRepo::create();
    let sha = repo.commit("main", "only", &[("f", "1")], &[]);
    // git would find this one for `refs/heads/gone`
    repo.git(&["update-ref", "refs/tags/refs/heads/gone", &sha]);
    let git_path = test_git_path();
    let missing = not_found("ref", None).message;

    let tip = read_default_branch_tip(&git_path, repo.path(), "gone", GIT_READ_TIMEOUT)
        .await
        .expect("the tip reads");
    assert_eq!(tip, None);
    let ref_ = "refs/heads/gone";
    let filters = LogFilters::default();
    let log = read_log(&git_path, repo.path(), ref_, None, 10, &filters)
        .await
        .expect("an empty page");
    assert!(log.commits.is_empty(), "{log:?}");
    let tree = read_tree(&git_path, repo.path(), ref_, "").await;
    assert_eq!(tree.unwrap_err().message, missing);
    let blob = read_blob(&git_path, repo.path(), ref_, "f").await;
    assert_eq!(blob.unwrap_err().message, missing);

    let main = read_default_branch_tip(&git_path, repo.path(), "main", GIT_READ_TIMEOUT)
        .await
        .expect("the tip reads");
    assert_eq!(main.as_deref(), Some(sha.as_str()));
}

/// A leading byte-order mark is kept in a subject, a branch name and a text.
#[tokio::test]
async fn a_leading_byte_order_mark_is_kept() {
    let repo = ScratchBareRepo::create();
    let sha = repo.commit(
        "\u{feff}b",
        "\u{feff}subject",
        &[("f", "\u{feff}text\n")],
        &[],
    );
    let git_path = test_git_path();
    let (commit, _) = read_commit(&git_path, repo.path(), &sha)
        .await
        .expect("the commit reads");
    assert_eq!(commit.subject, "\u{feff}subject");
    let filters = LogFilters::default();
    let log = read_log(&git_path, repo.path(), "\u{feff}b", None, 10, &filters)
        .await
        .expect("the log reads");
    assert_eq!(log.commits[0].subject, "\u{feff}subject");
    let refs = read_refs(&git_path, repo.path())
        .await
        .expect("the refs read");
    assert_eq!(refs[0].name, "refs/heads/\u{feff}b");
    let blob = read_blob(&git_path, repo.path(), "\u{feff}b", "f")
        .await
        .expect("the blob reads");
    assert!(
        matches!(&blob.body, BlobBody::Text { text } if text == "\u{feff}text\n"),
        "{blob:?}"
    );
}

/// A log page over [`MAX_LOG_BYTES`] is cut to commits that fit, and a commit
/// over it alone keeps its sha and date.
#[tokio::test]
async fn an_oversized_log_page_is_cut() {
    let repo = ScratchBareRepo::create();
    let mut shas: Vec<String> = Vec::new();
    for length in [
        300_000, 300_000, 1_200_000, 300_000, 300_000, 300_000, 300_000,
    ] {
        let parents: Vec<&str> = shas.first().map(String::as_str).into_iter().collect();
        let sha = repo.commit("main", &"s".repeat(length), &[], &parents);
        shas.insert(0, sha);
    }
    for limit in [1, 2, 6, 7, 50] {
        let mut read: Vec<String> = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let page = read_log(
                &test_git_path(),
                repo.path(),
                "main",
                cursor.as_deref(),
                limit,
                &LogFilters::default(),
            )
            .await
            .expect("the page reads");
            assert!(
                (1..=limit).contains(&page.commits.len()),
                "pages of {limit}"
            );
            for commit in page.commits {
                let is_large = commit.sha == shas[4];
                assert_eq!(commit.subject.len(), if is_large { 0 } else { 300_000 });
                assert_eq!(commit.author_name.is_empty(), is_large);
                assert!(!commit.author_date.is_empty());
                read.push(commit.sha);
            }
            assert!(read.len() <= shas.len(), "pages of {limit} repeat");
            cursor = page.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        assert_eq!(read, shas, "pages of {limit}");
    }

    let filters = LogFilters::default();
    let first = read_log(&test_git_path(), repo.path(), "main", None, 6, &filters)
        .await
        .expect("the page reads");
    assert_eq!(first.commits.len(), 3, "every commit that fits");
}
