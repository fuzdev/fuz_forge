//! The forge's action registry — the one route-state input the spine's
//! builders (`fuz_actions::server::AppBackend`'s `*_route_state`) can't
//! provide, since which specs mount is the forge's own.

use std::sync::Arc;

use fuz_actions::server::{StartupError, assemble_action_registry};
use fuz_actions::{ActionRegistry, FinalActionSpecsFactory, PROTOCOL_ACTION_SPECS};

use crate::app::FuzForgeApp;
use crate::runtime::ExtraActionSpecsFactory;

/// Every production spec the forge mounts, in registry order — the protocol
/// actions, the spine's auth surface, the forge's own specs, and the cell
/// verbs — before the test binary's injection points. The one list the pool
/// census below dispatches.
fn mounted_specs(app: &FuzForgeApp) -> Vec<fuz_actions::ActionSpec> {
    let mut specs: Vec<fuz_actions::ActionSpec> = Vec::new();

    // Protocol actions (heartbeat + peer/ping). `cancel` is not among them —
    // it is a WS notification the read loop owns, never a dispatched method.
    // This one registry serves both transports, so `heartbeat` carries the
    // spine's `ws_only` marker and `rpc_dispatch` refuses it over HTTP with
    // `method_not_found`; `peer/ping` does not, so an HTTP call reaches the
    // handler and refuses with `peer_no_transport`.
    specs.extend(PROTOCOL_ACTION_SPECS());

    // Full auth surface from the spine: account self-service + admin +
    // role-grant-offer (consent flow). `build_auth_spec_set` concatenates all
    // three, matching the TS forge's `create_standard_rpc_actions` (admin +
    // role-grant-offer + account) — the dual-impl parity contract requires
    // both backends expose the same action surface (the admin dashboard
    // surfaces role grants on both).
    //
    // Their rate-limit classes ride the specs, so the dispatcher's limiters
    // charge them alongside consumer-owned specs — one budget per account.
    specs.extend(app.backend.auth_spec_set(
        Arc::new(fuz_auth::AdminOfferAuthorize),
        Arc::clone(&app.roles),
    ));

    // fuz_forge-specific specs (repo reads + subprocess wrappers + scoped
    // token CRUD).
    specs.extend(crate::actions::all(app));

    // Unified cell surface from the `fuz_cell_actions` spine crate — the full
    // verb set (CRUD + grant ACL + field + member + audit). Twin-impl with
    // the TS forge's `create_cell_actions` family; repos and the file store
    // are reflected as cells. `build_cell_spec_set` internally concatenates
    // the grant/field/member/audit verbs, so it's the single mount point —
    // calling the per-domain builders too would double-register (mirrors
    // `testing_spine_stub`).
    //
    // The app's builtin role registry (`app.roles`, the instance the auth
    // spec set and the cell fact route share; role-shaped `cell_grant`s
    // validate against it — an app role joins it if/when a forge cell-grant
    // cross suite needs one, mirroring the TS forge config), no data
    // validator, and no grant
    // authorizers = open grant. The create authorizer reserves the kinds the
    // forge's own routes trust (`repo`, `file`) to the global admin, for
    // `cell_create` and `cell_clone` alike. Twin:
    // `cell_bundle.ts`.
    specs.extend(fuz_cell_actions::build_cell_spec_set(
        fuz_cell_actions::CellSpecSetOptions::new(
            Arc::clone(&app.roles),
            Some(Arc::new(
                crate::cell_create_authorize::ReservedKindCreateAuthorize,
            )),
        ),
    ));

    specs
}

