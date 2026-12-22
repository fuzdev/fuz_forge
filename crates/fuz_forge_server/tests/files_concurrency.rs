//! The file store's writes under concurrent writers of one file — the Rust
//! twin of `src/test/server/routes/files.concurrency.db.test.ts`.
//!
//! An upload reads its file's cell inside its write's transaction and decides
//! there: `unchanged`, update, or create — create as well when its update
//! matches no row because a delete committed since the read. A create that
//! loses the path to a concurrent upload (the live-path unique index) is
//! retried once in a fresh transaction, which reads the winner's cell. A
//! delete reads and soft-deletes in one transaction and answers 404 when a
//! concurrent delete won.
//!
//! The competing write lands mid-stream, from the request body itself, on
//! every engine; or it is held uncommitted until the request's write waits on
//! it — the unique index, or the row it would update — and committed then
//! (`fuz_testing::race!`), which needs PostgreSQL's locks. The TS twin lands
//! its competitor right after the in-transaction read instead.
//!
//! A second lost create (the 409 `cell_path_taken`) has no deterministic seam
//! here: `race!` holds one competitor, and the retry's read and create follow
//! the first loss with nothing to wait on between them. So that case stands
//! in a `BEFORE INSERT` trigger that answers every create at the path with
//! the unique violation two lost races would raise — PostgreSQL only, as
//! pglet has no triggers. The TS twin drives the real two-race sequence
//! through its in-transaction seam.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use crate::common::files::{Booted, body_json, boot};
use axum::body::{Body, Bytes};
use axum::http::StatusCode;
use futures::StreamExt as _;
use serde_json::{Value, json};

/// Soft-delete the live cell at `files/<filename>`, as a delete writes it.
const DELETE_SQL: &str =
    "UPDATE cell SET deleted_at = NOW(), updated_at = NOW() WHERE path = $1 AND deleted_at IS NULL";

/// Create a live file cell at `files/<filename>` holding `$2` as its hash, as
/// a concurrent upload's create writes it.
const CREATE_SQL: &str = "INSERT INTO cell (path, kind, data) \
     VALUES ($1, 'file', jsonb_build_object('content_type', 'text/plain', 'size', 1, 'blake3', $2::text))";

/// A file's `cell.path`.
fn path(filename: &str) -> String {
    format!("files/{filename}")
}

/// The fact hash a file cell holds for `bytes` (`blake3:<hex>`).
fn blake3_of(bytes: &[u8]) -> String {
    fuz_crypto::ContentHash::blake3(bytes).to_prefixed()
}

impl Booted {
    /// Every cell ever written at `files/<filename>`, live or not, oldest
    /// first, as `(live, blake3)`.
    async fn cells_at(&self, filename: &str) -> Vec<(bool, String)> {
        self.pool
            .get()
            .await
            .expect("pool.get")
            .query(
                "SELECT deleted_at IS NULL, data->>'blake3' FROM cell WHERE path = $1
                 ORDER BY created_at, id",
                &[&path(filename)],
            )
            .await
            .expect("read the cells")
            .iter()
            .map(|row| (row.get(0), row.get(1)))
            .collect()
    }

    async fn upload(&self, filename: &str, bytes: &'static [u8]) -> (StatusCode, Value) {
        let response = self
            .request("POST", filename, Body::from(Bytes::from_static(bytes)))
            .await;
        (response.status(), body_json(response).await)
    }
}

/// An upload whose file is deleted while its body streams creates it — not a
/// 200 `updated` with no live cell, the write lost.
#[tokio::test]
async fn an_upload_whose_file_is_deleted_while_it_streams_creates_it() {
    let booted = boot(crate::common::bare_db().await).await;
    let (status, _) = booted.upload("gone.txt", b"first").await;
    assert_eq!(status, StatusCode::OK);

    // the body's first chunk, then the delete, committed on the pool, then its end
    let pool = booted.pool.pool().clone();
    let body = futures::stream::once(async { Ok::<_, std::io::Error>(Bytes::from_static(b"sec")) })
        .chain(futures::stream::once(async move {
            pool.get()
                .await
                .expect("pool.get")
                .execute(DELETE_SQL, &[&path("gone.txt")])
                .await
                .expect("delete the cell");
            Ok(Bytes::from_static(b"ond"))
        }));
    let response = booted
        .request("POST", "gone.txt", Body::from_stream(body))
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_json(response).await["status"], json!("created"));
    assert_eq!(
        booted.cells_at("gone.txt").await,
        vec![(false, blake3_of(b"first")), (true, blake3_of(b"second"))]
    );
}

