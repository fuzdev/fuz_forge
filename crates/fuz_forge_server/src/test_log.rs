//! What a unit test's code logged.

use std::sync::{Arc, Mutex};

/// The `WARN` and `ERROR` lines logged on the thread that made it, which is
/// every task's on a `#[tokio::test]`'s current-thread runtime, until it is
/// dropped.
pub struct CapturedWarnings {
    buf: SharedBuf,
    _guard: tracing::subscriber::DefaultGuard,
}

#[derive(Clone)]
struct SharedBuf(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for SharedBuf {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("buffer lock").extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl CapturedWarnings {
    pub fn start() -> Self {
        let buf = SharedBuf(Arc::new(Mutex::new(Vec::new())));
        let subscriber = tracing_subscriber::fmt()
            .with_writer({
                let buf = buf.clone();
                move || buf.clone()
            })
            .with_max_level(tracing::Level::WARN)
            .with_ansi(false)
            .finish();
        Self {
            buf,
            _guard: tracing::subscriber::set_default(subscriber),
        }
    }

    /// The lines so far, formatted as the subscriber writes them.
    pub fn text(&self) -> String {
        String::from_utf8(self.buf.0.lock().expect("buffer lock").clone())
            .expect("captured log is utf-8")
    }
}