pub(super) fn build_action_registry(
    app: &FuzForgeApp,
    extra_action_specs_factory: Option<ExtraActionSpecsFactory>,
    final_action_specs_factory: Option<FinalActionSpecsFactory>,
) -> Result<Arc<ActionRegistry>, StartupError> {
    // The test binary folds in `_testing_reset` through the extra factory and
    // builds `_testing_action_manifest` last, over the assembled list (the
    // twin of `testing_spine_stub`'s inline push and of the TS
    // `create_testing_action_manifest_action(actions)` in
    // `build_rpc_endpoint_specs`), so `fuz_forge_server` stays clean of
    // `fuz_testing`. Production passes neither.
    assemble_action_registry(
        mounted_specs(app),
        &app.backend,
        || Arc::new(app.clone()),
        extra_action_specs_factory,
        final_action_specs_factory,
    )
}

#[cfg(test)]
mod censuses {
    //! The spine's censuses over `mounted_specs`. The pool census runs over a
    //! backend whose pool holds one client: each spec answers with the
    //! dispatcher holding that client and its caller silent, so none waits on
    //! a second client of the pool it captured before its first answer. The
    //! id-access, rate-limit and find-paging censuses read the specs alone.

    use fuz_testing::{FindPagingEntry, FindPagingShape};

    use crate::app::FuzForgeApp;
    use crate::router::FUZ_FORGE_BACKEND_SPEC;

    /// The forge's own specs that wait on the pool's one client,
    /// `(method, reason)`. Empty: every one answers.
    const FUZ_FORGE_POOL_CENSUS_EXEMPTIONS: &[(&str, &str)] = &[];

    /// The forge's own finds and how each pages; the spine's are inherited.
    const FUZ_FORGE_FIND_PAGING: &[(&str, FindPagingEntry)] = &[
        (
            "fuz_forge_repo_find",
            FindPagingEntry {
                shape: FindPagingShape::Unbounded,
                reason: "every repo the filters admit",
                tags: &[],
            },
        ),
        (
            "fuz_forge_token_policy_find",
            FindPagingEntry {
                shape: FindPagingShape::Bounded,
                reason: "at most one row per API token of the account, capped at DEFAULT_MAX_TOKENS at every mint",
                tags: &[],
            },
        ),
    ];

    /// A well-formed repo id no cell has, so a repo verb reaches its cell
    /// lookup and answers `not_found`.
    const ABSENT_REPO_ID: &str = "00000000-0000-4000-8000-000000000000";

    /// The params that carry each repo verb past its input checks to the
    /// database.
    fn inputs() -> Vec<(&'static str, serde_json::Value)> {
        let id = serde_json::json!({ "id": ABSENT_REPO_ID });
        vec![
            ("fuz_forge_repo_get", id.clone()),
            ("fuz_forge_repo_log", id.clone()),
            (
                "fuz_forge_repo_commit",
                serde_json::json!({ "id": ABSENT_REPO_ID, "sha": "0".repeat(40) }),
            ),
            ("fuz_forge_repo_refs", id.clone()),
            (
                "fuz_forge_repo_tree",
                serde_json::json!({ "id": ABSENT_REPO_ID, "ref": "main", "path": "" }),
            ),
            (
                "fuz_forge_repo_blob",
                serde_json::json!({ "id": ABSENT_REPO_ID, "ref": "main", "path": "README.md" }),
            ),
            ("fuz_forge_repo_resync", id.clone()),
            ("fuz_forge_repo_rotate_secret", id),
            (
                "fuz_forge_repo_create",
                serde_json::json!({ "slug": "pool-census/repo" }),
            ),
            (
                "fuz_forge_token_create_scoped",
                serde_json::json!({
                    "name": "pool census",
                    "template": { "kind": "admin" },
                    "lifetime": { "kind": "eternal" },
                }),
            ),
        ]
    }

    /// A scratch repo root under the system temp dir, removed on drop, so
    /// `fuz_forge_repo_create` runs through its insert and the bare repo's
    /// assembly.
    struct ScratchRepoRoot(std::path::PathBuf);

