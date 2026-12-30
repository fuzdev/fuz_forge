//! `fuz_forge_server`'s integration tests, one binary: each file beside this one is a
//! module of it, declared here (`cargo xtask check-release` refuses one that
//! isn't). A binary a file would link the spine and pglet once each. One file's
//! tests run by its module: `cargo test -p fuz_forge_server --test suite columns::`.

mod columns;
mod common;
mod fact_store_root;
mod files_broken_upload;
mod files_concurrency;
mod files_role_snapshot;
mod fuzfd_args;
mod parity_fixture_census;
mod repo_create_rpc;
mod repo_git_auth;
mod repo_receive_callback_past_commit;
mod repo_rpc;
mod request_reads_census;
mod schema_description;
mod schema_ready;
mod signed_tool_install;
mod token_create_scoped;
mod token_surface_census;
mod upkeep;
