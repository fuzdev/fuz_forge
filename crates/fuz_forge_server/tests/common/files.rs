//! A booted forge over a test database, driven in-process, with an admin
//! holding a session — what the file-store suites send their requests to.

#![allow(dead_code, reason = "each test binary uses only part of this module")]
#![expect(
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::net::SocketAddr;
use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, header};
use axum::response::Response;
use fuz_forge_server::FuzForgeEnv;
use fuz_forge_server::app::FuzForgeApp;
use fuz_forge_server::router::{BuildRouterOptions, BuiltRouter, FUZ_FORGE_SESSION_COOKIE_NAME};
use fuz_sys::fs::CleanupGuard;
use fuz_sys::rand::random_hex_suffix;
use fuz_testing::{TestDb, grant_role, mint_session_cookie, seed_account_actor};
use serde_json::Value;
use tower::ServiceExt as _;
use uuid::Uuid;

/// The cookie key the booted forge signs sessions with.
pub const COOKIE_KEYS: &str = "0123456789abcdef0123456789abcdef";

/// A forge over `pool`, driven in-process, with an admin holding a session.
pub struct Booted {
    _cleanup: CleanupGuard,
    pub pool: TestDb,
    pub router: Router,
    pub app: FuzForgeApp,
    pub account_id: Uuid,
    pub actor_id: Uuid,
    pub grant_id: Uuid,
    pub revoker_id: Uuid,
    pub cookie: String,
}

/// Boot the forge over `pool` and seed an admin — an account, its actor, and
/// a global `admin` grant — with a session, plus a second account to revoke
/// as.
pub async fn boot(pool: TestDb) -> Booted {
    let scratch = std::env::temp_dir().join(format!(
        "fuz_forge_files_route_test_{}",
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

impl Booted {
    /// `target` is the filename, with an `?acting=` query when the account has
    /// several actors.
    pub async fn request(&self, method: &str, target: &str, body: Body) -> Response {
        self.request_as(&self.cookie, method, target, body).await
    }

    /// [`Self::request`] on another account's session cookie.
    pub async fn request_as(
        &self,
        cookie: &str,
        method: &str,
        target: &str,
        body: Body,
    ) -> Response {
        let mut req = Request::builder()
            .method(method)
            .uri(format!("/api/fuz_forge/files/{target}"))
            .header(header::HOST, "127.0.0.1")
            .header(header::COOKIE, cookie)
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

    pub async fn cell_live(&self, filename: &str) -> Option<bool> {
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
}

/// A response's JSON body.
pub async fn body_json(response: Response) -> Value {
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("a body");
    serde_json::from_slice(&bytes).expect("a JSON body")
}
