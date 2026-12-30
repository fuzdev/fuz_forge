//! Top-level `axum::Router` composition for `fuz_forge_server`.
//!
//! Consumers compose their own router over the spine's `fuz_actions::server`
//! toolkit; this module is the forge's.
//! It composes:
//!
//! - `fuz_auth::account_router` → `/api/account/{status,login,logout,password}`
//! - `fuz_auth::bootstrap_routes::bootstrap_router` → `/api/account/bootstrap`
//! - `fuz_auth::signup_routes::signup_router` → `/api/account/signup`
//! - `fuz_actions::rpc_router` → `/api/rpc`
//! - `fuz_actions::register_action_ws` → `/api/ws`
//! - `fuz_db_admin::db_admin_router` → `/api/db/...` (table browser; the forge
//!   picks the admin role + the session-only credential gate, the spine
//!   enforces both — a bearer `api_token` never reaches it)
//! - `fuz_fact_serving::fact_routers` → `/api/cells/{cell_id}/facts/{hash}` +
//!   `/api/facts/{hash}` (cell-scoped + admin-only fact reads)
//! - `fuz_realtime::audit_stream_router` → `/api/admin/audit/stream`
//! - `fuz_http::ready_router` → `/ready` (the schema-drift deploy gate, built
//!   by the spine's `create_app_backend`)
//! - `crate::files::files_router` → `/api/fuz_forge/files/...` (file store)
//! - `crate::forge_git::forge_router` → `/:slug.git/...`
//! - `crate::internal_routes::internal_router` → `/internal/...` (the
//!   loopback-only git-hook callbacks)
//! - `fuz_actions::server::probe_router` → `/health`, `/`, and
//!   `fuz_actions::server::fallback_group` → the `not found` fallback
//! - a handler in [`compose`] → `/api/server/status`
//!
//! The middleware is `fuz_http::compose_stack`'s, in its fixed order: request
//! tracing around everything, then per route group the body cap, the origin
//! check, and client-IP resolution. The cap sits outside the origin check, so a
//! declared over-cap body answers `413` ahead of a `403` — except in the file
//! store group, whose handler owns its cap, and the git group, which has none.
//! Every path is origin-checked, the probes and the `not_found` fallback
//! included, except the `/internal` callbacks, carved out by name. The group →
//! policy table and the reasoning are in [`compose`]. The boot-only router (no
//! database) composes through the same stack.
//!
//! ## Migration namespace
//!
//! Single `"fuz_forge"` migration namespace, applied last in the chain
//! [`fuz_forge_migration_namespaces`] builds — `fuz_auth::AUTH_MIGRATIONS`,
//! `fuz_cell::CELL_MIGRATIONS`, `fuz_fact::FACT_MIGRATIONS`, then `fuz_forge`'s
//! own — handed to `fuz_db::run_migrations`. The `fuz_forge` namespace owns only
//! `fuz_forge_api_token_policy`; the cell substrate
//! (`cell`/`cell_grant`/`cell_field`/`cell_item`) belongs to
//! `fuz_cell` and the fact substrate (`fact`/`fact_ref`/`memo`/`fact_holder`) to
//! `fuz_fact`.

use fuz_actions::FinalActionSpecsFactory;
use fuz_actions::server::{
    AppBackendSpec, BootedAppBackend, SpineBackendOptions, StartupError, boot_only,
    create_app_backend,
};
use fuz_db::MigrationNamespace;
use fuz_http::GatedRouter;

use crate::app::FuzForgeApp;
use crate::env::FuzForgeEnv;
use crate::runtime::{ExtraActionSpecsFactory, SERVER_NAME};

mod action_registry;
mod compose;

use compose::compose_full_router;

/// Session cookie name for the forge.
///
/// Diverges from the spine default (`__Host-fuz_session`) to match the TS
/// forge's `__Host-fuz_forge_session` so both backends emit + read the same
/// cookie (the spine takes this as a per-app override, see
/// `fuz_auth::SESSION_COOKIE_NAME`).
pub const FUZ_FORGE_SESSION_COOKIE_NAME: &str = "__Host-fuz_forge_session";