    impl ScratchRepoRoot {
        fn create() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "fuz_forge_pool_census_{}",
                fuz_sys::rand::random_hex_suffix()
            ));
            std::fs::create_dir_all(&dir).expect("create the scratch repo root");
            Self(dir)
        }
    }

    impl Drop for ScratchRepoRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Every id field a mounted spec takes declares how its access is
    /// checked; the TS in-process census holds the declared surface to the
    /// same rule, and the manifest parity test holds the two columns equal.
    #[tokio::test]
    async fn the_mounted_specs_pass_the_id_access_census() {
        let backend =
            fuz_testing::inert_app_backend(&FUZ_FORGE_BACKEND_SPEC, "http://localhost:5173");
        fuz_testing::assert_id_access_census(&super::mounted_specs(&FuzForgeApp::for_test(
            backend,
        )));
    }

    /// Every side-effecting or public spec declares a rate-limit class. No
    /// exemptions: the forge's own declare theirs.
    #[tokio::test]
    async fn the_mounted_specs_pass_the_rate_limit_census() {
        let backend =
            fuz_testing::inert_app_backend(&FUZ_FORGE_BACKEND_SPEC, "http://localhost:5173");
        fuz_testing::assert_rate_limit_census(
            &super::mounted_specs(&FuzForgeApp::for_test(backend)),
            &[],
        );
    }

    /// Every `*_find` verb says how it pages, so an unbounded one can't land
    /// silently.
    #[tokio::test]
    async fn the_mounted_specs_pass_the_find_paging_census() {
        let backend =
            fuz_testing::inert_app_backend(&FUZ_FORGE_BACKEND_SPEC, "http://localhost:5173");
        let specs = super::mounted_specs(&FuzForgeApp::for_test(backend));
        let methods: Vec<&str> = specs.iter().map(|spec| spec.method).collect();
        fuz_testing::assert_find_paging_census(&methods, FUZ_FORGE_FIND_PAGING);
    }

    #[tokio::test]
    async fn the_mounted_specs_pass_the_pool_census() {
        let db = fuz_testing::TestingDbOptions {
            suite: "fuz_forge_pool_census",
            migrations: FUZ_FORGE_BACKEND_SPEC.migration_namespaces,
            setup_sql: None,
            engine: fuz_testing::TestEngine::Any,
        }
        .open()
        .await;
        let backend = fuz_testing::census_app_backend(&FUZ_FORGE_BACKEND_SPEC, &db);
        let inputs = inputs();
        let repo_root = ScratchRepoRoot::create();
        fuz_testing::assert_pool_census(
            &backend,
            |backend| {
                super::mounted_specs(&FuzForgeApp {
                    repo_path: Some(repo_root.0.clone()),
                    ..FuzForgeApp::for_test(backend.clone())
                })
            },
            &fuz_testing::PoolCensusOptions {
                exemptions: FUZ_FORGE_POOL_CENSUS_EXEMPTIONS,
                inputs: &inputs,
                unexercised: &[],
            },
        )
        .await;
    }

    /// The spine's seeded-foreign runner over the same specs, on the pool
    /// census's backend: forge mounts no masked verb of its own, so the
    /// spine's inherited seeders run alone. Twin of the TS cross suite's
    /// empty `id_seeders`.
    #[tokio::test]
    async fn the_mounted_specs_pass_id_seeding() {
        let db = fuz_testing::TestingDbOptions {
            suite: "fuz_forge_id_seeding",
            migrations: FUZ_FORGE_BACKEND_SPEC.migration_namespaces,
            setup_sql: None,
            engine: fuz_testing::TestEngine::Any,
        }
        .open()
        .await;
        let backend = fuz_testing::census_app_backend(&FUZ_FORGE_BACKEND_SPEC, &db);
        let repo_root = ScratchRepoRoot::create();
        fuz_testing::assert_id_seeding(
            &backend,
            |backend| {
                super::mounted_specs(&FuzForgeApp {
                    repo_path: Some(repo_root.0.clone()),
                    ..FuzForgeApp::for_test(backend.clone())
                })
            },
            &fuz_testing::IdSeedingOptions::default(),
        )
        .await;
    }
}
