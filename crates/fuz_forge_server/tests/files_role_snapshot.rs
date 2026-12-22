//! The file store's mutations held to the acting actor's authority — the Rust
//! twin of `src/test/server/routes/files.role_snapshot.db.test.ts`.
//!
//! The `admin` gate reads the resolved acting actor's own grants, so a persona
//! without `admin` is refused even when a sibling actor on its account holds
//! it. Upload and delete write their cell in a transaction of their own and
//! reconfirm that actor's whole role snapshot under lock last before its
//! commit (`fuz_auth::route_helpers::reconfirm_route_role_snapshot`). A revoke of any grant of
//! the snapshot — `admin` or another role — that commits after the gate read
//! it refuses the write 403 `role_revoked`, rolls the cell write back, and
//! leaves one `role_snapshot_refused` audit row naming the route in the TS
//! form.
//!
//! The upload's revoke lands mid-stream, from the request body itself, so it
//! runs on every engine. The delete has no such seam: its revoke is held
//! uncommitted until the delete's reconfirm waits on it (`fuz_testing::race!`),
//! which needs PostgreSQL's row locks.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use crate::common::COOKIE_KEYS;
use crate::common::files::{Booted, body_json, boot};
use axum::body::{Body, Bytes};
use axum::http::StatusCode;
use futures::StreamExt as _;
use fuz_forge_server::router::FUZ_FORGE_SESSION_COOKIE_NAME;
use fuz_testing::{
    grant_role, grant_scoped_role, mint_session_cookie, seed_account_actor, seed_extra_actor,
};
use serde_json::{Value, json};
use uuid::Uuid;

const FILE_ROUTE_PATTERN: &str = "/api/fuz_forge/files/:filename{.+}";

/// A role the acting admin also holds that the file routes never gate on —
/// in the snapshot all the same. The role registry is not consulted by a
/// grant row, so any name serves.
const OTHER_ROLE: &str = "participant";

/// The revoke as both spines write one: the revokee's account row, then the
/// grant, stamped with its revoker.
const LOCK_ACCOUNT_SQL: &str = "SELECT id FROM account WHERE id = $1 FOR NO KEY UPDATE";
const REVOKE_SQL: &str = "UPDATE role_grant SET revoked_at = NOW(), revoked_by = $2 WHERE id = $1";

impl Booted {
    /// Every `role_snapshot_refused` row, once the emitter's pool writes land.
    async fn refusal_rows(&self) -> Vec<(Option<Uuid>, Option<Uuid>, Value)> {
        self.app.backend.audit_emitter.drain_inflight().await;
        self.pool
            .get()
            .await
            .expect("pool.get")
            .query(
                "SELECT actor_id, account_id, metadata::text FROM audit_log
                 WHERE event_type = 'role_snapshot_refused' AND outcome = 'failure' ORDER BY seq",
                &[],
            )
            .await
            .expect("read the audit rows")
            .iter()
            .map(|row| {
                let metadata: String = row.get(2);
                (
                    row.get(0),
                    row.get(1),
                    serde_json::from_str(&metadata).expect("metadata is JSON"),
                )
            })
            .collect()
    }

    fn expected_refusal(
        &self,
        method: &str,
        revoked_grant_id: Uuid,
    ) -> Vec<(Option<Uuid>, Option<Uuid>, Value)> {
        vec![(
            Some(self.actor_id),
            Some(self.account_id),
            json!({
                "surface": "route",
                "name": format!("{method} {FILE_ROUTE_PATTERN}"),
                "revoked_grant_ids": [revoked_grant_id.to_string()],
            }),
        )]
    }

    /// An upload body whose first chunk is sent, then `grant_id` revoked and
    /// the revoke committed on the pool, then its last chunk — a revoke after
    /// the gate admitted the upload, before its cell write.
    fn body_revoking(&self, grant_id: Uuid) -> Body {
        let pool = self.pool.pool().clone();
        let (account_id, revoker_id) = (self.account_id, self.revoker_id);
        Body::from_stream(
            futures::stream::once(async { Ok::<_, std::io::Error>(Bytes::from_static(b"a")) })
                .chain(futures::stream::once(async move {
                    let mut client = pool.get().await.expect("pool.get");
                    let tx = client.transaction().await.expect("begin");
                    tx.query(LOCK_ACCOUNT_SQL, &[&account_id])
                        .await
                        .expect("lock the account");
                    tx.execute(REVOKE_SQL, &[&grant_id, &revoker_id])
                        .await
                        .expect("revoke");
                    tx.commit().await.expect("commit the revoke");
                    Ok(Bytes::from_static(b"b"))
                })),
        )
    }
}

