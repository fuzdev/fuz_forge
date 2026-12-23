//! The repo RPCs over a booted `fuz_forge_server` router, a real database, and
//! a real repo on disk whose refs the test moves with git plumbing.
//!
//! Requires `git` on `PATH`.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup"
)]

use std::path::PathBuf;

use crate::common::{bare_db, boot_forge, forge_env, seed_admin_token};
use axum::http::header;
use fuz_auth::RateLimiterMode;
use fuz_testing::{TestDir, execute_sql, response_json, rpc_request};
use serde_json::{Value, json};

/// A booted forge holding one repo whose default branch is `main`.
struct BootedRepo {
    pool: fuz_testing::TestDb,
    router: fuz_http::GatedRouter,
    token: String,
    id: uuid::Uuid,
    path: PathBuf,
    _scratch: TestDir,
}

impl BootedRepo {
    async fn create() -> Self {
        let scratch = TestDir::new("fuz_forge_repo_rpc");
        let pool = bare_db().await;
        let (router, _app) = boot_forge(
            &forge_env(&pool, scratch.path()),
            RateLimiterMode::DisabledForTesting,
        )
        .await;
        let (_, token) = seed_admin_token(&pool, "repo_admin").await;
        let repos = scratch.path().join("repos");
        let mut booted = Self {
            pool,
            router,
            token,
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
        let bearer = format!("Bearer {}", self.token);
        let request = rpc_request(&[(header::AUTHORIZATION, &bearer)], method, &params);
        let response = self
            .router
            .send_for_testing(request, fuz_http::TEST_PEER)
            .await;
        let mut envelope = response_json(response).await.1;
        assert!(envelope.get("result").is_some(), "{method}: {envelope}");
        envelope["result"].take()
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
