//! The repo RPCs and the push callback over a booted `fuz_forge_server` router,
//! a real database, and a real repo on disk whose refs the test moves with git
//! plumbing.
//!
//! The races hold a competing write of the repo's cell uncommitted until the
//! request waits on its row, and commit it then (`fuz_testing::race!`), which
//! needs PostgreSQL's locks. The TS twin of those is
//! `src/test/server/routes/repo_secret_rotation.db.test.ts`.
//!
//! Requires `git` on `PATH`.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup"
)]

use std::path::PathBuf;

use crate::common::files::forge_cookie;
use crate::common::{bare_db, bare_postgres_db, boot_forge, forge_env};
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use fuz_auth::RateLimiterMode;
use fuz_testing::{
    TestDir, execute_sql, grant_role, query_scalar, response_json, rpc_request, seed_account_actor,
};
use serde_json::{Value, json};

/// A booted forge holding one repo whose default branch is `main`.
struct BootedRepo {
    pool: fuz_testing::TestDb,
    router: fuz_http::GatedRouter,
    cookie: String,
    id: uuid::Uuid,
    path: PathBuf,
    _scratch: TestDir,
}

impl BootedRepo {
    async fn create() -> Self {
        Self::create_on(bare_db().await).await
    }

    async fn create_on(pool: fuz_testing::TestDb) -> Self {
        let scratch = TestDir::new("fuz_forge_repo_rpc");
        let (router, _app) = boot_forge(
            &forge_env(&pool, scratch.path()),
            RateLimiterMode::DisabledForTesting,
        )
        .await;
        // a session, since a rotation refuses an API token
        let (account_id, actor_id) = seed_account_actor(&pool, "repo_admin").await;
        grant_role(&pool, actor_id, fuz_auth::ROLE_ADMIN).await;
        let cookie = forge_cookie(&pool, account_id).await;
        let repos = scratch.path().join("repos");
        let mut booted = Self {
            pool,
            router,
            cookie,
            id: uuid::Uuid::nil(),
            path: PathBuf::new(),
            _scratch: scratch,
        };
        let created = booted
            .rpc("fuz_forge_repo_create", json!({"slug": "fuzdev/a_repo"}))
            .await;
        booted.id = created["repo"]["id"]
            .as_str()
            .and_then(|id| id.parse().ok())
            .expect("a repo id");
        booted.path = repos.join(format!("{}.git", booted.id));
        booted
    }

    /// The result of one RPC, called as the admin.
    async fn rpc(&self, method: &str, params: Value) -> Value {
        let mut envelope = self.rpc_envelope(method, params).await;
        assert!(envelope.get("result").is_some(), "{method}: {envelope}");
        envelope["result"].take()
    }

    /// The whole answer to one RPC, called as the admin.
    async fn rpc_envelope(&self, method: &str, params: Value) -> Value {
        let request = rpc_request(&[(header::COOKIE, &self.cookie)], method, &params);
        let response = self
            .router
            .send_for_testing(request, fuz_http::TEST_PEER)
            .await;
        response_json(response).await.1
    }

    /// Run git in the repo, apart from the host's config, and return its
    /// trimmed stdout.
    fn git(&self, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(&self.path)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_AUTHOR_NAME", "Forge Test")
            .env("GIT_AUTHOR_EMAIL", "test@fuz.dev")
            .env("GIT_COMMITTER_NAME", "Forge Test")
            .env("GIT_COMMITTER_EMAIL", "test@fuz.dev")
            .output()
            .expect("spawn git (this test needs `git` on PATH)");
        assert!(out.status.success(), "git {args:?} failed: {out:?}");
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    /// Commit the empty tree as `message` over `parents`, under no ref.
    fn commit(&self, message: &str, parents: &[&str]) -> String {
        let tree = self.git(&["hash-object", "-w", "-t", "tree", "/dev/null"]);
        let mut args = vec!["commit-tree", &tree, "-m", message];
        for parent in parents {
            args.extend(["-p", parent]);
        }
        self.git(&args)
    }
}

impl BootedRepo {
    /// The plaintext of the hook secret, as the installed `post-receive` embeds it.
    fn hook_secret(&self) -> String {
        std::fs::read_to_string(self.path.join("hooks/post-receive"))
            .expect("read the hook")
            .lines()
            .find_map(|line| line.strip_prefix("FUZ_FORGE_HOOK_SECRET = '"))
            .and_then(|rest| rest.strip_suffix('\''))
            .expect("the hook embeds its secret")
            .to_owned()
    }

