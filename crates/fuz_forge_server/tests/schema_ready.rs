//! The committed column map `fuzfd`'s `/ready` gate expects.
//!
//! Bootstraps the chain `build_router` runs
//! (`fuz_forge_migration_namespaces()`) on a fresh database and holds it to
//! `src/lib/server/expected_schema.json`, the file `router.rs` embeds and the
//! TS server's `/ready` reads too, through the spine's
//! `fuz_testing::assert_expected_schema_fixture`. A stale file answers `503`
//! on every deploy. The TS suite's `schema_ready.db.test.ts` holds the same
//! file to the TS chain and is what regenerates it, from the installed
//! `fuz_app`: while that is behind the Rust spine's schema, regenerating
//! there writes the old columns back, and this test fails.
//!
//! It runs in plain `cargo test`; the column map is the same on pglet and
//! PostgreSQL.

use std::path::Path;

use crate::common::MIGRATED_DB;
use fuz_testing::assert_expected_schema_fixture;

#[tokio::test]
async fn the_embedded_expected_schema_matches_a_fresh_bootstrap() {
    let db = MIGRATED_DB.open().await;
    assert_expected_schema_fixture(
        &db,
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/lib/server/expected_schema.json"),
    )
    .await;
}
