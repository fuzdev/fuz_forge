//! Typed errors for `fuz_forge_server`.
//!
//! Per ecosystem convention, every crate exposes a `thiserror` enum. Startup
//! failures are the spine's `fuz_actions::server::StartupError`, which carries
//! the binary's exit-code policy.

/// Cross-cutting errors raised from fuz_forge-specific subsystems
/// (`forge_git`, `subprocess`, `token_policy`).
///
/// REST handlers do **not** render this type: every response body is written
/// at the handler as a `rest_error_response(status, "<literal>")`.
#[derive(Debug, thiserror::Error)]
pub enum FuzForgeError {
    #[error("forbidden")]
    Forbidden,

    /// A subprocess printed more than its cap and was killed.
    #[error("payload too large")]
    PayloadTooLarge {
        /// What was read of stdout, up to the cap. It can end anywhere, inside a
        /// character too.
        stdout: Vec<u8>,
    },

    #[error("subprocess failed: {0}")]
    Subprocess(String),

    /// A subprocess outlived its wall-clock limit and was killed. Every caller
    /// maps it to its own wire answer.
    #[error("subprocess timed out after {}ms", .0.as_millis())]
    SubprocessTimedOut(std::time::Duration),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("database error: {0}")]
    Database(#[from] tokio_postgres::Error),

    /// A connection-pool checkout (`pool.get().await`) failed. Where it is
    /// rendered it answers 503 `service_unavailable`
    /// ([`fuz_http::db_unavailable_response`]): the database is unavailable.
    #[error("pool checkout failed")]
    Pool(#[source] deadpool_postgres::PoolError),

    #[error("internal error: {0}")]
    Internal(String),
}
