//! Shared setup for `fuz_forge_server`'s database-backed suites.
//!
//! Each test opens a database of its own through the spine's
//! `fuz_testing::fresh_test_db`: an in-process pglet server by default, or a
//! PostgreSQL database created and dropped through `FUZ_TEST_POSTGRES_URL`.
//! This module holds the suites' openings of it, bare and migrated, and the
//! boot of a forge over one.

#![expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

pub mod files;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use fuz_auth::{RateLimiterMode, TokenScopeDocument};
use fuz_forge_server::FuzForgeEnv;
use fuz_forge_server::app::FuzForgeApp;
use fuz_forge_server::router::{
    BuildRouterOptions, BuiltRouter, build_router, fuz_forge_migration_namespaces,
};
use fuz_testing::{
    TestDb, TestEngine, TestingDbOptions, fresh_test_db, grant_role, mint_api_token,
    seed_account_actor,
};
use uuid::Uuid;

/// A bare database: no migrations, no scratch DDL.
const BARE_DB: TestingDbOptions<'static> = TestingDbOptions {
    suite: "fuz_forge_server",
    migrations: &[],
    setup_sql: None,
    engine: TestEngine::Any,
};

/// [`BARE_DB`] over the chain `build_router` runs — a fresh bootstrap of what
/// `fuzfd` migrates on boot (`MIGRATED_DB.open()`).
pub const MIGRATED_DB: TestingDbOptions<'static> = TestingDbOptions {
    migrations: &fuz_forge_migration_namespaces(),
    ..BARE_DB
};

/// A database with nothing in it, for a suite whose `build_router` call runs
/// the migration chain itself; boot `build_router` over its `url()`.
pub async fn bare_db() -> TestDb {
    assert_bare(fresh_test_db(BARE_DB).await).await
}

/// [`bare_db`] on PostgreSQL alone, for a test observing what only PostgreSQL
/// has.
pub async fn bare_postgres_db() -> TestDb {
    assert_bare(fresh_test_db(BARE_DB.postgres_only()).await).await
}

/// `db`, checked to hold no migration tracker: the bare form is what makes
/// these suites the in-crate guard that `build_router` migrates, so nothing
/// may exist for it to build on.
async fn assert_bare(db: TestDb) -> TestDb {
    let tracker: Option<String> = db
        .get()
        .await
        .expect("pool.get")
        .query_one("SELECT to_regclass('public.schema_version')::text", &[])
        .await
        .expect("probe schema_version")
        .get(0);
    assert!(
        tracker.is_none(),
        "a bare database must hand back an unmigrated schema"
    );
    db
}

/// The cookie key a booted forge signs sessions with.
pub const COOKIE_KEYS: &str = "0123456789abcdef0123456789abcdef";

/// A forge's env over `pool`, every store root under `scratch`. A suite that
/// differs overrides the field it's about.
pub fn forge_env(pool: &TestDb, scratch: &Path) -> FuzForgeEnv {
    FuzForgeEnv {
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
        fuz_forge_home: scratch.to_path_buf(),
        file_store_max_bytes: fuz_forge_server::env::DEFAULT_FILE_STORE_MAX_BYTES,
        file_store_free_space_margin_bytes: 0,
        file_store_max_concurrent_uploads: 4,
        seed_from_allow_private_hosts: false,
    }
}

/// Boot the forge as `fuzfd` does, running its migration chain, with the auth
/// cleanup off and the action limiters in the given mode.
pub async fn boot_forge(
    env: &FuzForgeEnv,
    action_rate_limiters: RateLimiterMode,
) -> (fuz_http::GatedRouter, FuzForgeApp) {
    let hasher: Arc<dyn fuz_auth::PasswordHasher> = Arc::new(fuz_auth::Argon2idHasher::new());
    let BuiltRouter::Live { router, app } = build_router(
        env,
        BuildRouterOptions {
            backend: fuz_actions::server::SpineBackendOptions::production(
                hasher,
                fuz_auth::AuthCleanupSchedule::Off,
            ),
            extra_action_specs_factory: None,
            final_action_specs_factory: None,
            action_rate_limiters,
            action_rate_limit_max_attempts: None,
        },
    )
    .await
    .expect("build_router") else {
        panic!("a database builds the full router");
    };
    (router, app)
}

/// Seed a global admin holding a full-scope API token: its actor's id and the
/// token.
pub async fn seed_admin_token(pool: &TestDb, username: &str) -> (Uuid, String) {
    let (account_id, actor_id) = seed_account_actor(pool, username).await;
    grant_role(pool, actor_id, fuz_auth::ROLE_ADMIN).await;
    let minted = mint_api_token(pool, account_id, &TokenScopeDocument::full()).await;
    (actor_id, minted.token)
}

/// `<repo>/crates`.
pub fn crates_dir() -> PathBuf {
    // `CARGO_MANIFEST_DIR` is `<repo>/crates/fuz_forge_server`.
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("crates dir")
        .to_path_buf()
}
