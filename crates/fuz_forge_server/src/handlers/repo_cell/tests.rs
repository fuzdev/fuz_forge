use serde_json::{Map, Value, json};

use super::*;

#[test]
fn repo_cell_data_debug_redacts_the_hook_secret_hash() {
    let cell: RepoCellData = serde_json::from_value(json!({
        "slug": "org/repo",
        "name": "repo",
        "default_branch": "main",
        "hook_secret_hash": "hook-secret-Pw6eJ3",
    }))
    .unwrap();
    let rendered = format!("{cell:?}");
    assert!(!rendered.contains("hook-secret-Pw6eJ3"), "{rendered}");
    assert!(rendered.contains("<redacted>"), "{rendered}");
    assert!(rendered.contains("org/repo"), "{rendered}");
}

#[test]
fn repo_cell_data_requires_slug_name_default_branch_hook_secret_hash() {
    // A complete cell parses. The push facts are all optional.
    let full = json!({
        "slug": "org/repo",
        "name": "repo",
        "default_branch": "main",
        "hook_secret_hash": "s3cr3t",
    });
    assert!(serde_json::from_value::<RepoCellData>(full).is_ok());

    // Missing any required field narrows to a parse error — the read sites
    // map that to a skipped (list) / 404 (view) cell, matching the TS
    // `narrow_repo_cell_data` null-on-missing for the same four fields.
    for missing in ["slug", "name", "default_branch", "hook_secret_hash"] {
        let mut obj = Map::new();
        for k in ["slug", "name", "default_branch", "hook_secret_hash"] {
            if k != missing {
                obj.insert(k.into(), Value::String("x".into()));
            }
        }
        assert!(
            serde_json::from_value::<RepoCellData>(Value::Object(obj)).is_err(),
            "cell missing `{missing}` must fail to parse",
        );
    }
}

/// The stamps the forge mints are wire timestamps or absent; a cell holding
/// another string fails to narrow and is skipped, as the TS narrow does.
#[test]
fn repo_cell_data_stamps_are_wire_timestamps() {
    let with = |key: &str, value: Value| {
        let mut obj = json!({
            "slug": "org/repo",
            "name": "repo",
            "default_branch": "main",
            "hook_secret_hash": "s3cr3t",
        });
        obj[key] = value;
        serde_json::from_value::<RepoCellData>(obj)
    };
    for key in ["seed_completed_at", "last_pushed_at"] {
        assert!(with(key, json!("2026-01-01T00:00:00Z")).is_ok(), "{key}");
        assert!(with(key, Value::Null).is_ok(), "{key}");
        for bad in [
            "yesterday",
            "2026-01-01T00:00:00+00:00",
            "2026-01-01T00:00:00.123Z",
        ] {
            assert!(with(key, json!(bad)).is_err(), "{key} {bad}");
        }
    }
}

#[test]
fn hash_hook_secret_is_the_bare_lowercase_blake3_hex() {
    // The BLAKE3 test vector for "abc" — the TS twin hashes the same UTF-8
    // bytes through `hash_blake3`.
    assert_eq!(
        hash_hook_secret("abc"),
        "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85"
    );
}

#[test]
fn a_cell_holding_only_a_plaintext_hook_secret_does_not_narrow() {
    // A cell carrying a plaintext `hook_secret` and no digest reads as
    // missing (re-create the repo, or reset the dev database), never as a
    // cell whose callbacks compare against plaintext.
    let legacy = json!({
        "slug": "org/repo",
        "name": "repo",
        "default_branch": "main",
        "hook_secret": "s3cr3t",
    });
    assert!(serde_json::from_value::<RepoCellData>(legacy).is_err());
}

/// A malformed repo cell on the read path is **skipped with a warning**,
/// not dropped silently — the TS twin's posture (`log.warn` + `continue`
/// on list, `log.warn` + 404 on get). The log line itself is asserted, since the
/// skip alone is indistinguishable from a silent drop.
///
/// Also pins the two ways a cell is unusable — a `data` that fails the
/// [`RepoCellData`] narrow and a `NULL` `cell.path` — and that the caller
/// chooses the message, so the list's "skipping" line never appears on the
/// `get` path (which answers `not_found` instead of skipping past anything).
#[test]
fn a_malformed_repo_cell_is_skipped_with_a_warning() {
    const WELL_FORMED_DATA: &str =
        r#"{"slug":"org/repo","name":"repo","default_branch":"main","hook_secret_hash":"s"}"#;
    // no `hook_secret_hash`, which fails the narrow
    const MALFORMED_DATA: &str = r#"{"slug":"org/repo","name":"repo","default_branch":"main"}"#;
    let id = Uuid::nil();
    let log = fuz_testing::LogCapture::start();
    let convert = |method: &str, message: &str, data_text: &str, path: Option<&str>| {
        repo_cell_to_output(
            method,
            message,
            RepoCellRow {
                id,
                path: path.map(str::to_owned),
                data_text: data_text.to_owned(),
                created_at: "2026-01-01T00:00:00Z".to_owned(),
                updated_at: "2026-01-01T00:00:00Z".to_owned(),
            },
        )
    };

    // Positive control: a well-formed cell converts, and logs nothing.
    let ok = convert(
        "fuz_forge_repo_find",
        REPO_CELL_SKIPPED_MESSAGE,
        WELL_FORMED_DATA,
        Some("repos/org/repo"),
    );
    assert!(ok.is_some(), "a well-formed cell must convert");
    assert_eq!(log.events(), [], "the happy path must log nothing");

    for (method, message, data_text, path, logged_path) in [
        // a `data` that fails the narrow
        (
            "fuz_forge_repo_find",
            REPO_CELL_SKIPPED_MESSAGE,
            MALFORMED_DATA,
            Some("repos/org/repo"),
            "repos/org/repo",
        ),
        // a path that would forge a second line stays in its field
        (
            "fuz_forge_repo_find",
            REPO_CELL_SKIPPED_MESSAGE,
            MALFORMED_DATA,
            Some("repos/org/repo\nWARN forged"),
            "repos/org/repo\nWARN forged",
        ),
        // A `NULL` `cell.path` takes the same exit even with well-formed
        // `data` — the TS gate is `!data || cell.path === null`, and a repo
        // cell with no `repos/<slug>` address can't be looked up by slug,
        // cloned, or resynced.
        (
            "fuz_forge_repo_find",
            REPO_CELL_SKIPPED_MESSAGE,
            WELL_FORMED_DATA,
            None,
            "null",
        ),
        // The `get` caller's message is its own — it 404s rather than
        // skipping, so its line must not claim a skip (the TS twin's two
        // distinct `log.warn` strings).
        (
            "fuz_forge_repo_get",
            REPO_CELL_MALFORMED_MESSAGE,
            WELL_FORMED_DATA,
            None,
            "null",
        ),
    ] {
        let output = convert(method, message, data_text, path);
        assert!(output.is_none(), "an unusable cell must be skipped");
        let events = log.take_at(tracing::Level::WARN);
        assert_eq!(events.len(), 1, "{events:#?}");
        let event = &events[0];
        assert_eq!(event.message, message);
        assert_eq!(event.field("method"), Some(method));
        assert_eq!(event.field("cell_id"), Some(id.to_string().as_str()));
        assert_eq!(event.field("path"), Some(logged_path));
    }
}
