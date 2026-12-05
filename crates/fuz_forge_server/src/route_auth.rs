//! Shared session/bearer auth gating for fuz_forge's hand-mounted REST
//! routes (the file store and `GET /api/server/status`).
//!
//! The spine's `account_router` / RPC dispatch resolve auth internally, and the
//! db-admin browser is the spine's `fuz_db_admin` router, gated by the role and
//! credential gate this crate configures at its mount; the two families above
//! are hand-mounted axum routes, so they enter the spine's front door here:
//! [`fuz_auth::AuthGate::preflight`] (the origin check, then the credential
//! walk — daemon-token → cookie → bearer) plus a role gate. The error bodies
//! match the TS spine's flat REST shape
//! (`{ "error": <code> }`) so the cross-backend round-trip + data-exposure
//! suites see one wire shape on both backends.

use std::sync::Arc;

use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use deadpool_postgres::{GenericClient, Pool};
use fuz_auth::{
    AuditEmitter, AuthGate, ROLE_ADMIN, RequestActorContext, ResolvedAuth, RoleSnapshotError,
    role_snapshot_refused_input,
};
use fuz_http::{
    db_unavailable_response_with_source, internal_error_response_with_source, rest_error_response,
};
use uuid::Uuid;

/// 401 `{ "error": "authentication_required" }` — the spine's
/// `ERROR_AUTHENTICATION_REQUIRED` (derived `ApiError` schema), built by the
/// shared [`fuz_http::authentication_required_response`] alongside its 403 and
/// 500 siblings, so all three of this family's denials come from one place
/// rather than one of them being hand-assembled to the same bytes.
fn auth_required() -> Response {
    fuz_http::authentication_required_response()
}

/// 403 `{ "error": "insufficient_permissions", "required_roles": ["admin"] }`
/// — the spine's `PermissionError` shape, built by the shared
/// [`fuz_http::insufficient_permissions_response`] so this route family, the
/// spine's own role gates (`fuz_db_admin`, the audit-stream SSE, the WS
/// upgrade), and the TS `require_role` 403 all emit one body.
fn insufficient_permissions() -> Response {
    fuz_http::insufficient_permissions_response(&[ROLE_ADMIN])
}

/// Resolve the acting actor and require the global `admin` role on it — the
/// file mutation routes' authorization phase and role gate, per resolved
/// acting actor, as the TS twin's `auth: {actor: 'required', roles: ['admin']}`
/// runs them.
///
/// Phase order is the TS route runner's: the caller has already answered 401
/// ([`require_auth`]); the acting actor resolves here first
/// ([`fuz_auth::route_helpers::require_acting_actor`], which owns the
/// resolution rules and their denials: 400 `actor_required` with the available
/// list, opaque 400 `actor_not_on_account`, 401 for an account removed since
/// its credential was read, 500 `no_actors_on_account`), then that actor's
/// active grants load (`query_role_grant_find_active_for_actor`, the
/// `role_grant_active_sql` read the TS snapshot load makes), then the role
/// 403 runs over them. One pool checkout serves the resolution and the grant
/// read, as the spine's `apply_authorization_phase` shares one client.
///
/// The returned context is the request's role snapshot: its actor is stamped
/// on the mutation (`created_by` / `updated_by` / `deleted_by`), and its
/// grants — every grant of every role the actor holds, not only `admin` — are
/// reconfirmed under lock last before the mutation commits
/// ([`reconfirm_role_snapshot`]).
///
/// Tombstone-aware on both sides: resolution skips a soft-deleted actor and
/// answers a removed account's 401, so a grant surviving on either is never
/// read.
///
/// Applies **no** token-scope gate, and that is a decision rather than an
/// omission: the forge's own two surfaces need the `fuz_forge_api_token_policy`
/// row to know which authority axis governs (see [`crate::token_surfaces`]), so
/// they gate where that row is read.
///
/// ## Actor grain
///
/// The file mutation routes gate per resolved acting actor: on a multi-actor
/// account, a persona without `admin` is refused even when a sibling actor
/// holds it, so the actor a write is stamped with is the one whose authority
/// admitted it. Two hand-mounted surfaces stay account-grain, as their TS
/// twins are (`actor: 'none'`): the git smart-HTTP gate
/// (`crate::forge_git::auth`), which reads the global `admin` grant off the
/// credential's account because git clients carry no acting selector, and
/// `GET /api/server/status`, which needs only an account. The db-admin
/// browser (`/api/db`) gates nowhere in this module: it is the spine's
/// `fuz_db_admin` router, which enforces the role and credential gate this
/// crate configures at its mount, as the TS twin's `src/lib/server/routes/db.ts`
/// mounts fuz_app's db routes.
///
/// # Errors
///
/// Returns a resolution denial `Response` (`Err`), the 403
/// `insufficient_permissions` when the acting actor holds no global `admin`
/// grant, or a logged 500 on a DB failure (503 when the database is
/// unavailable).
#[expect(
    clippy::result_large_err,
    reason = "Err is the ready-to-return axum Response — the crate-wide REST handler idiom"
)]
pub(crate) async fn require_acting_admin(
    pool: &Pool,
    auth: &ResolvedAuth,
    acting: Option<Uuid>,
) -> Result<RequestActorContext, Response> {
    let client = pool
        .get()
        .await
        .map_err(|e| db_unavailable_response_with_source("acting pool", &e))?;
    let actor =
        fuz_auth::route_helpers::require_acting_actor(&client, &auth.account.id, acting, "forge")
            .await?;
    let role_grants =
        fuz_auth::actor_queries::query_role_grant_find_active_for_actor(&client, &actor.id)
            .await
            .map_err(|e| internal_error_response_with_source("acting role grants", &e))?;
    let ctx = RequestActorContext {
        account: auth.account.clone(),
        actor,
        role_grants,
    };
    if ctx.has_scoped_role(ROLE_ADMIN, None) {
        Ok(ctx)
    } else {
        Err(insufficient_permissions())
    }
}

