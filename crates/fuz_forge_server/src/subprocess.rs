//! Subprocess streaming + buffered primitives.
//!
//! Twin of `src/lib/server/subprocess.ts` (`SpawnStreamingHandle`,
//! `SpawnStreamingOptions`, `SpawnCollectResult`, `SpawnCollectOptions`).
//! That module's `SpawnStreaming` / `SpawnCollect` capability types have no
//! counterpart here: callers reach for [`spawn_streaming`] / [`spawn_collect`]
//! directly rather than taking them injected. Local to this crate; a shared
//! `fuz_subprocess` crate is the move if `fuzd`'s sidecar runner or
//! `zzz_server`'s PTY manager need the same shape.
//!
//! ## Env isolation contract
//!
//! Both primitives **do not inherit parent env**. Callers pass exactly
//! the variables the subprocess needs (`PATH`, `GIT_TERMINAL_PROMPT=0`,
//! CGI vars). Mirrors the TS implementations' explicit `env: options.env`.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use fuz_sys::{Signal, send_signal};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};

use crate::error::FuzForgeError;

/// Options for [`spawn_streaming`].
#[derive(Debug, Clone, Default)]
pub struct SpawnStreamingOptions {
    /// Explicit subprocess env. Parent env is **never** inherited.
    pub env: HashMap<String, String>,
    pub cwd: Option<PathBuf>,
}

/// How long [`spawn_collect`] waits for a subprocess it has killed to be gone.
/// A killed process exits at once unless it is stuck in the kernel, which no
/// signal reaches, so the wait is bounded rather than trusted. Twin of
/// `KILL_GRACE_MS` in `subprocess.ts`.
const KILL_GRACE: Duration = Duration::from_secs(1);

/// Options for [`spawn_collect`].
#[derive(Debug, Clone)]
pub struct SpawnCollectOptions {
    /// Explicit subprocess env. Parent env is **never** inherited.
    pub env: HashMap<String, String>,
    pub cwd: Option<PathBuf>,
    /// Optional cap on stdout/stderr bytes. Excess output kills the
    /// subprocess and returns [`FuzForgeError::PayloadTooLarge`].
    pub max_output_bytes: Option<usize>,
    /// Wall-clock limit on the run, from the spawn to the exit. Past it the
    /// subprocess and everything it started are killed and the run returns
    /// [`FuzForgeError::SubprocessTimedOut`].
    pub timeout: Duration,
}

/// Streaming subprocess handle — exposes child stdio + status.
///
/// Used by the forge git smart-HTTP route to bridge the HTTP body
/// stream into `git http-backend` stdin and stream the stdout back as
/// the response body.
///
/// Callers destructure this into the owned stdio handles + [`Child`] and drive
/// the pipes themselves (see [`crate::forge_git`]).
#[derive(Debug)]
pub struct SpawnStreamingHandle {
    pub stdin: ChildStdin,
    pub stdout: ChildStdout,
    pub stderr: ChildStderr,
    pub child: Child,
}

/// Spawn a subprocess for streaming I/O.
///
/// Always pipes stdin/stdout/stderr; **never** inherits parent env. The
/// returned [`SpawnStreamingHandle`] owns the child handles — callers
/// must drive stdin / drain stdout themselves.
///
/// # Errors
///
/// Returns [`FuzForgeError::Subprocess`] if `spawn()` fails or any stdio
/// handle can't be taken.
pub fn spawn_streaming<I, S>(
    cmd: &str,
    args: I,
    options: &SpawnStreamingOptions,
) -> Result<SpawnStreamingHandle, FuzForgeError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = Command::new(cmd);
    command
        .args(args)
        .env_clear()
        .envs(&options.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = options.cwd.as_ref() {
        command.current_dir(cwd);
    }
    let mut child = command
        .spawn()
        .map_err(|e| FuzForgeError::Subprocess(format!("spawn {cmd}: {e}")))?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| FuzForgeError::Subprocess("stdin handle missing".into()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| FuzForgeError::Subprocess("stdout handle missing".into()))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| FuzForgeError::Subprocess("stderr handle missing".into()))?;

    Ok(SpawnStreamingHandle {
        stdin,
        stdout,
        stderr,
        child,
    })
}

