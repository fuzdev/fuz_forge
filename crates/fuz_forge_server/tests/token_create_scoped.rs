//! `fuz_forge_token_create_scoped` over a booted forge and a real database: the
//! rows a mint writes, what the token cap evicts and closes, and when it mints
//! nothing. The Rust twin of
//! `src/test/server/routes/fuz_forge_token_create_scoped_rpc.db.test.ts`.
//!
//! The calls go through the dispatcher rather than the router, so a test can
//! hold a credential resolved before its session was revoked, as a request
//! racing the revoke does.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::sync::Arc;

use fuz_actions::perform_action::PerformActionOptions;
use fuz_auth::account_action_specs::DEFAULT_MAX_TOKENS;
use fuz_auth::{CredentialType, ResolvedAuth};
use fuz_realtime::{ConnectionId, ConnectionIdentity, SignalToken, connection_channel};
use fuz_testing::{
    RpcCall, RpcResult, assert_rpc_ok, dispatch_options, execute_sql, perform_call, query_scalar,
    resolve_test_credential,
};
use serde_json::{Value, json};

use crate::common::bare_db;
use crate::common::files::{Booted, boot};

const CLIENT_IP: &str = "203.0.113.7";
const REPO_ID: &str = "3f8a1c2e-1234-4abc-9def-0123456789ab";

/// A booted forge and its admin's resolved session.
struct Minter {
    forge: Booted,
    options: PerformActionOptions,
    auth: ResolvedAuth,
}

impl Minter {
    async fn new() -> Self {
        let forge = boot(bare_db().await).await;
        let options = PerformActionOptions {
            audit: Arc::clone(&forge.app.backend.audit_emitter),
            connection_closer: forge.app.backend.connection_closer(),
            ..dispatch_options(&forge.pool, fuz_forge_server::actions::all(&forge.app))
        };
        let auth =
            resolve_test_credential(&forge.pool, forge.account_id, CredentialType::Session).await;
        Self {
            forge,
            options,
            auth,
        }
    }

    async fn call(&self, name: &str, template: Value) -> RpcResult {
        let params = json!({
            "name": name,
            "template": template,
            "lifetime": {"kind": "eternal"},
        });
        perform_call(
            &self.options,
            RpcCall {
                client_ip: Some(CLIENT_IP),
                ..RpcCall::new("fuz_forge_token_create_scoped", params, Some(&self.auth))
            },
        )
        .await
    }

    /// Mint a `files_read` token and return its id.
    async fn mint(&self, name: &str) -> String {
        let minted = assert_rpc_ok(
            self.call(name, json!({"kind": "files_read", "filenames": "*"}))
                .await,
        );
        minted["id"].as_str().expect("a token id").to_owned()
    }

    /// Mint up to the account's cap and return the oldest token's id.
    async fn mint_to_the_cap(&self) -> String {
        let mut oldest = None;
        for i in 0..DEFAULT_MAX_TOKENS {
            let id = self.mint(&format!("cap {i}")).await;
            oldest.get_or_insert(id);
        }
        oldest.expect("a cap above zero")
    }

    /// Open a connection authenticated by `token_id`.
    fn connect(&self, token_id: &str) -> ConnectionId {
        let (sender, _receiver) = connection_channel(1024);
        self.forge
            .app
            .backend
            .realtime
            .add_connection(
                sender,
                ConnectionIdentity {
                    account_id: Some(self.forge.account_id),
                    api_token_id: Some(token_id.to_owned()),
                    ..ConnectionIdentity::default()
                },
                SignalToken::new(),
            )
            .id
    }

    fn is_connected(&self, id: ConnectionId) -> bool {
        self.forge.app.backend.realtime.is_registered(id)
    }

    /// Every token, policy and `token_create` audit row, less the columns the
    /// database or the clock fills. Tokens and policies are in id order.
    async fn rows(&self) -> Rows {
        let client = self.forge.pool.get().await.expect("pool.get");
        let query = async |sql: &str| client.query(sql, &[]).await.expect(sql);
        let parse = |text: &str| -> Value { serde_json::from_str(text).expect("stored JSON") };
        Rows {
            tokens: query(
                "SELECT id, account_id, name, scope::text, expires_at IS NULL
                 FROM api_token ORDER BY id",
            )
            .await
            .iter()
            .map(|row| {
                json!({
                    "id": row.get::<_, String>(0),
                    "account_id": row.get::<_, uuid::Uuid>(1),
                    "name": row.get::<_, String>(2),
                    "scope": parse(row.get(3)),
                    "eternal": row.get::<_, bool>(4),
                })
            })
            .collect(),
            policies: query(
                "SELECT api_token_id, policy::text, policy_version, template
                 FROM fuz_forge_api_token_policy ORDER BY api_token_id",
            )
            .await
            .iter()
            .map(|row| {
                json!({
                    "api_token_id": row.get::<_, String>(0),
                    "policy": parse(row.get(1)),
                    "policy_version": row.get::<_, i32>(2),
                    "template": row.get::<_, String>(3),
                })
            })
            .collect(),
            audits: query(
                "SELECT outcome, account_id, actor_id, ip, metadata::text
                 FROM audit_log WHERE event_type = 'token_create' ORDER BY seq",
            )
            .await
            .iter()
            .map(|row| {
                json!({
                    "outcome": row.get::<_, String>(0),
                    "account_id": row.get::<_, Option<uuid::Uuid>>(1),
                    "actor_id": row.get::<_, Option<uuid::Uuid>>(2),
                    "ip": row.get::<_, Option<String>>(3),
                    "metadata": parse(row.get(4)),
                })
            })
            .collect(),
        }
    }
}

