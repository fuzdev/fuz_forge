//! End-to-end signed-artifact distribution loop over the **HTTP forge backend**
//! (`fuz_storage::ForgeStorage`), the twin of `fuz_sign`'s
//! `publish_then_install_tool_end_to_end` (which runs over `FileStorage`).
//!
//! `fuz_sign`'s suite already proves the sign → publish → fetch → verify → install
//! composition against a local `FileStorage`. This suite proves the same loop
//! survives the real HTTP transport: a signed tool artifact is published through a
//! booted `fuz_forge_server` router (bearer-authenticated file store, a real
//! database), then installed back over a `ForgeStorage` pointed at that server.
//!
//! The verification semantics are identical to the `FileStorage` path — the forge
//! is a dumb byte store; `fuz_release` verifies the ed25519 signature + blake3
//! pins client-side after download, regardless of where the bytes came from. What
//! is new here is the HTTP hop: bearer auth, an in-process axum server, a real
//! migration chain, and DB-seeded admin credentials.
//!
//! Two dev-dependency-only seams make it driveable (both compiled out of every
//! shipping binary by resolver-2, the same isolation `cargo xtask check-release`
//! enforces by dep graph):
//!
//! - `fuz_crypto/test_trust_anchor` — register a key the test controls so the
//!   real `verify_signature()` trust check admits it.
//! - `fuz_home/test_home_override` — redirect `~/.fuz` in-process, since edition
//!   2024 + the workspace `unsafe_code = "forbid"` rule out `std::env::set_var`.

use std::os::unix::fs::PermissionsExt;

use crate::common::{bare_db, boot_forge, forge_env, seed_admin_token};
use fuz_forge_server::FuzForgeEnv;
use fuz_release::{ToolInstallOptions, ToolInstallOutcome, install_tool, verify_installed_tool};
use fuz_sign::{PublishOptions, SigningKey, publish_tool};
use fuz_testing::TestDir;

