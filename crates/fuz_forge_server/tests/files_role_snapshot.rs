//! The file store's mutations across a revoke of the `admin` grant that
//! admitted them — the Rust twin of
//! `src/test/server/routes/files.role_snapshot.db.test.ts`.
//!
//! Upload and delete write their cell in a transaction of their own and
//! reconfirm the admitting grants under lock last before its commit
//! (`route_auth::reconfirm_admin_admission`). A revoke that commits after the
//! gate read the grant refuses the write 403 `role_revoked`, rolls the cell
//! write back, and leaves one `role_snapshot_refused` audit row naming the
//! route in the TS form.
//!
//! The upload's revoke lands mid-stream, from the request body itself, so it
//! runs on every engine. The delete has no such seam: its revoke is held
//! uncommitted until the delete's reconfirm waits on it (`fuz_testing::race!`),
//! which needs PostgreSQL's row locks.

#![expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

mod common;

use std::net::SocketAddr;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode, header};
use axum::response::Response;
use futures::StreamExt as _;
use fuz_forge_server::FuzForgeEnv;
use fuz_forge_server::app::FuzForgeApp;
use fuz_forge_server::router::{BuildRouterOptions, BuiltRouter, FUZ_FORGE_SESSION_COOKIE_NAME};
use fuz_sys::fs::CleanupGuard;
use fuz_sys::rand::random_hex_suffix;
use fuz_testing::{TestDb, grant_role, mint_session_cookie, seed_account_actor};
use serde_json::{Value, json};
use tower::ServiceExt as _;
use uuid::Uuid;

const COOKIE_KEYS: &str = "0123456789abcdef0123456789abcdef";
const FILE_ROUTE_PATTERN: &str = "/api/fuz_forge/files/:filename{.+}";

/// A forge over `pool`, driven in-process, with an admin holding a session.
struct Booted {
    _cleanup: CleanupGuard,
    pool: TestDb,
    router: Router,
    app: FuzForgeApp,
    account_id: Uuid,
    actor_id: Uuid,
    grant_id: Uuid,
    revoker_id: Uuid,
    cookie: String,
}

async fn boot(pool: TestDb) -> Booted {
    let scratch = std::env::temp_dir().join(format!(
        "fuz_forge_files_role_snapshot_{}",
        random_hex_suffix()
    ));
    std::fs::create_dir_all(&scratch).expect("create scratch dir");
    let cleanup = CleanupGuard::new(scratch.clone());
    let env = FuzForgeEnv {
        base: fuz_http::BaseServerEnv {
            database_url: Some(pool.url().to_owned()),
            cookie_keys: Some(COOKIE_KEYS.to_owned()),
            host: None,
            port: None,
            allowed_origins: fuz_http::AllowedOrigins::parse("http://127.0.0.1")
                .expect("valid allowlist"),
            trusted_proxies: Vec::new(),
            bootstrap_token_path: None,
            allow_origin_wildcards: false,
            db_checkout_timeout: fuz_db::DEFAULT_CHECKOUT_TIMEOUT,
            db_audit_checkout_timeout: fuz_db::DEFAULT_AUDIT_CHECKOUT_TIMEOUT,
        },
        git_path: "/usr/local/bin:/usr/bin:/bin".to_owned(),
        fact_store_path: Some(scratch.join("facts")),
        repo_path: Some(scratch.join("repos")),
        fuz_forge_home: scratch.clone(),
        file_store_max_bytes: fuz_forge_server::env::DEFAULT_FILE_STORE_MAX_BYTES,
        file_store_free_space_margin_bytes: 0,
        file_store_max_concurrent_uploads: 4,
        seed_from_allow_private_hosts: false,
    };
    let hasher: Arc<dyn fuz_auth::PasswordHasher> = Arc::new(fuz_auth::Argon2idHasher::new());
    let BuiltRouter::Live { router, app } = fuz_forge_server::router::build_router(
        &env,
        BuildRouterOptions {
            backend: fuz_actions::server::SpineBackendOptions::production(
                hasher,
                fuz_auth::AuthCleanupSchedule::Off,
            ),
            extra_action_specs_factory: None,
            final_action_specs_factory: None,
            action_rate_limiters: fuz_auth::RateLimiterMode::Enforced,
            action_rate_limit_max_attempts: None,
        },
    )
    .await
    .expect("build_router") else {
        panic!("a database builds the full router");
    };

    let (account_id, actor_id) = seed_account_actor(&pool, "files_admin").await;
    let grant_id = grant_role(&pool, actor_id, fuz_auth::ROLE_ADMIN).await;
    let (_, revoker_id) = seed_account_actor(&pool, "files_revoker").await;
    let keyring = fuz_auth::Keyring::new(COOKIE_KEYS).expect("a keyring");
    let cookie =
        mint_session_cookie(&pool, &keyring, account_id, FUZ_FORGE_SESSION_COOKIE_NAME).await;
    Booted {
        _cleanup: cleanup,
        pool,
        router: router.into_router_for_testing(),
        app,
        account_id,
        actor_id,
        grant_id,
        revoker_id,
        cookie,
    }
}

/// The revoke as both spines write one: the revokee's account row, then the
/// grant, stamped with its revoker.
const LOCK_ACCOUNT_SQL: &str = "SELECT id FROM account WHERE id = $1 FOR NO KEY UPDATE";
const REVOKE_SQL: &str = "UPDATE role_grant SET revoked_at = NOW(), revoked_by = $2 WHERE id = $1";