    /// The cell's `data`.
    async fn data(&self) -> Value {
        let text: String = query_scalar(
            &self.pool,
            "SELECT data::text FROM cell WHERE id = $1",
            &[&self.id],
        )
        .await;
        serde_json::from_str(&text).expect("the data parses")
    }

    /// The post-receive callback of a push of `NEW_SHA` to `main`.
    async fn push_callback(&self, secret: &str) -> StatusCode {
        let body = json!({
            "repo_id": self.id.to_string(),
            "updates": [{"old": NEW_SHA, "new": NEW_SHA, "ref": "refs/heads/main"}],
            "pushed_by": null,
            "push_username": null,
        });
        let request = Request::post("/internal/repo-receive-callback")
            .header(header::CONTENT_TYPE, "application/json")
            .header("X-FuzForge-Repo-Secret", secret)
            .body(Body::from(body.to_string()))
            .expect("a request");
        self.router
            .send_for_testing(request, fuz_http::TEST_PEER)
            .await
            .status()
    }
}

const NEW_SHA: &str = "1111111111111111111111111111111111111111";

/// A digest no installed hook's secret has.
const ROTATED: &str = "2222222222222222222222222222222222222222222222222222222222222222";

/// Merge `$2` into the data of the cell `$1`, as a write that landed first.
const MERGE_SQL: &str = "UPDATE cell SET data = data || $2::text::jsonb WHERE id = $1";

/// A push callback that waited on a rotation is refused: the rotated digest
/// stands, and the old secret stays refused.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "postgres-only: waits on an uncommitted rotation"]
async fn a_push_callback_across_a_rotation_is_refused() {
    let repo = BootedRepo::create_on(bare_postgres_db().await).await;
    let secret = repo.hook_secret();
    let before = repo.data().await;
    let rotation = json!({ "hook_secret_hash": ROTATED }).to_string();
    let (played, status, waited) = fuz_testing::race!(
        repo.pool.pool(),
        first: |tx| async { tx.execute(MERGE_SQL, &[&repo.id, &rotation]).await },
        second: repo.push_callback(&secret).await
    );
    played.expect("the rotation");
    assert!(waited, "the callback waited on the rotation");
    let after = repo.data().await;
    assert_eq!(after["hook_secret_hash"], ROTATED);
    assert_eq!(after["head_sha"], before["head_sha"]);
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(repo.push_callback(&secret).await, StatusCode::UNAUTHORIZED);
}

/// A push callback keeps what another write put beside the push's own fields.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "postgres-only: waits on an uncommitted write"]
async fn a_push_callback_keeps_a_competing_write() {
    let repo = BootedRepo::create_on(bare_postgres_db().await).await;
    let secret = repo.hook_secret();
    let patch = json!({ "another_key": 1 }).to_string();
    let (played, status, _) = fuz_testing::race!(
        repo.pool.pool(),
        first: |tx| async { tx.execute(MERGE_SQL, &[&repo.id, &patch]).await },
        second: repo.push_callback(&secret).await
    );
    played.expect("the competing write");
    assert_eq!(status, StatusCode::OK);
    let after = repo.data().await;
    assert_eq!(after["head_sha"], NEW_SHA);
    assert_eq!(after["another_key"], 1);
}

/// A resync keeps the secret of a rotation it waited on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "postgres-only: waits on an uncommitted rotation"]
async fn a_resync_across_a_rotation_keeps_the_new_secret() {
    let repo = BootedRepo::create_on(bare_postgres_db().await).await;
    let tip = repo.commit("tip", &[]);
    repo.git(&["update-ref", "refs/heads/main", &tip]);
    let rotation = json!({ "hook_secret_hash": ROTATED }).to_string();
    let (played, resynced, _) = fuz_testing::race!(
        repo.pool.pool(),
        first: |tx| async { tx.execute(MERGE_SQL, &[&repo.id, &rotation]).await },
        second: repo.rpc("fuz_forge_repo_resync", json!({"id": repo.id.to_string()})).await
    );
    played.expect("the rotation");
    assert_eq!(resynced["head_sha"], tip);
    let after = repo.data().await;
    assert_eq!(after["hook_secret_hash"], ROTATED);
    assert_eq!(after["head_sha"], tip);
}

/// A resync gives up on a git that hangs before a push's callback, which waits
/// on it for the cell's row, does: the hook gives its callback 5 s.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_resync_gives_up_on_git_before_a_push_does() {
    let repo = BootedRepo::create().await;
    // git blocks on opening a ref that is a pipe nobody writes to
    let status = std::process::Command::new("mkfifo")
        .arg(repo.path.join("refs/heads/main"))
        .status()
        .expect("spawn mkfifo");
    assert!(status.success());
    let started = std::time::Instant::now();
    let envelope = repo
        .rpc_envelope("fuz_forge_repo_resync", json!({"id": repo.id.to_string()}))
        .await;
    assert_eq!(
        envelope["error"]["message"],
        "failed to read default-branch tip"
    );
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
}

