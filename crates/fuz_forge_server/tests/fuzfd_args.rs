//! `fuzfd`'s argument handling, against the real binary: `--help` exits `0`
//! with usage on stdout, and an invocation that names no known command exits
//! `2` with usage on stderr — before reading any env or binding any port — and
//! a configuration failure exits `2` with its error, so none of these needs a
//! database.

use fuz_testing::{ServerArgv, assert_server_argv, refused_server_start};

const FUZFD: &str = env!("CARGO_BIN_EXE_fuzfd");

/// No arguments is refused too: `fuzfd` serves only when told to `start`.
#[test]
fn keeps_its_command_line() {
    assert_server_argv(&ServerArgv {
        bin: FUZFD,
        usage: "Usage: fuzfd <command>",
        refused: &[&[], &["strat"], &["--env_file", "x"], &["start", "extra"]],
    });
}

#[test]
fn a_config_error_exits_two_with_the_error_chain() {
    let stderr = refused_server_start(FUZFD, &["start"], &[]);
    assert!(
        stderr.contains("error: invalid configuration: FUZ_ALLOWED_ORIGINS: "),
        "{stderr}"
    );
}
