//! `fuz_forge_server::runtime::extra_upkeep`, over a scratch facts root: the server's own
//! upkeep is the fact store's orphan-temp sweeper alone, its startup pass
//! reaps a temp a crash left, and cancelling the token ends it.
//!
//! The spine's auth cleanup runs beside it from the router's serve duties; its
//! sweeps, its schedule, and its wiring are `fuz_auth`'s and `fuz_actions`'
//! tests, and the sweeper's own rules are `fuz_fact`'s.

use std::time::{Duration, SystemTime};

use fuz_forge_server::runtime::extra_upkeep;
use fuz_http::CancellationToken;
use fuz_testing::TestDir;

const TIMEOUT: Duration = Duration::from_secs(30);

#[tokio::test]
async fn the_extra_upkeep_reaps_orphan_temps_until_shutdown() {
    let facts_dir = TestDir::new("fuz_forge_upkeep");
    let tmp_dir = facts_dir.path().join(fuz_fact::FACT_TMP_DIRNAME);
    std::fs::create_dir_all(&tmp_dir).expect("create the temp dir");
    let orphan = tmp_dir.join("orphan");
    std::fs::write(&orphan, b"left by a crash").expect("write the orphan");
    std::fs::File::options()
        .write(true)
        .open(&orphan)
        .expect("open the orphan")
        .set_modified(SystemTime::now() - fuz_fact::ORPHAN_TEMP_MAX_AGE - Duration::from_secs(60))
        .expect("backdate the orphan");

    let shutdown = CancellationToken::new();
    let mut upkeep = extra_upkeep(facts_dir.path().to_path_buf());
    assert_eq!(upkeep.len(), 1, "the orphan-temp sweeper alone");
    let task = upkeep.remove(0)(shutdown.clone());

    tokio::time::timeout(TIMEOUT, async {
        while orphan.exists() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the startup pass reaps the orphan");
    assert!(!task.is_finished(), "the task runs until shutdown");

    shutdown.cancel();
    tokio::time::timeout(TIMEOUT, task)
        .await
        .expect("cancelling the token ends the task")
        .expect("the task ends cleanly");
}