/// Reconfirm the request's role snapshot ([`require_acting_admin`]) under
/// lock, in the mutation's transaction — call it last before the commit.
///
/// [`fuz_auth::confirm_actor_role_grants_active`] locks every grant of the
/// snapshot `FOR SHARE`, so a revoke in flight is waited on, and a grant
/// revoked since admission — of any role, as on the TS twin — refuses: the
/// `role_snapshot_refused` row is written on the pool
/// ([`role_snapshot_refused_input`], surface `"route"`, `name` the route as
/// `<METHOD> <path pattern>` in the TS form, the mount's prefix included) and
/// the 403 `{"error": "role_revoked"}` returned, for the caller to answer
/// after dropping the transaction, which rolls the mutation back. The TS
/// twin's route runner does the same through
/// `transaction_with_post_commit_rollback`.
///
/// # Errors
///
/// Returns the 403 `role_revoked` `Response` (`Err`) when a grant of the
/// snapshot was revoked, or a logged 500 on a DB failure (503 when the
/// database is unavailable: a deadlock, a timed-out statement).
#[expect(
    clippy::result_large_err,
    reason = "Err is the ready-to-return axum Response — the crate-wide REST handler idiom"
)]
pub(crate) async fn reconfirm_role_snapshot(
    tx: &(impl GenericClient + ?Sized),
    audit: &Arc<AuditEmitter>,
    ctx: &RequestActorContext,
    route: &str,
    ip: &str,
) -> Result<(), Response> {
    match fuz_auth::confirm_actor_role_grants_active(tx, ctx).await {
        Ok(()) => Ok(()),
        Err(RoleSnapshotError::Revoked { revoked_grant_ids }) => {
            // the one row the refusal leaves, on the pool, so it outlives the
            // rollback
            drop(audit.emit(role_snapshot_refused_input(
                Some(ctx.actor.id),
                ctx.account.id,
                ("route", route),
                &revoked_grant_ids,
                Some(ip.to_owned()),
            )));
            Err(rest_error_response(
                StatusCode::FORBIDDEN,
                fuz_http::ROLE_REVOKED_REASON,
            ))
        }
        Err(RoleSnapshotError::Db(e)) => Err(internal_error_response_with_source(
            "role snapshot reconfirm",
            &e,
        )),
    }
}