/// An upload whose acting actor's `admin` grant is revoked while its body
/// streams — after the gate admitted it, before its cell write — is refused
/// 403 `role_revoked`, writes no cell, and leaves the one refusal row.
#[tokio::test]
async fn an_upload_across_a_revoke_of_the_admitting_grant_is_refused() {
    let booted = boot(crate::common::bare_db().await).await;
    let response = booted
        .request("POST", "revoked.txt", booted.body_revoking(booted.grant_id))
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(body_json(response).await, json!({"error": "role_revoked"}));
    assert_eq!(
        booted.cell_live("revoked.txt").await,
        None,
        "the cell write rolled back"
    );
    assert_eq!(
        booted.refusal_rows().await,
        booted.expected_refusal("POST", booted.grant_id)
    );
}

/// An identical re-upload — `unchanged`, no cell write — by an admin whose
/// grant is revoked while it streams is refused 403 `role_revoked` too: its
/// transaction commits, so it is held to the snapshot as a write is. It
/// answered 200 when the hash was compared before the transaction.
#[tokio::test]
async fn an_unchanged_upload_across_a_revoke_of_the_admitting_grant_is_refused() {
    let booted = boot(crate::common::bare_db().await).await;
    // the bytes `body_revoking` sends
    let first = booted.request("POST", "same.txt", Body::from("ab")).await;
    assert_eq!(first.status(), StatusCode::OK);
    let response = booted
        .request("POST", "same.txt", booted.body_revoking(booted.grant_id))
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(body_json(response).await, json!({"error": "role_revoked"}));
    assert_eq!(booted.cell_live("same.txt").await, Some(true));
    assert_eq!(
        booted.refusal_rows().await,
        booted.expected_refusal("POST", booted.grant_id)
    );
}

/// The snapshot is every grant the acting actor was admitted holding, not only
/// the `admin` one the gate checked: a revoke of another of its grants while
/// the upload streams refuses the write too, as on the TS twin.
#[tokio::test]
async fn an_upload_across_a_revoke_of_another_grant_of_the_acting_actor_is_refused() {
    let booted = boot(crate::common::bare_db().await).await;
    let other_grant_id = grant_role(&booted.pool, booted.actor_id, OTHER_ROLE).await;
    let response = booted
        .request("POST", "revoked.txt", booted.body_revoking(other_grant_id))
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(body_json(response).await, json!({"error": "role_revoked"}));
    assert_eq!(
        booted.cell_live("revoked.txt").await,
        None,
        "the cell write rolled back"
    );
    assert_eq!(
        booted.refusal_rows().await,
        booted.expected_refusal("POST", other_grant_id)
    );
}

/// The `admin` gate reads the acting actor's own grants: a persona without
/// `admin` is refused 403 `insufficient_permissions` on upload and delete,
/// though a sibling actor on its account holds `admin`, and the sibling
/// acting is admitted.
#[tokio::test]
async fn a_persona_without_admin_is_refused_though_a_sibling_holds_it() {
    let booted = boot(crate::common::bare_db().await).await;
    let persona_id = seed_extra_actor(&booted.pool, booted.account_id, "persona").await;
    let as_persona = |filename: &str| format!("{filename}?acting={persona_id}");
    let as_admin = |filename: &str| format!("{filename}?acting={}", booted.actor_id);

    let refused = booted
        .request("POST", &as_persona("persona.txt"), Body::from("bytes"))
        .await;
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        body_json(refused).await,
        json!({"error": "insufficient_permissions", "required_roles": ["admin"]})
    );
    assert_eq!(booted.cell_live("persona.txt").await, None);

    let uploaded = booted
        .request("POST", &as_admin("kept.txt"), Body::from("bytes"))
        .await;
    assert_eq!(uploaded.status(), StatusCode::OK, "the admin sibling acts");

    let refused = booted
        .request("DELETE", &as_persona("kept.txt"), Body::empty())
        .await;
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        body_json(refused).await,
        json!({"error": "insufficient_permissions", "required_roles": ["admin"]})
    );
    assert_eq!(booted.cell_live("kept.txt").await, Some(true));
    assert_eq!(booted.refusal_rows().await, Vec::new());
}

/// The control for the case above: the same streamed upload with no revoke
/// commits its cell and leaves no refusal row.
#[tokio::test]
async fn an_upload_with_its_grant_standing_commits() {
    let booted = boot(crate::common::bare_db().await).await;
    let body = futures::stream::iter([
        Ok::<_, std::io::Error>(Bytes::from_static(b"a")),
        Ok(Bytes::from_static(b"b")),
    ]);
    let response = booted
        .request("POST", "kept.txt", Body::from_stream(body))
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(booted.cell_live("kept.txt").await, Some(true));
    assert_eq!(booted.refusal_rows().await, Vec::new());
}

