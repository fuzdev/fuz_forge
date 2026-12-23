//! The post-receive callback dropped by its hook while its write commits —
//! over a booted `fuz_forge_server` router served as production serves it,
//! and real Postgres.
//!
//! `POST /internal/repo-receive-callback` folds a push into the repo cell and
//! then broadcasts `fuz_forge_repo_updated`. The hook that calls it gives up
//! after a timeout (`repo_storage`'s hook script), so a slow commit can lose its
//! caller mid-write. Once the write's commit has started, that drop must not
//! separate it from the broadcast that follows: the write is a transaction
//! committed through `fuz_db::commit_checked`, which marks the request, and the
//! serve's write tracker finishes it.
//!
//! The commit is held open by a deferred constraint trigger on `cell` that
//! sleeps at `COMMIT`, so the case can drop the socket while the write's round
//! trip is in flight (`fuz_testing::until_commit_sleeps`).
//!
//! The trigger, `pg_sleep`, and the `pg_stat_activity` wait it's observed by
//! are PostgreSQL's alone, so the case runs only on PostgreSQL
//! (`FUZ_TEST_POSTGRES_URL`).

use std::time::Duration;

use crate::common::{bare_postgres_db, boot_forge, forge_env};
use fuz_forge_server::broadcasts::methods::FUZ_FORGE_REPO_UPDATED;
use fuz_testing::{
    TestDir, execute_sql, query_scalar, serve_router, slow_commit_sql, until_commit_sleeps,
};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;

/// Bound on every wait a broken case could otherwise turn into a hang.
const STEP_TIMEOUT: Duration = Duration::from_secs(10);

const SECRET: &str = "past-commit-hook-secret";
const NEW_SHA: &str = "1111111111111111111111111111111111111111";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "postgres-only: a plpgsql constraint trigger holds COMMIT open, observed in pg_stat_activity"]
async fn a_receive_callback_dropped_mid_commit_still_broadcasts() {
    let scratch = TestDir::new("fuz_forge_receive_past_commit");
    let pool = bare_postgres_db().await;

    let (router, app) = boot_forge(
        &forge_env(&pool, scratch.path()),
        fuz_auth::RateLimiterMode::Enforced,
    )
    .await;

    // after the boot's migrations: every update of a `cell` row makes its
    // transaction's `COMMIT` sleep
    execute_sql(&pool, &slow_commit_sql("cell", "UPDATE", 3), &[]).await;
    let data = json!({
        "slug": "fuzdev/past_commit",
        "name": "past_commit",
        "default_branch": "main",
        // the digest `handlers::hash_hook_secret` stores
        "hook_secret_hash": fuz_crypto::ContentHash::blake3(SECRET.as_bytes()).to_hex(),
    });
    let cell_id: uuid::Uuid = query_scalar(
        &pool,
        "INSERT INTO cell (path, data, kind) \
         VALUES ('repos/fuzdev/past_commit', $1::text::jsonb, 'repo') RETURNING id",
        &[&data.to_string()],
    )
    .await;

    // a recording socket on the forge's realtime registry — where the
    // broadcast fans out to the admin WebSockets
    let (sender, mut receiver) = fuz_realtime::connection_channel(1 << 20);
    let _connection = app.backend.realtime.add_connection(
        sender,
        fuz_realtime::ConnectionIdentity::default(),
        fuz_http::CancellationToken::new(),
    );

    // the composed router carries the backend's serve duties (its write tracker)
    let addr = serve_router(router).await.addr;

    let body = json!({
        "repo_id": cell_id.to_string(),
        "updates": [{
            "old": "0000000000000000000000000000000000000000",
            "new": NEW_SHA,
            "ref": "refs/heads/main",
        }],
        "pushed_by": null,
        "push_username": null,
    })
    .to_string();
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let request = format!(
        "POST /internal/repo-receive-callback HTTP/1.1\r\nHost: {addr}\r\n\
         Content-Type: application/json\r\nX-FuzForge-Repo-Secret: {SECRET}\r\n\
         Content-Length: {}\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .await
        .expect("send the callback");
    until_commit_sleeps(&pool, "the callback's write of the cell").await;
    // the hook gives up mid-commit: hyper drops the request with its connection
    drop(stream);

    let frame = tokio::time::timeout(STEP_TIMEOUT, receiver.recv())
        .await
        .expect("the broadcast arrives")
        .expect("the registry keeps the socket open");
    let notification: Value = serde_json::from_str(&frame).expect("a JSON frame");
    assert_eq!(notification["method"], FUZ_FORGE_REPO_UPDATED);
    assert_eq!(notification["params"]["repo_id"], cell_id.to_string());
    assert_eq!(notification["params"]["head_sha"], NEW_SHA);

    tokio::time::timeout(STEP_TIMEOUT, app.backend.background_writes().drain())
        .await
        .expect("the tracker drains");
    let head_sha: Option<String> = query_scalar(
        &pool,
        "SELECT data->>'head_sha' FROM cell WHERE id = $1",
        &[&cell_id],
    )
    .await;
    assert_eq!(head_sha.as_deref(), Some(NEW_SHA), "the write committed");
}