/// The tables forge's db-admin browser exposes.
///
/// Everything in the forge DB except the credential tables (`account`,
/// `auth_session`, `api_token`, `bootstrap_lock`), which `fuz_db_admin`'s
/// `NON_BROWSABLE_TABLES` floor refuses regardless. An explicit enumeration,
/// so a future secret-bearing migration stays unlisted until someone names it
/// here. Note the listed set is not free of server-only state: `cell` rows
/// carry each repo's `hook_secret_hash` in `cell.data`, which is part of why
/// the mount is session-only.
pub const FUZ_FORGE_BROWSABLE_TABLES: &[&str] = &[
    // auth domain (non-credential)
    "actor",
    "role_grant",
    "role_grant_offer",
    "invite",
    "audit_log",
    "app_settings",
    "schema_version",
    // cell substrate
    "cell",
    "cell_grant",
    "cell_field",
    "cell_item",
    // fact substrate
    "fact",
    "fact_ref",
    "fact_holder",
    "memo",
    // forge domain
    "fuz_forge_api_token_policy",
];

/// The full migration chain `fuz_forge` applies, in order.
///
/// The spine (auth → cell → fact) plus `fuz_forge`'s own
/// namespace. Shared by [`build_router`]'s migration run and the `fuzfd
/// db-status` subcommand so the two never drift.
#[must_use]
pub const fn fuz_forge_migration_namespaces() -> [MigrationNamespace; 4] {
    [
        fuz_auth::AUTH_MIGRATIONS,
        fuz_cell::CELL_MIGRATIONS,
        fuz_fact::FACT_MIGRATIONS,
        crate::migrations::fuz_forge_migrations_namespace(),
    ]
}

/// What the forge's server is: its cookie, its chain, the committed
/// `expected_schema.json`, and the admin audit stream.
///
/// The fixture is the full migration-chain column map the TS forge's `/ready`
/// reads too — column-presence is engine-portable, so one fixture is the
/// cross-impl contract (the schema-parity gate in `cross_backend_parity`
/// proves the two backends converge). It is embedded at compile time, so the
/// production deploy-gate binary is self-contained; zap's post-deploy poll
/// targets `/ready`, rolling back a drifted release.
pub const FUZ_FORGE_BACKEND_SPEC: AppBackendSpec = AppBackendSpec {
    session_cookie_name: FUZ_FORGE_SESSION_COOKIE_NAME,
    migration_namespaces: &fuz_forge_migration_namespaces(),
    expected_schema_json: Some(include_str!("../../../src/lib/server/expected_schema.json")),
    audit_sse: Some(fuz_actions::server::AuditSseSpec::DEFAULT),
    browser_gates: fuz_actions::server::BrowserGateSpec::DEFAULT,
};

/// Assembly swap points for [`build_router`] — every knob the production
/// binary and the `testing_fuz_forge_server` binary differ on, in one named
/// bag rather than a positional tail.
///
/// The field docs on [`crate::runtime::RunAppOptions`] (which forwards each of
/// these verbatim) carry the production-vs-test rationale.
#[expect(
    missing_debug_implementations,
    reason = "the spine options and the boxed action-spec factories have no `Debug`"
)]
pub struct BuildRouterOptions {
    /// The spine's swap points: hasher, auth limiter mode, daemon-token state.
    pub backend: SpineBackendOptions,
    /// Extra specs folded in after the standard set.
    pub extra_action_specs_factory: Option<ExtraActionSpecsFactory>,
    /// Specs built from the assembled spec list, appended last.
    pub final_action_specs_factory: Option<FinalActionSpecsFactory>,
    /// Whether the action rate limiters are built.
    pub action_rate_limiters: fuz_auth::RateLimiterMode,
    /// Replaces every action limiter's `max_attempts` when set.
    pub action_rate_limit_max_attempts: Option<u32>,
}

/// What [`build_router`] builds: the boot-only router, or the full one with
/// its composition root.
///
/// Only tests read the live app, to reach what sits behind the router.
#[derive(Debug)]
#[expect(
    clippy::large_enum_variant,
    reason = "built once per process at boot and destructured at once; boxing buys nothing"
)]
pub enum BuiltRouter {
    /// No database: the probes alone, served with no backend.
    BootOnly(GatedRouter),
    /// A database: the composed router, carrying its backend's serve duties
    /// (`AppBackend::stack_options`: the auth cleanup, the shutdown closes,
    /// the write drain), and the app it serves over.
    Live {
        router: GatedRouter,
        app: FuzForgeApp,
    },
}

