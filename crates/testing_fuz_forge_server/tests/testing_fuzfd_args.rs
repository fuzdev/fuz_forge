//! `testing_fuzfd`'s command line and what stops it before it serves, against the real binary: the strict server
//! command line (`fuz_testing::assert_strict_server_argv`), with no arguments
//! serving as the cross-process harness spawns it.

#[test]
fn keeps_the_strict_server_command_line() {
    fuz_testing::assert_strict_server_argv(env!("CARGO_BIN_EXE_testing_fuzfd"), "testing_fuzfd");
}

#[test]
fn an_unmet_requirement_exits_two_naming_it() {
    let bin = env!("CARGO_BIN_EXE_testing_fuzfd");
    let start = fuz_testing::refused_server_start(bin, &[], &[]);
    assert!(
        start.contains("FUZ_FORGE_DAEMON_TOKEN_DIR is required"),
        "{start}"
    );
    let status = fuz_testing::refused_server_start(bin, &["db-status"], &[]);
    assert!(status.contains("DATABASE_URL"), "{status}");
}