/// What a mint writes ([`Minter::rows`]).
#[derive(Debug, Default, PartialEq)]
struct Rows {
    tokens: Vec<Value>,
    policies: Vec<Value>,
    audits: Vec<Value>,
}

impl Rows {
    /// The token ids and the ids the policies name.
    fn ids(&self) -> (Vec<&str>, Vec<&str>) {
        (
            column(&self.tokens, "id"),
            column(&self.policies, "api_token_id"),
        )
    }
}

fn column<'a>(rows: &'a [Value], key: &str) -> Vec<&'a str> {
    rows.iter()
        .map(|row| row[key].as_str().expect("a string column"))
        .collect()
}

/// A mint writes the token, the policy its template derives, and one
/// `token_create` row, and answers the token once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mint_writes_the_token_its_policy_and_one_audit_row() {
    let minter = Minter::new().await;
    let minted = assert_rpc_ok(
        minter
            .call(
                "ci push",
                json!({"kind": "forge_push", "repo_ids": [REPO_ID]}),
            )
            .await,
    );
    let (id, token) = (minted["id"].clone(), minted["token"].clone());
    assert_eq!(
        minted,
        json!({"ok": true, "token": token, "id": id, "name": "ci push", "template": "forge_push"})
    );
    let token_hash = fuz_auth::hash_api_token(token.as_str().expect("the raw token"));
    let stored_id: String = query_scalar(
        &minter.forge.pool,
        "SELECT id FROM api_token WHERE token_hash = $1",
        &[&token_hash],
    )
    .await;
    assert_eq!(stored_id, id);
    assert_eq!(
        minter.rows().await,
        Rows {
            tokens: vec![json!({
                "id": id,
                "account_id": minter.forge.account_id,
                "name": "ci push",
                "scope": {"version": 1, "kind": "methods", "methods": []},
                "eternal": true,
            })],
            policies: vec![json!({
                "api_token_id": id,
                "policy": {"version": 1, "forge": {"push": {REPO_ID: true}}},
                "policy_version": 1,
                "template": "forge_push",
            })],
            audits: vec![json!({
                "outcome": "success",
                "account_id": minter.forge.account_id,
                "actor_id": null,
                "ip": CLIENT_IP,
                "metadata": {"token_id": id, "name": "ci push", "credential_type": "session"},
            })],
        }
    );
}

/// An `admin` token is unnarrowed: a full scope and no policy row.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_admin_mint_writes_no_policy() {
    let minter = Minter::new().await;
    assert_rpc_ok(minter.call("all", json!({"kind": "admin"})).await);
    let rows = minter.rows().await;
    assert_eq!(rows.tokens[0]["scope"]["kind"], "full");
    assert_eq!(rows.policies, Vec::<Value>::new());
}

/// Past the cap the oldest token goes, with its policy row and its live
/// connections, and the others' stay.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mint_past_the_cap_evicts_the_oldest_and_closes_its_connections() {
    let minter = Minter::new().await;
    let oldest = minter.mint_to_the_cap().await;
    let kept = minter
        .rows()
        .await
        .ids()
        .0
        .into_iter()
        .find(|id| *id != oldest)
        .expect("a second token")
        .to_owned();
    let (evicted_connection, kept_connection) = (minter.connect(&oldest), minter.connect(&kept));

    let newest = minter.mint("past the cap").await;

    let rows = minter.rows().await;
    let (tokens, policies) = rows.ids();
    assert_eq!(i64::try_from(tokens.len()), Ok(DEFAULT_MAX_TOKENS));
    assert!(!tokens.contains(&oldest.as_str()));
    assert!(tokens.contains(&newest.as_str()));
    assert_eq!(policies, tokens, "each token kept has its policy row");
    assert!(!minter.is_connected(evicted_connection));
    assert!(minter.is_connected(kept_connection));
}

/// A policy row that can't be stored takes the whole mint with it: no token, no
/// audit row, no eviction, and no connection closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_policy_row_undoes_the_whole_mint() {
    let minter = Minter::new().await;
    let oldest = minter.mint_to_the_cap().await;
    let connection = minter.connect(&oldest);
    let before = minter.rows().await;
    execute_sql(
        &minter.forge.pool,
        "ALTER TABLE fuz_forge_api_token_policy ADD CONSTRAINT refuse_policy
         CHECK (template <> 'files_write') NOT VALID",
        &[],
    )
    .await;

    let refused = minter
        .call("refused", json!({"kind": "files_write", "filenames": "*"}))
        .await;

    let error = refused.expect_err("the policy insert fails");
    assert_eq!(
        serde_json::to_value(&error).expect("the error renders"),
        json!({"code": -32603, "message": fuz_http::INTERNAL_ERROR_MESSAGE})
    );
    assert_eq!(minter.rows().await, before);
    assert!(minter.is_connected(connection));
}

/// A session revoked after the request resolved it mints nothing, and the
/// request is answered as one on a dead credential.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_that_died_since_the_request_resolved_it_mints_nothing() {
    let minter = Minter::new().await;
    execute_sql(
        &minter.forge.pool,
        "DELETE FROM auth_session WHERE account_id = $1",
        &[&minter.forge.account_id],
    )
    .await;
    let error = minter
        .call("raced", json!({"kind": "admin"}))
        .await
        .expect_err("the session is gone");
    assert_eq!(
        serde_json::to_value(&error).expect("the error renders"),
        serde_json::to_value(fuz_http::unauthenticated()).expect("the error renders")
    );
    assert_eq!(minter.rows().await, Rows::default());
}