/// Check the request's origin, then resolve its auth, requiring only a valid
/// account (any role).
///
/// The origin check comes first — a page from a foreign origin is `403
/// forbidden_origin` before any credential is read — and is the in-handler
/// half of the belt the stack's origin layer also wears, so a route of this
/// family stays refused to a foreign page wherever it is mounted.
///
/// Applies no token-scope gate; see [`require_acting_admin`] for why. Callers
/// needing the `admin` role follow this with [`require_acting_admin`].
///
/// Returns the resolved auth on success, a 401 `Response` when no credential
/// resolves, or the spine's plain-text 500 when a credential read fails.
/// Every hand-mounted route family enters here: the
/// read-only file routes (`account: required, actor: none`), the file
/// mutation routes (which follow it with [`require_acting_admin`]), and
/// `GET /api/server/status`, a spine route shape fuz_app ships ungated. The
/// db-admin browser never enters here: it is the spine's `fuz_db_admin` router,
/// configured at its mount with the role and credential gate the spine enforces.
///
/// `client_ip` is the caller's XFF-resolved address, threaded from each
/// handler's `ClientIp` extension — the shape the spine's own
/// `fuz_db_admin::require_role` takes. The composed router mounts
/// `client_ip_middleware` unconditionally — for any `FUZ_FORGE_TRUSTED_PROXIES`
/// value, the explicit empty opt-out included — so only a bare test router that
/// skips the layer reaches here with the unresolved sentinel.
///
/// # Errors
///
/// Returns the 403 origin refusal `Response` (`Err`) for a disallowed
/// `Origin`, the 401 denial when auth is absent, or the spine's
/// `fuz_auth::CredentialReadFault` 500 when a credential read fails.
#[expect(
    clippy::result_large_err,
    reason = "Err is the ready-to-return axum Response — the crate-wide REST handler idiom"
)]
pub(crate) async fn require_auth(
    gate: &AuthGate,
    headers: &HeaderMap,
    client_ip: &str,
) -> Result<ResolvedAuth, Response> {
    // the bearer leg records `client_ip` as `api_token.last_used_ip`
    gate.preflight(headers, client_ip)
        .await?
        .ok_or_else(auth_required)
}

#[cfg(test)]
mod tests {
    //! [`require_auth`]'s order: the origin check before the credential walk.
    //!
    //! In the composed router the stack's origin layer refuses a foreign page
    //! first, so the in-handler half of the belt is pinned here, over a gate
    //! alone — a `require_auth` that skipped `check_origin` would pass every
    //! cross case behind the stack.

    use std::sync::Arc;

    use axum::http::{HeaderMap, HeaderValue, StatusCode, header};

    use super::require_auth;

    /// A gate over a pool that never connects — `create_pool` only parses the
    /// URL, so a request the origin check refuses never reaches it.
    fn gate() -> fuz_auth::AuthGate {
        fuz_auth::AuthGate {
            pool: fuz_db::create_pool(
                "postgres://route_auth@127.0.0.1:1/none",
                &fuz_db::PoolOptions::default(),
            )
            .expect("a lazy pool"),
            keyring: Arc::new(
                fuz_auth::Keyring::new(&"k".repeat(fuz_auth::keyring::MIN_KEY_LENGTH))
                    .expect("a keyring"),
            ),
            daemon_token_state: None,
            session_cookie_name: crate::router::FUZ_FORGE_SESSION_COOKIE_NAME,
            allowed_origins: fuz_http::AllowedOrigins::parse("http://localhost:*")
                .expect("an allowlist"),
            background_writes: Arc::default(),
        }
    }

    async fn status_and_body(headers: &HeaderMap) -> (StatusCode, serde_json::Value) {
        let response = require_auth(&gate(), headers, fuz_http::UNRESOLVED_CLIENT_IP)
            .await
            .expect_err("no credential resolves here");
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("a body");
        (status, serde_json::from_slice(&bytes).expect("a JSON body"))
    }

    #[tokio::test]
    async fn a_foreign_origin_is_refused_before_the_credential_walk() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://evil.invalid"),
        );
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer secret_fuz_token_unused"),
        );
        let (status, body) = status_and_body(&headers).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body, serde_json::json!({"error": "forbidden_origin"}));
    }

    #[tokio::test]
    async fn an_allowed_or_absent_origin_reaches_the_credential_walk() {
        let mut allowed = HeaderMap::new();
        allowed.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:5173"),
        );
        for headers in [HeaderMap::new(), allowed] {
            let (status, body) = status_and_body(&headers).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(
                body,
                serde_json::json!({"error": "authentication_required"})
            );
        }
    }

    /// The shared checkout-failure mapping answers the spine's flat 503, the
    /// TS twin's `DbCheckoutError` answer — every REST handler's pool checkout
    /// maps through it.
    #[tokio::test]
    async fn a_failed_checkout_answers_the_flat_503() {
        let response = fuz_http::db_unavailable_response_with_source(
            "test",
            &deadpool_postgres::PoolError::Closed,
        );
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("a body");
        assert_eq!(&bytes[..], br#"{"error":"service_unavailable"}"#);
    }
}