/// Build the top-level axum router.
///
/// Spawns nothing: the background upkeep that runs beside the server is
/// [`crate::runtime::run_app`]'s, from the returned [`BuiltRouter::Live`]
/// router's serve duties and [`crate::runtime::extra_upkeep`].
///
/// Boots the spine core through `fuz_actions::server::create_app_backend` —
/// the READ COMMITTED guard, the migration chain (auth → cell → fact → the
/// forge's token-policy table), the keeper resolved into the daemon-token
/// state when the test binary injected one, bootstrap availability, the
/// audit-row fan-out to the admin audit streams and then the one revocation
/// guard over every live transport (WebSocket connections and those streams), and
/// `/ready` — then composes the forge over it.
///
/// `options.backend.daemon_token_state` is only ever supplied by the test
/// binary (via `fuz_testing`, the sole producer of the credential), so a
/// production assembly is `None` and the daemon-token leg of the gate's
/// credential walk is unreachable. No rotation task: the initial token stays
/// valid until process exit, and the cross-process harness reads it once.
///
/// Creates the fact store's disk root ([`FuzForgeEnv::fact_store_root`]) and
/// its parents when they aren't there, and checks that the root can be written
/// ([`fuz_fact::create_facts_dir`]), so that one the store can't use fails the
/// boot and the upload's free-space check has a volume to probe from the first
/// upload.
///
/// Falls back to a minimal "boot mode" router (`/health` and `/`) when
/// `DATABASE_URL` is absent — operators can still smoke-test the binary
/// without a live PG. It creates no root.
///
/// # Errors
///
/// [`StartupError`] when the spine core can't boot, the action registry refuses
/// its specs, or the fact store's root can't be created or written. That last is a
/// [`StartupError::Config`]: the operator fixes the path, or what is at it.
pub async fn build_router(
    env: &FuzForgeEnv,
    options: BuildRouterOptions,
) -> Result<BuiltRouter, StartupError> {
    let BuildRouterOptions {
        backend,
        extra_action_specs_factory,
        final_action_specs_factory,
        action_rate_limiters,
        action_rate_limit_max_attempts,
    } = options;
    // Hello-world / smoke-test path: no DB, no spine wiring. Useful for a
    // boot / smoke check before a deploy wires up real PostgreSQL.
    if env.base.database_url.is_none() {
        return Ok(BuiltRouter::BootOnly(boot_only(
            &env.base,
            &FUZ_FORGE_BACKEND_SPEC,
            SERVER_NAME,
        )?));
    }

    // before the migrations, so a root the store can't use changes no database
    create_fact_store_root(&env.fact_store_root()).await?;
    let BootedAppBackend { backend, ready } =
        create_app_backend(&env.base, &FUZ_FORGE_BACKEND_SPEC, backend).await?;
    // the spec embeds a fixture, so the boot built `/ready`
    let ready = ready.unwrap_or_default();
    let app = FuzForgeApp::new(backend, env);

    // The router takes its own handle on the app (every field is an `Arc` or
    // an `Arc`-backed pool), leaving one for `run_app`.
    let router = compose_full_router(
        app.clone(),
        env,
        ready,
        extra_action_specs_factory,
        final_action_specs_factory,
        action_rate_limiters,
        action_rate_limit_max_attempts,
    )?;
    Ok(BuiltRouter::Live { router, app })
}

/// Create the fact store's disk root, at the process umask as `fuz_fact`
/// creates the directories in it, and check that it can be written.
async fn create_fact_store_root(root: &std::path::Path) -> Result<(), StartupError> {
    fuz_fact::create_facts_dir(root, 0o777).await.map_err(|e| {
        StartupError::Config(format!(
            "the facts directory {} (FUZ_FORGE_FACT_STORE_PATH): {e}",
            root.display()
        ))
    })
}

