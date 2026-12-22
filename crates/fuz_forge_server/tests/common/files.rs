//! A booted forge over a test database, driven in-process, with an admin
//! holding a session — what the file-store suites send their requests to.

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use fuz_forge_server::app::FuzForgeApp;
use fuz_forge_server::router::FUZ_FORGE_SESSION_COOKIE_NAME;
use fuz_http::{GatedRouter, TEST_PEER};
use fuz_testing::{
    TestDb, TestDir, grant_role, mint_session_cookie, response_json, seed_account_actor,
    seed_actor, testing_keyring,
};
use serde_json::Value;
use uuid::Uuid;

use super::{boot_forge, forge_env};

/// A forge over `pool`, driven in-process, with an admin holding a session.
pub struct Booted {
    pub pool: TestDb,
    pub router: GatedRouter,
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
    let revoker_id = seed_actor(&pool, "files_revoker").await;
    let cookie = forge_cookie(&pool, account_id).await;
    Booted {
        pool,
        router,
        app,
        account_id,
        actor_id,
        grant_id,
        revoker_id,
        cookie,
        _scratch: scratch,
    }
}

/// A session of `account_id`'s, as the booted forge's `Cookie` value.
pub async fn forge_cookie(pool: &TestDb, account_id: Uuid) -> String {
    let keyring = testing_keyring();
    mint_session_cookie(pool, &keyring, account_id, FUZ_FORGE_SESSION_COOKIE_NAME).await
}

impl Booted {
    /// `target` is the filename, with an `?acting=` query when the account has
    /// several actors. Every answer is JSON.
    pub async fn request(&self, method: &str, target: &str, body: Body) -> (StatusCode, Value) {
        self.request_as(&self.cookie, method, target, body).await
    }

    /// [`Self::request`] on another account's session cookie.
    pub async fn request_as(
        &self,
        cookie: &str,
        method: &str,
        target: &str,
        body: Body,
    ) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(format!("/api/fuz_forge/files/{target}"))
            .header(header::HOST, "127.0.0.1")
            .header(header::COOKIE, cookie)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(body)
            .expect("request builds");
        response_json(self.router.send_for_testing(request, TEST_PEER).await).await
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