/// A rotation keeps the push it waited on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "postgres-only: waits on an uncommitted push"]
async fn a_rotation_across_a_push_keeps_the_push() {
    let repo = BootedRepo::create_on(bare_postgres_db().await).await;
    let before = repo.data().await;
    let push = json!({ "head_sha": NEW_SHA }).to_string();
    let (played, _, _) = fuz_testing::race!(
        repo.pool.pool(),
        first: |tx| async { tx.execute(MERGE_SQL, &[&repo.id, &push]).await },
        second: repo.rpc("fuz_forge_repo_rotate_secret", json!({"id": repo.id.to_string()})).await
    );
    played.expect("the push");
    let after = repo.data().await;
    assert_eq!(after["head_sha"], NEW_SHA);
    assert_ne!(after["hook_secret_hash"], before["hook_secret_hash"]);
}

/// An omitted `ref` is the default branch, whatever else in the repo has its
/// name. Twin of the case in
/// `src/test/server/routes/fuz_forge_repo_log_rpc.db.test.ts`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_log_without_a_ref_is_of_the_default_branch() {
    let repo = BootedRepo::create().await;
    let older = repo.commit("older", &[]);
    let tip = repo.commit("tip", &[&older]);
    repo.git(&["update-ref", "refs/heads/main", &tip]);
    execute_sql(
        &repo.pool,
        "UPDATE cell SET data = data || jsonb_build_object('head_sha', $1::text) WHERE id = $2",
        &[&tip, &repo.id],
    )
    .await;

    for other in ["refs/tags/main", "refs/main"] {
        repo.git(&["update-ref", other, &older]);
        let log = repo
            .rpc("fuz_forge_repo_log", json!({"id": repo.id.to_string()}))
            .await;
        let subjects: Vec<&str> = log["commits"]
            .as_array()
            .expect("commits")
            .iter()
            .filter_map(|c| c["subject"].as_str())
            .collect();
        assert_eq!(subjects, ["tip", "older"], "{other}");
        assert_eq!(
            log["ref"], "main",
            "the answer names the branch as the cell does"
        );
        repo.git(&["update-ref", "-d", other]);
    }
    // nor does one stand in for it when the branch is gone
    repo.git(&["update-ref", "refs/tags/main", &older]);
    repo.git(&["update-ref", "-d", "refs/heads/main"]);
    let log = repo
        .rpc("fuz_forge_repo_log", json!({"id": repo.id.to_string()}))
        .await;
    assert_eq!(log["commits"], json!([]));
}

/// A log without a `ref` finds a default branch of the longest name. Its TS twin
/// is beside that one's.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_log_without_a_ref_finds_the_longest_branch_name() {
    let repo = BootedRepo::create().await;
    // a file name holds at most 255 bytes, so the name has a slash
    let branch = format!("{}/{}", "b".repeat(100), "c".repeat(154));
    let tip = repo.commit("tip", &[]);
    repo.git(&["update-ref", &format!("refs/heads/{branch}"), &tip]);
    execute_sql(
        &repo.pool,
        "UPDATE cell SET data = data || jsonb_build_object('head_sha', $1::text, 'default_branch', $2::text)
         WHERE id = $3",
        &[&tip, &branch, &repo.id],
    )
    .await;
    let log = repo
        .rpc("fuz_forge_repo_log", json!({"id": repo.id.to_string()}))
        .await;
    assert_eq!(log["commits"][0]["sha"], tip);
}

