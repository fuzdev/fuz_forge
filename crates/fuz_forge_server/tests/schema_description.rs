//! The committed description of `fuzfd`'s whole PostgreSQL schema.
//!
//! Bootstraps the chain `build_router` runs
//! (`fuz_forge_migration_namespaces()`) on a PostgreSQL database of its own
//! and holds it to `schema_description.txt`, a line per object as PostgreSQL
//! renders it, through the spine's `fuz_testing::assert_schema_description`.
//! It catches what the column names of `expected_schema.json` can't: a changed
//! type, default, constraint, or index, and a schema body edited in place. It
//! runs only on PostgreSQL 18, the version CI runs: pglet can't run the
//! statement behind it.
//!
//! ```bash
//! # regenerate after an intentional schema change, then read the diff:
//! UPDATE_SCHEMA_DESCRIPTION=1 FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres \
//!     cargo test -p fuz_forge_server --test suite schema_description:: -- --ignored
//! ```

use std::path::Path;

use crate::common::MIGRATED_DB;
use fuz_testing::assert_schema_description;

#[tokio::test]
#[ignore = "postgres-only: describes the schema from PostgreSQL's catalogs"]
async fn the_schema_is_the_committed_description() {
    let db = MIGRATED_DB.postgres_only().open().await;
    assert_schema_description(
        &db,
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("schema_description.txt"),
    )
    .await;
}