impl Booted {
    async fn request(&self, method: &str, filename: &str, body: Body) -> Response {
        let mut req = Request::builder()
            .method(method)
            .uri(format!("/api/fuz_forge/files/{filename}"))
            .header(header::HOST, "127.0.0.1")
            .header(header::COOKIE, &self.cookie)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(body)
            .expect("request builds");
        // `serve_with_shutdown` inserts the peer; a `oneshot` has no connection
        req.extensions_mut().insert(ConnectInfo(
            "127.0.0.1:40000"
                .parse::<SocketAddr>()
                .expect("peer parses"),
        ));
        self.router
            .clone()
            .oneshot(req)
            .await
            .expect("router responds")
    }

    async fn cell_live(&self, filename: &str) -> Option<bool> {
        self.pool
            .get()
            .await
            .expect("pool.get")
            .query_opt(
                "SELECT deleted_at IS NULL FROM cell WHERE path = $1",
                &[&format!("files/{filename}")],
            )
            .await
            .expect("read the cell")
            .map(|row| row.get(0))
    }

    /// Every `role_snapshot_refused` row, once the emitter's pool writes land.
    async fn refusal_rows(&self) -> Vec<(Option<Uuid>, Option<Uuid>, Value)> {
        self.app.backend.audit_emitter.drain_inflight().await;
        self.pool
            .get()
            .await
            .expect("pool.get")
            .query(
                "SELECT actor_id, account_id, metadata::text FROM audit_log
                 WHERE event_type = 'role_snapshot_refused' AND outcome = 'failure' ORDER BY seq",
                &[],
            )
            .await
            .expect("read the audit rows")
            .iter()
            .map(|row| {
                let metadata: String = row.get(2);
                (
                    row.get(0),
                    row.get(1),
                    serde_json::from_str(&metadata).expect("metadata is JSON"),
                )
            })
            .collect()
    }

    fn expected_refusal(&self, method: &str) -> Vec<(Option<Uuid>, Option<Uuid>, Value)> {
        vec![(
            Some(self.actor_id),
            Some(self.account_id),
            json!({
                "surface": "route",
                "name": format!("{method} {FILE_ROUTE_PATTERN}"),
                "revoked_grant_ids": [self.grant_id.to_string()],
            }),
        )]
    }
}

async fn body_json(response: Response) -> Value {
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("a body");
    serde_json::from_slice(&bytes).expect("a JSON body")
}

/// An upload whose admin grant is revoked while its body streams — after the
/// gate admitted it, before its cell write — is refused 403 `role_revoked`,
/// writes no cell, and leaves the one refusal row.
#[tokio::test]
async fn an_upload_across_a_revoke_of_the_admitting_grant_is_refused() {
    let booted = boot(common::bare_db().await).await;

    // the body's first chunk, then the revoke, committed on the pool, then its end
    let pool = booted.pool.pool().clone();
    let (account_id, grant_id, revoker_id) =
        (booted.account_id, booted.grant_id, booted.revoker_id);
    let body = futures::stream::once(async { Ok::<_, std::io::Error>(Bytes::from_static(b"a")) })
        .chain(futures::stream::once(async move {
            let mut client = pool.get().await.expect("pool.get");
            let tx = client.transaction().await.expect("begin");
            tx.query(LOCK_ACCOUNT_SQL, &[&account_id])
                .await
                .expect("lock the account");
            tx.execute(REVOKE_SQL, &[&grant_id, &revoker_id])
                .await
                .expect("revoke");
            tx.commit().await.expect("commit the revoke");
            Ok(Bytes::from_static(b"b"))
        }));

    let response = booted
        .request("POST", "revoked.txt", Body::from_stream(body))
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(body_json(response).await, json!({"error": "role_revoked"}));
    assert_eq!(
        booted.cell_live("revoked.txt").await,
        None,
        "the cell write rolled back"
    );
    assert_eq!(booted.refusal_rows().await, booted.expected_refusal("POST"));
}

/// The control for the case above: the same streamed upload with no revoke
/// commits its cell and leaves no refusal row.
#[tokio::test]
async fn an_upload_with_its_grant_standing_commits() {
    let booted = boot(common::bare_db().await).await;
    let body = futures::stream::iter([
        Ok::<_, std::io::Error>(Bytes::from_static(b"a")),
        Ok(Bytes::from_static(b"b")),
    ]);
    let response = booted
        .request("POST", "kept.txt", Body::from_stream(body))
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(booted.cell_live("kept.txt").await, Some(true));
    assert_eq!(booted.refusal_rows().await, Vec::new());
}

/// A delete whose admin grant is revoked by a transaction that commits while
/// the delete's reconfirm waits on it is refused 403 `role_revoked`, the cell
/// kept, and leaves the one refusal row.
#[tokio::test]
#[ignore = "postgres-only: observes a lock wait"]
async fn a_delete_across_a_revoke_of_the_admitting_grant_is_refused() {
    let booted = boot(common::bare_postgres_db().await).await;
    let uploaded = booted
        .request("POST", "kept.txt", Body::from("kept bytes"))
        .await;
    assert_eq!(uploaded.status(), StatusCode::OK);

    let (account_id, grant_id, revoker_id) =
        (booted.account_id, booted.grant_id, booted.revoker_id);
    let (played, response, _) = fuz_testing::race!(
        booted.pool.pool(),
        first: |tx| async {
            tx.query(LOCK_ACCOUNT_SQL, &[&account_id]).await?;
            tx.execute(REVOKE_SQL, &[&grant_id, &revoker_id]).await
        },
        second: booted.request("DELETE", "kept.txt", Body::empty()).await
    );
    played.expect("the revoke");
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(body_json(response).await, json!({"error": "role_revoked"}));
    assert_eq!(
        booted.cell_live("kept.txt").await,
        Some(true),
        "the soft-delete rolled back"
    );
    assert_eq!(
        booted.refusal_rows().await,
        booted.expected_refusal("DELETE")
    );
}