#[cfg(test)]
mod tests {
    //! The boot-only router composes through the stack (the spine's
    //! `boot_only`, pinned in `fuz_actions`): the forge's env feeds it.

    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};

    use crate::env::FuzForgeEnv;

    /// The boot-only env (no database), over the spine's `testing_server_vars`
    /// with `overrides` read first.
    fn env_over(overrides: &[(&str, &str)]) -> FuzForgeEnv {
        let vars = fuz_testing::testing_server_vars(None);
        FuzForgeEnv::from_vars(&|k| {
            overrides
                .iter()
                .find(|(name, _)| *name == k)
                .map(|(_, value)| (*value).to_owned())
                .or_else(|| vars(k))
        })
        .expect("the env parses")
    }

    const WILDCARD: (&str, &str) = ("FUZ_ALLOWED_ORIGINS", "http://localhost:*");

    fn options() -> super::BuildRouterOptions {
        super::BuildRouterOptions {
            backend: fuz_testing::testing_boot_options(fuz_auth::RateLimiterMode::Enforced),
            extra_action_specs_factory: None,
            final_action_specs_factory: None,
            action_rate_limiters: fuz_auth::RateLimiterMode::Enforced,
            action_rate_limit_max_attempts: None,
        }
    }

    async fn send(path: &str, origin: Option<&str>) -> (StatusCode, String) {
        let built = super::build_router(&env_over(&[]), options())
            .await
            .expect("boot-only builds without a database");
        let super::BuiltRouter::BootOnly(router) = built else {
            panic!("no database builds boot-only");
        };
        let mut builder = Request::builder().uri(path);
        if let Some(origin) = origin {
            builder = builder.header(header::ORIGIN, origin);
        }
        let request = builder.body(Body::empty()).expect("the request builds");
        let response = router.send_for_testing(request, fuz_http::TEST_PEER).await;
        fuz_testing::response_text(response).await
    }

    /// The boot-only branch refuses a wildcard allowlist without the opt-in,
    /// as the full boot does, before any database exists — and boots with it.
    #[tokio::test]
    async fn without_a_database_a_wildcard_origin_still_needs_the_opt_in() {
        let refused = super::build_router(&env_over(&[WILDCARD]), options()).await;
        let message = match refused {
            Err(fuz_actions::server::StartupError::Config(message)) => message,
            Err(other) => other.to_string(),
            Ok(_) => String::new(),
        };
        assert!(
            message.starts_with("FUZ_ALLOWED_ORIGINS holds a wildcard entry"),
            "{message:?}"
        );
        let built = super::build_router(
            &env_over(&[WILDCARD, ("FUZ_ALLOW_ORIGIN_WILDCARDS", "true")]),
            options(),
        )
        .await;
        assert!(matches!(built, Ok(super::BuiltRouter::BootOnly(_))));
    }

    #[tokio::test]
    async fn without_a_database_the_probes_answer_behind_the_origin_check() {
        assert_eq!(
            send("/", None).await,
            (
                StatusCode::OK,
                "fuz_forge_server (rust) — see /health\n".to_owned()
            )
        );
        assert_eq!(send("/health", None).await.0, StatusCode::OK);
        assert_eq!(
            send("/health", Some("http://evil.invalid")).await.0,
            StatusCode::FORBIDDEN
        );
        // the fallback answers the spine's plain-text 404, as the full router does
        assert_eq!(
            send("/nope", None).await,
            (StatusCode::NOT_FOUND, "404 Not Found".to_owned())
        );
    }
}

#[cfg(test)]
mod gates {
    //! The full router's gates, driven in-process over an inert spine core
    //! (`fuz_testing::inert_app_backend`, whose pool never connects): every
    //! case here is answered by a layer of the stack, or by a handler that
    //! needs no database, before anything reads one. The table of groups is
    //! `compose_full_router`'s; git is mounted at `/{org}/{repo}/...`.

    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use fuz_http::{DEFAULT_BODY_LIMIT_BYTES, GatedRouter};

    use fuz_testing::TESTING_ALLOWED_ORIGIN;

    use super::FUZ_FORGE_BACKEND_SPEC;
    use crate::app::FuzForgeApp;
    use crate::env::FuzForgeEnv;

    const FOREIGN_ORIGIN: &str = "https://elsewhere.example";
    const FORBIDDEN_ORIGIN: &str = r#"{"error":"forbidden_origin"}"#;
    const PAYLOAD_TOO_LARGE: &str = r#"{"error":"payload_too_large"}"#;

    /// The forge's full router over an inert core, composed as `build_router`
    /// composes it, the limiters enforced.
    fn full_router() -> GatedRouter {
        let env = FuzForgeEnv::from_vars(&fuz_testing::testing_server_vars(None))
            .expect("the env parses");
        let backend =
            fuz_testing::inert_app_backend(&FUZ_FORGE_BACKEND_SPEC, TESTING_ALLOWED_ORIGIN);
        let ready = fuz_http::ready_router(fuz_http::ReadyRouteState {
            pool: backend.pool.clone(),
            expected: std::sync::Arc::new(
                fuz_actions::server::parse_expected_schema(
                    FUZ_FORGE_BACKEND_SPEC
                        .expected_schema_json
                        .expect("the spec embeds a fixture"),
                )
                .expect("the fixture parses"),
            ),
        });
        super::compose_full_router(
            FuzForgeApp::new(backend, &env),
            &env,
            ready,
            None,
            None,
            fuz_auth::RateLimiterMode::Enforced,
            None,
        )
        .expect("the router composes")
    }

