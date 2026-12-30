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

use fuz_auth::{RateLimiterMode, TokenScopeDocument};
use fuz_forge_server::FuzForgeEnv;
use fuz_forge_server::app::FuzForgeApp;
use fuz_forge_server::router::{
    BuildRouterOptions, BuiltRouter, build_router, fuz_forge_migration_namespaces,
};
use fuz_testing::{
    TestDb, TestEngine, TestingDbOptions, grant_role, mint_api_token, query_scalar,
    seed_account_actor, testing_boot_options, testing_server_vars,
};
use uuid::Uuid;

/// The suites' database: the chain `build_router` runs — a fresh bootstrap of
/// what `fuzfd` migrates on boot (`MIGRATED_DB.open()`).
pub const MIGRATED_DB: TestingDbOptions<'static> = TestingDbOptions {
    suite: "fuz_forge_server",
    migrations: &fuz_forge_migration_namespaces(),
    setup_sql: None,
    engine: TestEngine::Any,
};

/// A database with nothing in it, for a suite whose `build_router` call runs
/// the migration chain itself; boot `build_router` over its `url()`.
pub async fn bare_db() -> TestDb {
    assert_bare(MIGRATED_DB.bare().open().await).await
}

/// [`bare_db`] on PostgreSQL alone, for a test observing what only PostgreSQL
/// has.
pub async fn bare_postgres_db() -> TestDb {
    assert_bare(MIGRATED_DB.postgres_only().bare().open().await).await
}

/// `db`, checked to hold no migration tracker: the bare form is what makes
/// these suites the in-crate guard that `build_router` migrates, so nothing
/// may exist for it to build on.
pub async fn assert_bare(db: TestDb) -> TestDb {
    let tracker: Option<String> = query_scalar(
        &db,
        "SELECT to_regclass('public.schema_version')::text",
        &[],
    )
    .await;
    assert!(
        tracker.is_none(),
        "a bare database must hand back an unmigrated schema"
    );
    db
}

/// A forge's env over `pool`, its base the spine's `testing_server_vars` and
/// every store root under `scratch`. A suite that differs overrides the field
/// it's about.
pub fn forge_env(pool: &TestDb, scratch: &Path) -> FuzForgeEnv {
    FuzForgeEnv {
        base: fuz_http::BaseServerEnv::from_vars(&testing_server_vars(Some(pool.url())))
            .expect("the base env parses"),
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

/// Boot the forge as `fuzfd` does, running its migration chain, over the spine's
/// `testing_boot_options` with its limiters enforced, and the action limiters
/// in the given mode.
pub async fn boot_forge(
    env: &FuzForgeEnv,
    action_rate_limiters: RateLimiterMode,
) -> (fuz_http::GatedRouter, FuzForgeApp) {
    let BuiltRouter::Live { router, app } = build_router(
        env,
        BuildRouterOptions {
            backend: testing_boot_options(RateLimiterMode::Enforced),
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
