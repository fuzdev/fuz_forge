//! What `fuzf repo log`, `show` and `refs` print of a repo, through the real
//! binary: a pusher chose the text, and it drives no terminal.
#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::io::{BufRead as _, BufReader, Read as _, Write as _};
use std::process::Command;

use serde_json::{Value, json};

const ID: &str = "0b0e7a52-7f0a-4c53-9a3c-6d1f0f1d2a3b";
const SHA: &str = "28f2aa739ed4f4430d6d7cbe7392e66f1360457e";
const DATE: &str = "2026-01-01T00:00:00+00:00";

/// The stdout of `fuzf repo <args>` against a forge whose RPC answers `result`.
fn repo_stdout(args: &[&str], result: &Value) -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("addr"));
    let body = json!({"jsonrpc": "2.0", "id": 1, "result": result}).to_string();
    // Detached: it answers one request, or ends with the test process.
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut length = 0;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':')
                && name.eq_ignore_ascii_case("content-length")
            {
                length = value.trim().parse().unwrap();
            }
        }
        reader.read_exact(&mut vec![0; length]).unwrap();
        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close";
        let answer = format!("{head}\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        stream.write_all(answer.as_bytes()).unwrap();
    });
    let out = Command::new(env!("CARGO_BIN_EXE_fuzf"))
        .arg("repo")
        .args(args)
        .current_dir(std::env::temp_dir())
        .env("HOME", std::env::temp_dir())
        .env_remove("FUZ_FORGE_HOME")
        .env("FUZ_FORGE_TOKEN", "secret_fuz_token_abc")
        .env("FUZ_FORGE_BASE_URL", url)
        .output()
        .expect("spawn fuzf");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).expect("UTF-8")
}

/// A commit as `fuz_forge_repo_log` answers it.
fn log_commit(subject: &str, author_name: &str) -> Value {
    json!({
        "sha": SHA,
        "short_sha": "28f2aa7",
        "subject": subject,
        "author_name": author_name,
        "author_email": "a@fuz.dev",
        "author_date": DATE,
        "parents": [],
    })
}

#[test]
fn log_prints_the_whole_cursor() {
    let cursor = format!("{SHA}:1");
    let result = json!({"commits": [log_commit("s", "A")], "next_cursor": cursor, "ref": "main"});
    let stdout = repo_stdout(&["log", ID], &result);
    assert!(
        stdout.ends_with(&format!("\n--cursor {cursor} for next page\n")),
        "{stdout}"
    );
}

#[test]
fn log_escapes_what_a_commit_says() {
    let commit = log_commit("fix\u{1b}[1A\u{1b}[2K", "A\u{202e}b");
    let result = json!({"commits": [commit], "next_cursor": null, "ref": "a\u{9b}b"});
    assert_eq!(
        repo_stdout(&["log", ID], &result),
        format!(
            "log of a\\u{{9b}}b\n\n  28f2aa7  fix\\u{{1b}}[1A\\u{{1b}}[2K\n         \
             A\\u{{202e}}b · {DATE}\n"
        )
    );
}

#[test]
fn show_escapes_what_a_commit_says_and_keeps_its_lines() {
    let commit = json!({
        "sha": SHA,
        "short_sha": "28f2aa7",
        "subject": "s\u{1b}]0;x\u{7}",
        "author_name": "A\u{8}",
        "author_email": "a\u{9b}@fuz.dev",
        "author_date": DATE,
        "committer_name": "C\rc",
        "committer_email": "c\u{1b}@fuz.dev",
        "committer_date": DATE,
        "parents": [],
        "body": "one\r\n\n\ttwo\u{1b}[8m\r\r\n",
    });
    let result = json!({"commit": commit, "diff": {"text": "+a\tb", "truncated": false}});
    assert_eq!(
        repo_stdout(&["show", ID, SHA], &result),
        format!(
            "commit {SHA}\nAuthor:    A\\u{{8}} <a\\u{{9b}}@fuz.dev>  {DATE}\n\
             Committer: C\\rc <c\\u{{1b}}@fuz.dev>  {DATE}\n\n    s\\u{{1b}}]0;x\\u{{7}}\n\n    \
             one\n    \n    \ttwo\\u{{1b}}[8m\\r\n    \n\n+a\tb\n"
        )
    );
}

#[test]
fn refs_escapes_a_name() {
    // git refuses the ASCII controls in a ref name, and no others
    let refs = json!([{
        "name": "refs/heads/a\u{9b}2Kb",
        "object_type": "commit",
        "sha": SHA,
        "target_sha": "",
        "committer_date": DATE,
    }, {
        "name": "refs/tags/v\u{202e}1",
        "object_type": "commit",
        "sha": SHA,
        "target_sha": "",
        "committer_date": "",
    }]);
    let result = json!({"refs": refs, "default_branch": "a\u{9b}2Kb"});
    assert_eq!(
        repo_stdout(&["refs", ID], &result),
        format!(
            "BRANCHES\n  28f2aa739ed4  a\\u{{9b}}2Kb (default)  {DATE}\n\nTAGS\n  \
             28f2aa739ed4  v\\u{{202e}}1\n"
        )
    );
}

#[test]
fn json_escapes_what_does_not_print_and_keeps_the_value() {
    let commit = log_commit("a\u{9b}2K\u{7f}\u{202e}b\u{e0041} \u{e9}\n\"", "A");
    let result = json!({"commits": [commit], "next_cursor": null, "ref": "main"});
    let stdout = repo_stdout(&["log", ID, "--json"], &result);
    assert!(
        stdout.contains(r#""a\u009b2K\u007f\u202eb\udb40\udc41 é\n\"""#),
        "{stdout:?}"
    );
    assert_eq!(serde_json::from_str::<Value>(&stdout).unwrap(), result);
}