/// Result of [`spawn_collect`].
#[derive(Debug, Clone)]
pub struct SpawnCollectResult {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub code: i32,
}

impl SpawnCollectResult {
    #[must_use]
    pub const fn success(&self) -> bool {
        self.code == 0
    }
}

/// Spawn a subprocess and collect all output to memory.
///
/// No stdin (closes immediately). Honors `max_output_bytes` per stream
/// — exceeding it kills the subprocess and returns
/// [`FuzForgeError::PayloadTooLarge`] — and `timeout` over the whole run, which
/// kills it and returns [`FuzForgeError::SubprocessTimedOut`].
///
/// The subprocess leads a process group of its own, and a kill takes the whole
/// group: `git clone` fetches through a `git-remote-https` child that would
/// otherwise outlive it. Dropping the future mid-run kills the group too.
///
/// # Errors
///
/// Returns [`FuzForgeError::Subprocess`] on spawn/io failure;
/// [`FuzForgeError::PayloadTooLarge`] when the cap trips;
/// [`FuzForgeError::SubprocessTimedOut`] when the limit passes.
pub async fn spawn_collect<I, S>(
    cmd: &str,
    args: I,
    options: &SpawnCollectOptions,
) -> Result<SpawnCollectResult, FuzForgeError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = Command::new(cmd);
    command
        .args(args)
        .env_clear()
        .envs(&options.env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    if let Some(cwd) = options.cwd.as_ref() {
        command.current_dir(cwd);
    }
    let mut child = command
        .spawn()
        .map_err(|e| FuzForgeError::Subprocess(format!("spawn {cmd}: {e}")))?;

    let mut group = ProcessGroup::of(&child);

    let mut stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| FuzForgeError::Subprocess("stdout handle missing".into()))?;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| FuzForgeError::Subprocess("stderr handle missing".into()))?;

    let cap = options.max_output_bytes;

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();

    // Drain in parallel with a cap check per chunk read, returning on the
    // FIRST failing drain — never waiting for the other to finish. Waiting is
    // what deadlocks: when stdout trips the cap its drain returns, but the
    // child keeps writing into a pipe nobody reads and so never exits, so
    // stderr never EOFs and a `join!` on both would never complete — child
    // alive, request hung. The TS twin kills from inside the drain
    // (`subprocess.ts`'s `spawn_collect`); `try_join!` is the same shape here.
    let drain_stdout = async { drain_capped(&mut stdout_pipe, &mut stdout, cap).await };
    let drain_stderr = async { drain_capped(&mut stderr_pipe, &mut stderr, cap).await };

    let outcome = tokio::time::timeout(options.timeout, async {
        tokio::try_join!(drain_stdout, drain_stderr).map_err(DrainError::into_fuz_forge)?;
        child
            .wait()
            .await
            .map_err(|e| FuzForgeError::Subprocess(format!("wait: {e}")))
    })
    .await;

    let failure = match outcome {
        Ok(Ok(status)) => {
            group.disarm();
            return Ok(SpawnCollectResult {
                stdout,
                stderr,
                code: status.code().unwrap_or(-1),
            });
        }
        Ok(Err(e)) => e,
        Err(_elapsed) => FuzForgeError::SubprocessTimedOut(options.timeout),
    };

    group.kill();
    // Wait for the group to be gone, so the caller can clean up what it was
    // writing: the pipes reach EOF once the last process holding one exits.
    // A process that left the group can hold one past the kill, which is the
    // other thing the grace bounds. Reaping the leader also leaves no zombie.
    let reaped = tokio::time::timeout(KILL_GRACE, async {
        tokio::join!(discard(&mut stdout_pipe), discard(&mut stderr_pipe));
        child.wait().await
    })
    .await;
    if matches!(reaped, Ok(Ok(_))) {
        group.disarm();
    }
    Err(failure)
}