/// A pushed branch has its commits while the default branch has none. Twin of
/// the case in `src/test/server/routes/fuz_forge_repo_log_rpc.db.test.ts`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pushed_branch_has_its_commits_while_the_default_branch_has_none() {
    let repo = BootedRepo::create().await;
    assert_eq!(repo.data().await["head_sha"], Value::Null);
    let read_page = async |params: Value| {
        let mut params = params;
        params["id"] = json!(repo.id.to_string());
        let page = repo.rpc("fuz_forge_repo_log", params).await;
        let subjects: Vec<Value> = page["commits"]
            .as_array()
            .expect("commits")
            .iter()
            .map(|c| c["subject"].clone())
            .collect();
        (subjects, page["next_cursor"].clone(), page["ref"].clone())
    };

    // nothing is pushed yet
    assert_eq!(
        read_page(json!({"ref": "feature"})).await,
        (vec![], Value::Null, json!("feature"))
    );

    let older = repo.commit("older", &[]);
    let tip = repo.commit("tip", &[&older]);
    repo.git(&["update-ref", "refs/heads/feature", &tip]);
    let (subjects, cursor, ref_name) = read_page(json!({"ref": "feature", "limit": 1})).await;
    assert_eq!((subjects, ref_name), (vec![json!("tip")], json!("feature")));
    assert!(cursor.is_string(), "{cursor}");
    assert_eq!(
        read_page(json!({"ref": "feature", "limit": 1, "cursor": cursor})).await,
        (vec![json!("older")], Value::Null, json!("feature"))
    );
    for (params, ref_name) in [
        (json!({}), "main"),
        (json!({"ref": "main"}), "main"),
        (json!({"ref": "HEAD"}), "HEAD"),
        (json!({"ref": "absent"}), "absent"),
    ] {
        assert_eq!(
            read_page(params).await,
            (vec![], Value::Null, json!(ref_name)),
            "{ref_name}"
        );
    }
}

/// Pages have every commit of a history with merges, whatever moves in between,
/// until git collects the history they began with. Twin of the case in
/// `src/test/server/routes/fuz_forge_repo_log_rpc.db.test.ts`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn log_pages_have_every_commit() {
    let repo = BootedRepo::create().await;
    let base = repo.commit("base", &[]);
    let side = repo.commit("on the side", &[&base]);
    let main = repo.commit("on main", &[&base]);
    let merge = repo.commit("merge", &[&main, &side]);
    let set_main = |sha: &str| repo.git(&["update-ref", "refs/heads/main", sha]);
    set_main(&merge);
    execute_sql(
        &repo.pool,
        "UPDATE cell SET data = data || jsonb_build_object('head_sha', $1::text) WHERE id = $2",
        &[&merge, &repo.id],
    )
    .await;
    let history = repo.git(&["log", "--format=%H", "main"]);
    let history: Vec<&str> = history.lines().collect();
    assert_eq!(history.len(), 4);

    for (limit, rewind) in [(1, false), (2, false), (3, false), (4, false), (1, true)] {
        let mut read: Vec<String> = Vec::new();
        let mut cursor = Value::Null;
        loop {
            let mut params = json!({"id": repo.id.to_string(), "limit": limit});
            if !cursor.is_null() {
                params["cursor"] = cursor;
            }
            let page = repo.rpc("fuz_forge_repo_log", params).await;
            let commits = page["commits"].as_array().expect("commits");
            read.extend(
                commits
                    .iter()
                    .filter_map(|c| c["sha"].as_str())
                    .map(str::to_owned),
            );
            assert!(read.len() <= history.len(), "pages of {limit}: {read:?}");
            if rewind {
                // a force push, as the pages see one
                set_main(&base);
            }
            cursor = page["next_cursor"].clone();
            if cursor.is_null() {
                break;
            }
        }
        assert_eq!(read, history, "pages of {limit}");
    }

    // git collects what no ref holds
    set_main(&merge);
    let id = repo.id.to_string();
    let first = repo
        .rpc("fuz_forge_repo_log", json!({"id": id, "limit": 1}))
        .await;
    set_main(&base);
    repo.git(&["gc", "--prune=now", "--quiet"]);
    let cursor = &first["next_cursor"];
    let page = repo
        .rpc(
            "fuz_forge_repo_log",
            json!({"id": id, "limit": 1, "cursor": cursor}),
        )
        .await;
    assert_eq!(page["commits"], json!([]));
    assert_eq!(page["next_cursor"], Value::Null);
}