/// The headline composition: sign + publish a tool through a booted
/// `fuz_forge_server` router (bearer-authenticated file store over a real
/// database), then install it back over a `ForgeStorage` pointed at that server.
///
/// Asserts the install landed under the overridden `~/.fuz/tools/<name>/v1-<hash>/`
/// with the published binary bytes, and that `verify_installed_tool` re-hashes
/// them clean against the tool's `meta.json` — i.e. the ed25519 signature +
/// blake3 pins verified end to end over HTTP, not just over `FileStorage`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publish_then_install_tool_over_forge_storage() {
    let scratch = TestDir::new("fuz_forge_signed_tool");
    let home_dir = scratch.path().join("home");
    let facts_dir = scratch.path().join("facts");
    let bin_dir = scratch.path().join("bin");
    for dir in [&home_dir, &facts_dir, &bin_dir] {
        std::fs::create_dir_all(dir).expect("create scratch dir");
    }
    // `home_dir` is the overridden `~/.fuz`, and `install_tool` refuses a
    // world-writable one (`check_fuz_home_not_world_writable`). `create_dir_all`
    // takes its mode from the process umask, so under a permissive runner umask
    // (`umask 000`, routine in containers) the home would arrive `0777` and the
    // install would refuse — a suite that passes or fails by whoever launched
    // it. Set the mode a real `ensure_fuz_home` creates instead of inheriting
    // one. The sibling scratch dirs are not `FUZ_HOME` and need no pin.
    std::fs::set_permissions(
        &home_dir,
        std::fs::Permissions::from_mode(fuz_sys::SECURE_DIR_MODE),
    )
    .expect("pin the scratch home at 0700");

    // Trust anchor (so the real `verify_signature` admits our key) + home
    // override (so the install lands under the temp `~/.fuz`). Both are process
    // globals, safe in the shared test binary because nothing else in this crate
    // or its tests reads them; a second test here that sets them needs a lock.
    let key = SigningKey::from_bytes(&[11u8; 32]);
    fuz_crypto::clear_trusted_keys_for_testing();
    fuz_crypto::add_trusted_key_for_testing(&key.verifying_key());
    fuz_home::set_fuz_home_override_for_testing(&home_dir);

    // Bare, so `build_router` runs its full migration chain (auth → cell → fact
    // → fuz_forge).
    let pool = bare_db().await;

    // Boot the router in-process. `build_router` runs the migration chain
    // internally; production `Argon2idHasher` is fine (api-token auth is
    // blake3-hashed + seeded directly, so no password hashing happens here).
    let env = FuzForgeEnv {
        fact_store_path: Some(facts_dir),
        repo_path: None,
        ..forge_env(&pool, scratch.path())
    };
    let (router, _app) = boot_forge(&env, fuz_auth::RateLimiterMode::Enforced).await;

    // Seed an admin account + a max-privilege (unscoped) API token so the file
    // store's POST (publish) `require_acting_admin` and GET (install)
    // `require_auth` gates both pass.
    let (_, token) = seed_admin_token(&pool, "capstone_admin").await;

    // Bind our own listener so we control the port; serve on a background task
    // with a graceful-shutdown token. `fuz_http::serve_with_shutdown` is the one
    // server a composed `GatedRouter` takes — as in production — and it inserts
    // the `ConnectInfo<SocketAddr>` the router's `client_ip_middleware` reads
    // (the extractor 500s without it).
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let port = listener.local_addr().expect("local_addr").port();
    let shutdown = fuz_http::CancellationToken::new();
    let server = tokio::spawn({
        let shutdown = shutdown.clone();
        async move {
            let _ = fuz_http::serve_with_shutdown(
                listener,
                router,
                shutdown,
                Vec::new(),
                fuz_http::DEFAULT_DRAIN_TIMEOUT,
            )
            .await;
        }
    });

    // Drive the loop over the HTTP forge backend. `http://127.0.0.1` is allowed
    // by `validate_base_url` (localhost plaintext).
    let storage = fuz_storage::ForgeStorage::new(&format!("http://127.0.0.1:{port}"), token)
        .expect("forge storage");

    let bin_path = bin_dir.join("fuzf");
    // An executable for the host target: the publish and the install both hold
    // the binary's header to the release's target.
    let content: &[u8] =
        &fuz_artifact::platform::test_stubs::host(b"fuzf binary bytes -- forge storage e2e tool");
    std::fs::write(&bin_path, content).expect("write tool binary");

    publish_tool(
        &storage,
        "fuzf",
        "0.1.0",
        &[("fuzf".to_owned(), bin_path.clone())],
        &key,
        &PublishOptions::default(),
    )
    .await
    .expect("publish_tool over forge storage");

    let result = install_tool(&storage, "fuzf", &ToolInstallOptions::default())
        .await
        .expect("install_tool over forge storage");

    assert_eq!(result.name, "fuzf");
    assert_eq!(result.version, "0.1.0");
    assert_eq!(result.outcome, ToolInstallOutcome::Installed);
    assert_eq!(result.binaries, vec!["fuzf".to_owned()]);
    assert!(
        result.install_dir.starts_with(&home_dir),
        "install dir {:?} must be under the overridden home {home_dir:?}",
        result.install_dir,
    );
    let installed_bin = result.install_dir.join("fuzf");
    assert!(installed_bin.exists(), "installed binary must be present");
    assert_eq!(
        std::fs::read(&installed_bin).expect("read installed binary"),
        content,
        "the installed binary bytes must match what was published",
    );

    // Re-hash the on-disk binaries against the tool's `meta.json` — the blake3
    // pins verify clean after the full HTTP round trip.
    verify_installed_tool("fuzf").expect("installed tool must verify against its meta");

    // Teardown: stop the server, clear the process-global overrides. `_cleanup`
    // removes the scratch tree on drop.
    shutdown.cancel();
    let _ = server.await;
    fuz_home::clear_fuz_home_override_for_testing();
    fuz_crypto::clear_trusted_keys_for_testing();
}