/// The process group a child leads, killed on [`ProcessGroup::kill`] and, while
/// armed, on drop. Signalled only while the leader is unreaped, so its id can't
/// have been reused.
struct ProcessGroup(Option<i32>);

impl ProcessGroup {
    /// The group `child` leads (spawned with `process_group(0)`), armed.
    fn of(child: &Child) -> Self {
        Self(
            child
                .id()
                .and_then(|id| i32::try_from(id).ok())
                // `kill(2)` reads `-1` as every process it may signal.
                .filter(|&id| id > 1),
        )
    }

    /// `SIGKILL` the group, best effort: one already gone is not an error.
    fn kill(&self) {
        if let Some(id) = self.0 {
            // A negative pid names a process group.
            let _ = send_signal(-id, Signal::SIGKILL);
        }
    }

    /// Stop killing the group on drop: the leader is reaped.
    const fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.kill();
    }
}

/// Read `reader` to EOF, keeping nothing.
async fn discard<R: AsyncReadExt + Unpin>(reader: &mut R) {
    let mut chunk = vec![0u8; 4096];
    while matches!(reader.read(&mut chunk).await, Ok(n) if n > 0) {}
}

#[derive(Debug)]
enum DrainError {
    Cap,
    Io(std::io::Error),
}

impl DrainError {
    fn into_fuz_forge(self) -> FuzForgeError {
        match self {
            Self::Cap => FuzForgeError::PayloadTooLarge,
            Self::Io(e) => FuzForgeError::Subprocess(format!("io: {e}")),
        }
    }
}