/// A delete whose admin grant is revoked by a transaction that commits while
/// the delete's reconfirm waits on it is refused 403 `role_revoked`, the cell
/// kept, and leaves the one refusal row.
#[tokio::test]
#[ignore = "postgres-only: observes a lock wait"]
async fn a_delete_across_a_revoke_of_the_admitting_grant_is_refused() {
    let booted = boot(crate::common::bare_postgres_db().await).await;
    let uploaded = booted
        .request("POST", "kept.txt", Body::from("kept bytes"))
        .await;
    assert_eq!(uploaded.status(), StatusCode::OK);

    let (account_id, grant_id, revoker_id) =
        (booted.account_id, booted.grant_id, booted.revoker_id);
    let (played, response, _) = fuz_testing::race!(
        booted.pool.pool(),
        first: |tx| async {
            tx.query(LOCK_ACCOUNT_SQL, &[&account_id]).await?;
            tx.execute(REVOKE_SQL, &[&grant_id, &revoker_id]).await
        },
        second: booted.request("DELETE", "kept.txt", Body::empty()).await
    );
    played.expect("the revoke");
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(body_json(response).await, json!({"error": "role_revoked"}));
    assert_eq!(
        booted.cell_live("kept.txt").await,
        Some(true),
        "the soft-delete rolled back"
    );
    assert_eq!(
        booted.refusal_rows().await,
        booted.expected_refusal("DELETE", booted.grant_id)
    );
}

/// The role gate counts only a **global** `admin` grant: an account whose one
/// `admin` grant is scoped is refused 403 `insufficient_permissions` on upload
/// and delete, as the TS twin's `roles: ['admin']` refuses it.
#[tokio::test]
async fn a_scoped_admin_grant_alone_is_refused() {
    let booted = boot(crate::common::bare_db().await).await;
    let uploaded = booted
        .request("POST", "kept.txt", Body::from("bytes"))
        .await;
    assert_eq!(uploaded.status(), StatusCode::OK);

    let (account_id, actor_id) = seed_account_actor(&booted.pool, "files_scoped_admin").await;
    grant_scoped_role(
        &booted.pool,
        actor_id,
        fuz_auth::ROLE_ADMIN,
        "space",
        Uuid::new_v4(),
    )
    .await;
    let keyring = fuz_auth::Keyring::new(COOKIE_KEYS).expect("a keyring");
    let cookie = mint_session_cookie(
        &booted.pool,
        &keyring,
        account_id,
        FUZ_FORGE_SESSION_COOKIE_NAME,
    )
    .await;
    let insufficient = json!({"error": "insufficient_permissions", "required_roles": ["admin"]});

    let refused = booted
        .request_as(&cookie, "POST", "scoped.txt", Body::from("bytes"))
        .await;
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    assert_eq!(body_json(refused).await, insufficient);
    assert_eq!(booted.cell_live("scoped.txt").await, None);

    let refused = booted
        .request_as(&cookie, "DELETE", "kept.txt", Body::empty())
        .await;
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    assert_eq!(body_json(refused).await, insufficient);
    assert_eq!(booted.cell_live("kept.txt").await, Some(true));
}

/// A two-actor account that omits `acting` is answered 400 `actor_required`
/// with the actors to pick from, on upload and delete — the authorization
/// phase runs ahead of the role gate, and never picks for the caller.
#[tokio::test]
async fn an_omitted_acting_on_a_two_actor_account_is_actor_required() {
    let booted = boot(crate::common::bare_db().await).await;
    let uploaded = booted
        .request("POST", "kept.txt", Body::from("bytes"))
        .await;
    assert_eq!(uploaded.status(), StatusCode::OK);
    let persona_id = seed_extra_actor(&booted.pool, booted.account_id, "persona").await;

    for (method, filename, body) in [
        ("POST", "unpicked.txt", Body::from("bytes")),
        ("DELETE", "kept.txt", Body::empty()),
    ] {
        let response = booted.request(method, filename, body).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{method}");
        let body = body_json(response).await;
        assert_eq!(body["error"], json!("actor_required"), "{method}: {body}");
        let mut available: Vec<String> = body["available"]
            .as_array()
            .expect("the available list")
            .iter()
            .map(|actor| actor["id"].as_str().expect("an actor id").to_owned())
            .collect();
        available.sort();
        let mut expected = vec![booted.actor_id.to_string(), persona_id.to_string()];
        expected.sort();
        assert_eq!(available, expected, "{method}");
    }
    assert_eq!(booted.cell_live("unpicked.txt").await, None);
    assert_eq!(booted.cell_live("kept.txt").await, Some(true));
}
