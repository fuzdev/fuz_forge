//! An upload whose body breaks off, over a real socket: the server logs it as
//! a warning, since the client or its connection ended it, stores nothing, and
//! answers the 500 where the client can still read one.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::net::SocketAddr;
use std::time::Duration;

use fuz_testing::{LogCapture, query_scalar, serve_router};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tracing::Level;

use crate::common::bare_db;
use crate::common::files::boot;

/// How long a log line or an answer may take.
const WAIT: Duration = Duration::from_secs(10);

/// Start an upload that declares more bytes than it sends. It returns once the
/// server reads the body: hyper writes `100 Continue` at the first read.
async fn start_upload(addr: SocketAddr, cookie: &str, filename: &str) -> TcpStream {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let head = format!(
        "POST /api/fuz_forge/files/{filename} HTTP/1.1\r\n\
         Host: 127.0.0.1\r\n\
         Cookie: {cookie}\r\n\
         Content-Type: application/octet-stream\r\n\
         Content-Length: 1000\r\n\
         Expect: 100-continue\r\n\r\n"
    );
    stream
        .write_all(head.as_bytes())
        .await
        .expect("send the head");
    let expected = b"HTTP/1.1 100 Continue\r\n\r\n";
    let mut answered = vec![0; expected.len()];
    tokio::time::timeout(WAIT, stream.read_exact(&mut answered))
        .await
        .expect("the server reads the body")
        .expect("read the interim answer");
    assert_eq!(answered, expected, "{}", String::from_utf8_lossy(&answered));
    stream.write_all(b"part of it").await.expect("send a part");
    stream
}

/// How a client leaves an upload unfinished.
#[derive(Clone, Copy, Debug)]
enum Cut {
    /// It ends its side and still reads.
    HalfClose,
    Close,
    /// The connection is reset, as when the client dies with bytes unread.
    Reset,
}

#[tokio::test]
async fn a_broken_off_upload_is_a_warning() {
    let booted = boot(bare_db().await).await;
    let log = LogCapture::start();
    let served = serve_router(booted.router).await;
    for cut in [Cut::HalfClose, Cut::Close, Cut::Reset] {
        let mut stream = start_upload(served.addr, &booted.cookie, "cut.bin").await;
        match cut {
            Cut::HalfClose => {
                stream.shutdown().await.expect("end the sending side");
                let mut answer = String::new();
                tokio::time::timeout(WAIT, stream.read_to_string(&mut answer))
                    .await
                    .expect("an answer")
                    .expect("read the answer");
                assert!(answer.starts_with("HTTP/1.1 500 "), "{answer}");
                assert!(
                    answer.ends_with(r#"{"error":"internal_error"}"#),
                    "{answer}"
                );
            }
            Cut::Close => drop(stream),
            Cut::Reset => {
                stream.set_zero_linger().expect("reset at the close");
                drop(stream);
            }
        }

        // the request's last line, written once the handler has answered
        tokio::time::timeout(WAIT, async {
            while !log
                .events()
                .iter()
                .any(|event| event.message == "finished processing request")
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{cut:?}: the handler answers: {:#?}", log.events()));
        assert_eq!(log.at(Level::ERROR), [], "{cut:?}");
        let warnings = log.take_at(Level::WARN);
        assert!(
            warnings
                .iter()
                .any(|event| event.message == "forge: upload body broke off"),
            "{cut:?}: {warnings:#?}"
        );
    }

    let facts: i64 = query_scalar(&booted.pool, "SELECT count(*) FROM fact", &[]).await;
    assert_eq!(facts, 0, "nothing is stored");
}
