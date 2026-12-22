//! A booted forge over a test database, driven in-process, with an admin
//! holding a session — what the file-store suites send their requests to.

use std::net::SocketAddr;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, header};
use axum::response::Response;
use fuz_forge_server::app::FuzForgeApp;
use fuz_forge_server::router::FUZ_FORGE_SESSION_COOKIE_NAME;
use fuz_testing::{TestDb, TestDir, grant_role, mint_session_cookie, seed_account_actor};
use serde_json::Value;
use tower::ServiceExt as _;
use uuid::Uuid;

use super::{COOKIE_KEYS, boot_forge, forge_env};

/// A forge over `pool`, driven in-process, with an admin holding a session.
pub struct Booted {
    pub pool: TestDb,
    pub router: Router,
    pub app: FuzForgeApp,
    pub account_id: Uuid,
    pub actor_id: Uuid,
    pub grant_id: Uuid,
    pub revoker_id: Uuid,
    pub cookie: String,
    _scratch: TestDir,
}

/// Boot the forge over `pool` and seed an admin — an account, its actor, and
/// a global `admin` grant — with a session, plus a second account to revoke
/// as.
pub async fn boot(pool: TestDb) -> Booted {
    let scratch = TestDir::new("fuz_forge_files_route_test");
    let (router, app) = boot_forge(
        &forge_env(&pool, scratch.path()),
        fuz_auth::RateLimiterMode::Enforced,
    )
    .await;

    let (account_id, actor_id) = seed_account_actor(&pool, "files_admin").await;
    let grant_id = grant_role(&pool, actor_id, fuz_auth::ROLE_ADMIN).await;
    let (_, revoker_id) = seed_account_actor(&pool, "files_revoker").await;
    let keyring = fuz_auth::Keyring::new(COOKIE_KEYS).expect("a keyring");
    let cookie =
        mint_session_cookie(&pool, &keyring, account_id, FUZ_FORGE_SESSION_COOKIE_NAME).await;
    Booted {
        pool,
        router: router.into_router_for_testing(),
        app,
        account_id,
        actor_id,
        grant_id,
        revoker_id,
        cookie,
        _scratch: scratch,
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