    /// Send one request from the test peer (loopback), with `headers`,
    /// optionally declaring a `Content-Length` with no body behind it (the cap
    /// reads only the header), and return the status and body.
    async fn send_with(
        router: &GatedRouter,
        method: &str,
        uri: &str,
        origin: Option<&str>,
        content_length: Option<usize>,
        headers: &[(&str, &str)],
    ) -> (StatusCode, String) {
        let mut builder = Request::builder().method(method).uri(uri);
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        if let Some(origin) = origin {
            builder = builder.header(header::ORIGIN, origin);
        }
        if let Some(length) = content_length {
            builder = builder
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_LENGTH, length.to_string());
        }
        let request = builder.body(Body::empty()).expect("the request builds");
        let response = router.send_for_testing(request, fuz_http::TEST_PEER).await;
        fuz_testing::response_text(response).await
    }

    /// [`send_with`] with no extra headers.
    async fn send(
        router: &GatedRouter,
        method: &str,
        uri: &str,
        origin: Option<&str>,
        content_length: Option<usize>,
    ) -> (StatusCode, String) {
        send_with(router, method, uri, origin, content_length, &[]).await
    }

    /// Every checked group refuses a foreign origin: the API, the file store,
    /// git, the probes, and the fallback.
    #[tokio::test]
    async fn a_foreign_origin_is_refused_on_every_checked_surface() {
        let router = full_router();
        for (method, uri) in [
            ("GET", "/health"),
            ("GET", "/ready"),
            ("GET", "/nope"),
            ("POST", "/api/rpc"),
            ("GET", "/api/ws"),
            ("GET", "/api/account/status"),
            ("POST", "/api/account/login"),
            ("GET", "/api/server/status"),
            ("GET", "/api/admin/audit/stream"),
            ("GET", "/api/fuz_forge/files/x"),
            ("GET", "/fuzdev/repo/info/refs?service=git-upload-pack"),
            ("POST", "/fuzdev/repo/git-receive-pack"),
        ] {
            let (status, body) = send(&router, method, uri, Some(FOREIGN_ORIGIN), None).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri}: {body}");
            assert_eq!(body, FORBIDDEN_ORIGIN, "{method} {uri}");
        }
    }

    /// `/internal` is the one carve-out: its handlers refuse any `Origin`
    /// themselves, with the bare 401 they answer every refusal with. The
    /// request carries the repo-secret header from the loopback test peer, so
    /// the `Origin` is the only fence it meets: without one, the same request
    /// passes phase 1 and reaches the secret's lookup, which the inert pool
    /// answers 503.
    #[tokio::test]
    async fn the_internal_group_answers_a_foreign_origin_itself() {
        const REPO_CONFIG: &str = "/internal/repo-config/00000000-0000-4000-8000-000000000000";
        const SECRET: (&str, &str) = ("x-fuzforge-repo-secret", "x");
        let router = full_router();
        let refused = send_with(
            &router,
            "GET",
            REPO_CONFIG,
            Some(FOREIGN_ORIGIN),
            None,
            &[SECRET],
        )
        .await;
        assert_eq!(
            refused,
            (StatusCode::UNAUTHORIZED, "Unauthorized\n".to_owned())
        );
        // the control: no `Origin`, past the handler's phase 1 to the database
        let (status, body) = send_with(&router, "GET", REPO_CONFIG, None, None, &[SECRET]).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    }

    /// With no credential, the authenticated API surfaces answer 401 from the
    /// gate, ahead of any query.
    #[tokio::test]
    async fn an_allowed_origin_without_a_credential_is_unauthenticated() {
        let router = full_router();
        for uri in ["/api/server/status", "/api/admin/audit/stream"] {
            for origin in [None, Some(TESTING_ALLOWED_ORIGIN)] {
                let (status, body) = send(&router, "GET", uri, origin, None).await;
                assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri} {origin:?}: {body}");
            }
        }
        let (status, body) = send(
            &router,
            "GET",
            "/health",
            Some(TESTING_ALLOWED_ORIGIN),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// A capped group answers a declared over-cap body 413 ahead of the origin
    /// check; the file store and git groups check the origin first: the file
    /// store has its own cap, and git has none.
    #[tokio::test]
    async fn the_body_cap_is_first_in_the_capped_groups_only() {
        let router = full_router();
        let over_cap = Some(DEFAULT_BODY_LIMIT_BYTES + 1);
        for uri in ["/api/rpc", "/api/account/login", "/health", "/nope"] {
            let (status, body) = send(&router, "POST", uri, Some(FOREIGN_ORIGIN), over_cap).await;
            assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{uri}: {body}");
            assert_eq!(body, PAYLOAD_TOO_LARGE, "{uri}: the stack cap's body");
        }
        for uri in ["/api/fuz_forge/files/x", "/fuzdev/repo/git-receive-pack"] {
            let (status, body) = send(&router, "POST", uri, Some(FOREIGN_ORIGIN), over_cap).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{uri}: {body}");
            assert_eq!(body, FORBIDDEN_ORIGIN, "{uri}");
        }
    }
}