async fn drain_capped<R: AsyncReadExt + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    cap: Option<usize>,
) -> Result<(), DrainError> {
    let mut chunk = vec![0u8; 4096];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => return Ok(()),
            Ok(n) => {
                if let Some(cap) = cap
                    && buf.len().saturating_add(n) > cap
                {
                    return Err(DrainError::Cap);
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Err(e) => return Err(DrainError::Io(e)),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    /// A cap trip must answer promptly, not hang.
    ///
    /// Before the `try_join!` fix this deadlocked: the shell loop writes
    /// unbounded stdout, so the stdout drain returns `Cap` immediately, but
    /// the child blocks on the full stdout pipe and never exits — so its
    /// stderr never EOFs, and waiting for BOTH drains before killing meant the
    /// request hung with the child alive. Reachable in production through
    /// `repo_commit`'s `git show -p` diff cap, `repo_blob`, and the
    /// `git clone --bare` in `repo_create` (which holds a transaction open).
    ///
    /// The `timeout` is the assertion: without the fix this test never
    /// returns.
    #[tokio::test]
    async fn spawn_collect_cap_overflow_returns_instead_of_hanging() {
        let options = SpawnCollectOptions {
            env: HashMap::from([(
                "PATH".to_owned(),
                "/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin".to_owned(),
            )]),
            cwd: None,
            max_output_bytes: Some(1024),
            timeout: Duration::from_secs(30),
        };
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            // A shell builtin loop rather than `yes`, so the test doesn't
            // depend on coreutils being installed.
            spawn_collect("sh", ["-c", "while :; do echo y; done"], &options),
        )
        .await
        .expect("spawn_collect must return rather than hang on a cap trip");
        assert!(
            matches!(result, Err(FuzForgeError::PayloadTooLarge)),
            "a cap trip is PayloadTooLarge, got {result:?}"
        );
    }

    /// Output under the cap collects normally and reports the exit code.
    #[tokio::test]
    async fn spawn_collect_under_the_cap_collects_both_streams() {
        let options = SpawnCollectOptions {
            env: HashMap::from([(
                "PATH".to_owned(),
                "/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin".to_owned(),
            )]),
            cwd: None,
            max_output_bytes: Some(1024),
            timeout: Duration::from_secs(30),
        };
        let result = spawn_collect("sh", ["-c", "printf out; printf err >&2; exit 3"], &options)
            .await
            .expect("a small-output command must succeed");
        assert_eq!(result.stdout, b"out");
        assert_eq!(result.stderr, b"err");
        assert_eq!(result.code, 3);
        assert!(!result.success());
    }

    fn options(timeout: Duration) -> SpawnCollectOptions {
        SpawnCollectOptions {
            env: HashMap::from([(
                "PATH".to_owned(),
                "/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin".to_owned(),
            )]),
            cwd: None,
            max_output_bytes: Some(1024),
            timeout,
        }
    }

    /// A scratch path for a shell to write a pid to, unique to the test run.
    fn pid_file(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "fuz_forge_subprocess_{label}_{}",
            fuz_sys::rand::random_hex_suffix()
        ))
    }

    /// A shell that forks a long sleeper holding the pipes, records the
    /// sleeper's pid, and waits on it.
    fn forking_script(pids: &std::path::Path) -> String {
        format!(
            "sleep 300 & echo $! > '{0}.tmp'; mv '{0}.tmp' '{0}'; wait",
            pids.display()
        )
    }

    /// The pid `path` holds, waiting for the shell to write it.
    async fn read_pid(path: &std::path::Path) -> i32 {
        for _ in 0..500 {
            if let Ok(text) = std::fs::read_to_string(path) {
                return text.trim().parse().expect("a pid");
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the shell never wrote its pid");
    }

    /// Whether `pid` is gone (or a zombie awaiting its new parent) within a few
    /// seconds.
    async fn gone(pid: i32) -> bool {
        for _ in 0..300 {
            let state = std::fs::read_to_string(format!("/proc/{pid}/stat"));
            let running = state.is_ok_and(|s| {
                !s.rsplit(") ")
                    .next()
                    .is_some_and(|rest| rest.starts_with(['Z', 'X']))
            });
            if !running {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        false
    }

    /// A run past its limit is the typed timeout, and the kill reaches what the
    /// subprocess started: the sleeper holds the pipes, so killing only the
    /// shell would leave it running.
    #[tokio::test]
    async fn spawn_collect_timeout_kills_the_process_group() {
        let pids = pid_file("timeout");
        let limit = Duration::from_millis(500);
        let started = Instant::now();
        let result = spawn_collect("sh", ["-c", &forking_script(&pids)], &options(limit)).await;
        let elapsed = started.elapsed();
        assert!(
            matches!(result, Err(FuzForgeError::SubprocessTimedOut(t)) if t == limit),
            "{result:?}"
        );
        assert!(elapsed >= limit, "answered early: {elapsed:?}");
        let sleeper = read_pid(&pids).await;
        let _ = std::fs::remove_file(&pids);
        assert!(gone(sleeper).await, "the sleeper outlived its group");
    }

    /// The limit covers the exit too: a child that closes both streams and
    /// keeps running is not collected, and is not waited for.
    #[tokio::test]
    async fn spawn_collect_timeout_covers_a_child_with_closed_pipes() {
        let result = tokio::time::timeout(
            Duration::from_secs(20),
            spawn_collect(
                "sh",
                ["-c", "exec >/dev/null 2>&1; sleep 300"],
                &options(Duration::from_millis(300)),
            ),
        )
        .await
        .expect("spawn_collect must return at its limit");
        assert!(
            matches!(result, Err(FuzForgeError::SubprocessTimedOut(_))),
            "{result:?}"
        );
    }

    /// Dropping the run (a request whose client went away) kills the group.
    #[tokio::test]
    async fn dropping_spawn_collect_kills_the_process_group() {
        let pids = pid_file("drop");
        let script = forking_script(&pids);
        let options = options(Duration::from_secs(300));
        let args = ["-c", script.as_str()];
        let sleeper = {
            let run = spawn_collect("sh", args, &options);
            tokio::select! {
                result = run => panic!("the run must not finish: {result:?}"),
                pid = read_pid(&pids) => pid,
            }
        };
        let _ = std::fs::remove_file(&pids);
        assert!(gone(sleeper).await, "the sleeper outlived the dropped run");
    }
}