/// Two first uploads of one name: the competitor's create is held
/// uncommitted, so the upload reads no cell and its create waits on the
/// unique index; once the competitor commits, the create conflicts, and the
/// retry reads the competitor's cell and updates it — 200 `updated`, one live
/// cell.
#[tokio::test]
#[ignore = "postgres-only: waits on an uncommitted create"]
async fn two_first_uploads_of_one_name_both_land() {
    let booted = boot(crate::common::bare_postgres_db().await).await;
    let competitor = blake3_of(b"winner");
    let (played, answer, _) = fuz_testing::race!(
        booted.pool.pool(),
        first: |tx| async {
            tx.execute(CREATE_SQL, &[&path("both.txt"), &competitor]).await
        },
        second: booted.upload("both.txt", b"loser").await
    );
    played.expect("the competing create");
    let (status, body) = answer;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["status"], json!("updated"));
    assert_eq!(
        booted.cells_at("both.txt").await,
        vec![(true, blake3_of(b"loser"))]
    );
}

/// An upload whose file is deleted after its in-transaction read: the delete
/// is held uncommitted, so the upload reads the live cell and its update
/// waits on the row; once the delete commits, the update matches no row and
/// the upload creates the cell — 200 `created`.
#[tokio::test]
#[ignore = "postgres-only: waits on an uncommitted delete"]
async fn an_upload_whose_file_is_deleted_after_its_read_creates_it() {
    let booted = boot(crate::common::bare_postgres_db().await).await;
    let (status, _) = booted.upload("gone.txt", b"first").await;
    assert_eq!(status, StatusCode::OK);
    let (played, answer, _) = fuz_testing::race!(
        booted.pool.pool(),
        first: |tx| async { tx.execute(DELETE_SQL, &[&path("gone.txt")]).await },
        second: booted.upload("gone.txt", b"second").await
    );
    assert_eq!(played.expect("the competing delete"), 1);
    let (status, body) = answer;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["status"], json!("created"));
    assert_eq!(
        booted.cells_at("gone.txt").await,
        vec![(false, blake3_of(b"first")), (true, blake3_of(b"second"))]
    );
}

/// A delete racing a delete: the other is held uncommitted, so this one reads
/// the live cell and its delete waits on the row; once the other commits,
/// this delete matches no row — 404 `file_not_found`, not a second 200.
#[tokio::test]
#[ignore = "postgres-only: waits on an uncommitted delete"]
async fn a_delete_that_loses_to_a_concurrent_delete_is_a_miss() {
    let booted = boot(crate::common::bare_postgres_db().await).await;
    let (status, _) = booted.upload("once.txt", b"bytes").await;
    assert_eq!(status, StatusCode::OK);
    let (played, response, _) = fuz_testing::race!(
        booted.pool.pool(),
        first: |tx| async { tx.execute(DELETE_SQL, &[&path("once.txt")]).await },
        second: booted.request("DELETE", "once.txt", Body::empty()).await
    );
    assert_eq!(played.expect("the competing delete"), 1);
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        body_json(response).await,
        json!({"error": "file_not_found", "message": "File not found"})
    );
}

/// An upload whose create loses the path twice — the first attempt and its
/// retry — answers 409 `cell_path_taken` and writes no cell. One loss would
/// be retried, so the 409 is the second. A trigger raises
/// the unique violation (SQLSTATE 23505) for every create at the path, what
/// two concurrent winners would raise (module doc).
#[tokio::test]
#[ignore = "postgres-only: a trigger stands in for two lost races"]
async fn an_upload_that_loses_the_path_twice_answers_409() {
    let booted = boot(crate::common::bare_postgres_db().await).await;
    booted
        .pool
        .get()
        .await
        .expect("pool.get")
        .batch_execute(
            "CREATE FUNCTION path_taken() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
               RAISE unique_violation USING MESSAGE = 'duplicate key value violates unique constraint \"idx_cell_path_unique\"';
             END $$;
             CREATE TRIGGER path_taken BEFORE INSERT ON cell
               FOR EACH ROW WHEN (NEW.path = 'files/taken.txt') EXECUTE FUNCTION path_taken();",
        )
        .await
        .expect("install the trigger");
    let (status, body) = booted.upload("taken.txt", b"mine").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body, json!({"error": "cell_path_taken"}));
    assert_eq!(booted.cells_at("taken.txt").await, Vec::new());
}
