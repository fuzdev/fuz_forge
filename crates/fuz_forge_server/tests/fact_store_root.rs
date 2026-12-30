//! The fact store's root is there from the boot, so the free-space check can
//! probe its volume for the first upload.

use std::os::unix::fs::{PermissionsExt as _, symlink};

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use fuz_auth::RateLimiterMode;
use fuz_forge_server::router::{BuildRouterOptions, BuiltRouter, build_router};
use fuz_testing::{TestDir, response_json, testing_boot_options, testing_server_vars};
use serde_json::json;

use crate::common::{assert_bare, bare_db, boot_forge, forge_env, seed_admin_token};

/// The options `boot_forge` boots with.
fn boot_options() -> BuildRouterOptions {
    BuildRouterOptions {
        backend: testing_boot_options(RateLimiterMode::Enforced),
        extra_action_specs_factory: None,
        final_action_specs_factory: None,
        action_rate_limiters: RateLimiterMode::Enforced,
        action_rate_limit_max_attempts: None,
    }
}

/// A fresh instance refuses its first upload when the volume can't keep the
/// margin.
#[tokio::test]
async fn the_first_upload_is_checked_for_free_space() {
    let scratch = TestDir::new("fuz_forge_fact_store_root");
    let pool = bare_db().await;
    let mut env = forge_env(&pool, scratch.path());
    // its parent isn't there either
    let root = scratch.path().join("data/facts");
    env.fact_store_path = Some(root.clone());
    env.file_store_free_space_margin_bytes = u64::MAX;
    let (router, _app) = boot_forge(&env, RateLimiterMode::Enforced).await;

    let (_, token) = seed_admin_token(&pool, "uploader").await;
    let request = Request::post("/api/fuz_forge/files/first.bin")
        .header(header::HOST, "127.0.0.1")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_LENGTH, "5")
        .body(Body::from("bytes"))
        .expect("a request");
    let response = router.send_for_testing(request, fuz_http::TEST_PEER).await;
    assert_eq!(
        response_json(response).await,
        (
            StatusCode::INSUFFICIENT_STORAGE,
            json!({"error": "storage_full"})
        )
    );
    assert!(root.is_dir(), "the boot creates the root");
}

/// What is at the root's path decides the boot: a directory or a link to one
/// is used as it is when the store can write in it, and anything else fails it
/// before the database is migrated.
#[tokio::test]
async fn a_root_that_cannot_be_used_fails_the_boot() {
    let scratch = TestDir::new("fuz_forge_fact_store_root");
    let at = |name: &str| scratch.path().join(name);
    std::fs::create_dir(at("directory")).expect("mkdir");
    std::fs::write(at("file"), "").expect("write");
    symlink(at("directory"), at("link")).expect("symlink");
    symlink(at("absent"), at("dangling")).expect("symlink");
    std::fs::create_dir(at("read-only")).expect("mkdir");
    std::fs::set_permissions(at("read-only"), std::fs::Permissions::from_mode(0o555))
        .expect("chmod");
    let mut pool = bare_db().await;

    // the refused ones first, over a database none of them may migrate
    for (name, boots) in [
        ("file", false),
        ("file/facts", false),
        ("dangling", false),
        ("read-only", false),
        ("directory", true),
        ("link", true),
    ] {
        let mut env = forge_env(&pool, scratch.path());
        env.fact_store_path = Some(at(name));
        let built = build_router(&env, boot_options()).await;
        match built {
            Ok(_) => assert!(boots, "{name} boots"),
            Err(error) => {
                assert!(!boots, "{name}: {error}");
                // the operator fixes the path, or what is at it
                assert_eq!(error.exit_code(), 2, "{name}: {error}");
                let message = error.to_string();
                let expected = format!(
                    "invalid configuration: the facts directory {} (FUZ_FORGE_FACT_STORE_PATH): ",
                    at(name).display()
                );
                assert!(message.starts_with(&expected), "{message}");
                pool = assert_bare(pool).await;
            }
        }
    }
    assert!(!at("absent").exists(), "a dangling link isn't followed");
}

/// Without a database nothing is stored, so there is no root to create.
#[tokio::test]
async fn a_boot_without_a_database_creates_no_root() {
    let scratch = TestDir::new("fuz_forge_fact_store_root");
    let mut env = forge_env(&bare_db().await, scratch.path());
    env.base = fuz_http::BaseServerEnv::from_vars(&testing_server_vars(None))
        .expect("the base env parses");
    let built = build_router(&env, boot_options()).await;
    assert!(matches!(built, Ok(BuiltRouter::BootOnly(_))));
    assert!(!env.fact_store_root().exists());
}
