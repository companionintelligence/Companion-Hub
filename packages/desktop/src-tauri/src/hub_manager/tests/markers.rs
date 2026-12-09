//! Tests for the `markers` module.

#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::hub_manager::*;

#[test]
fn hub_watchdog_decision() {
    use crate::hub_manager::{decide_hub_watchdog_action, HubStatus, HubWatchdogAction};
    // `docker_available` is passed explicitly — probing the real daemon would make this
    // test fail on any machine without Docker installed.
    assert_eq!(
        decide_hub_watchdog_action(2, 0, None, false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(3, 0, None, false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::StartHub
    );
    assert_eq!(
        decide_hub_watchdog_action(3, 0, None, true, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(3, 0, None, false, true, &HubStatus::Stopped, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(
            3,
            0,
            Some(60),
            false,
            false,
            &HubStatus::Stopped,
            true,
            false
        ),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(
            3,
            0,
            Some(301),
            false,
            false,
            &HubStatus::Stopped,
            true,
            false
        ),
        HubWatchdogAction::StartHub
    );
}

#[test]
fn hub_watchdog_wrapper_reports_only_start_hub() {
    use crate::hub_manager::should_trigger_hub_watchdog_for;
    // The wrapper adds nothing but the StartHub -> true mapping (it always passes
    // `api_container_up: false`); exercised through the pure form so the Docker probe
    // stays out of the test.
    assert!(should_trigger_hub_watchdog_for(3, None, false, false, true));
    assert!(!should_trigger_hub_watchdog_for(
        2, None, false, false, true
    ));
    // Docker missing: report false rather than asking for a start_hub that cannot run.
    assert!(!should_trigger_hub_watchdog_for(
        3, None, false, false, false
    ));
}

#[test]
fn hub_watchdog_skips_compose_up_when_container_is_up() {
    use crate::hub_manager::{decide_hub_watchdog_action, HubStatus, HubWatchdogAction};
    // Three failures used to trigger start_hub — must not when the container is already up.
    assert_eq!(
        decide_hub_watchdog_action(3, 0, None, false, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(5, 0, None, false, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(6, 0, None, false, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::RestartWedgedContainer
    );
    assert_eq!(
        decide_hub_watchdog_action(
            6,
            0,
            Some(60),
            false,
            false,
            &HubStatus::Starting,
            true,
            false
        ),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(3, 0, None, false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::StartHub
    );
    assert_eq!(
        decide_hub_watchdog_action(6, 0, None, true, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(3, 0, None, false, false, &HubStatus::Stopped, false, false),
        HubWatchdogAction::None
    );
}

#[test]
fn hub_watchdog_starts_a_missing_hub_instead_of_restarting_it() {
    use crate::hub_manager::{decide_hub_watchdog_action, HubStatus, HubWatchdogAction};
    // With no container the status reads Stopped, so the outage takes the full start path at
    // the normal threshold, however long it has lasted. Nothing is restarted.
    assert_eq!(
        decide_hub_watchdog_action(3, 0, None, false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::StartHub
    );
    assert_eq!(
        decide_hub_watchdog_action(6, 0, None, false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::StartHub
    );
    assert_eq!(
        decide_hub_watchdog_action(
            6,
            0,
            Some(301),
            false,
            false,
            &HubStatus::Stopped,
            true,
            false
        ),
        HubWatchdogAction::StartHub
    );
}

#[test]
fn hub_watchdog_leaves_a_start_in_progress_alone() {
    use crate::hub_manager::{decide_hub_watchdog_action, HubStatus, HubWatchdogAction};
    // While a start runs, get_hub_status reports Starting without probing, so the API looks up
    // even when the container is missing or still being created. A restart from here would
    // bounce a container compose is still waiting on, so the watchdog does nothing at all.
    assert_eq!(
        decide_hub_watchdog_action(6, 0, None, false, false, &HubStatus::Starting, true, true),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(12, 0, None, false, false, &HubStatus::Starting, true, true),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(6, 0, None, false, false, &HubStatus::Stopped, true, true),
        HubWatchdogAction::None
    );
    // The same failures are acted on once the start has finished.
    assert_eq!(
        decide_hub_watchdog_action(6, 0, None, false, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::RestartWedgedContainer
    );
}

/// Under load on Windows the Hub's port stopped answering from the host for over two minutes,
/// while the Hub inside its container kept serving. The watchdog restarted it and cut off its work
/// (Companion-Hub#2723). A Hub that reads Running, because Docker's health check inside the
/// container passes, is left running through a stall like that one and one four times as long.
#[test]
fn hub_watchdog_leaves_a_healthy_hub_running_when_its_port_stops_answering() {
    use crate::hub_manager::{decide_hub_watchdog_action, HubStatus, HubWatchdogAction};
    let decide = |failures, secs, user_stopped, start_failed, busy| {
        decide_hub_watchdog_action(
            failures,
            secs,
            None,
            user_stopped,
            start_failed,
            &HubStatus::Running,
            true,
            busy,
        )
    };
    for (failures, secs) in [(6, 50), (7, 60), (12, 130), (40, 599), (200, 599)] {
        assert_eq!(
            decide(failures, secs, false, false, false),
            HubWatchdogAction::LeaveRunningHubAlone,
            "after {failures} failed checks over {secs} s"
        );
    }
    // Before the restart threshold there is nothing to say yet.
    assert_eq!(decide(5, 40, false, false, false), HubWatchdogAction::None);
    // A stop by the user, a sticky start failure and a start under way still come first.
    assert_eq!(decide(6, 50, true, false, false), HubWatchdogAction::None);
    assert_eq!(decide(6, 50, false, true, false), HubWatchdogAction::None);
    assert_eq!(decide(6, 50, false, false, true), HubWatchdogAction::None);
}

/// The way to the port from this computer can also stop for good while the Hub works: the WSL
/// localhost relay or Docker Desktop's port forwarder. Then only a restart, which sets up the
/// container's ports again, brings the Hub back. So one that reads Running is restarted ten minutes
/// into the stretch, once the usual six checks have failed too.
#[test]
fn hub_watchdog_restarts_a_running_hub_whose_port_stays_unreachable() {
    use crate::hub_manager::{
        decide_hub_watchdog_action, HubStatus, HubWatchdogAction,
        HUB_WATCHDOG_RUNNING_UNREACHABLE_SECS,
    };
    assert_eq!(HUB_WATCHDOG_RUNNING_UNREACHABLE_SECS, 10 * 60);
    let decide = |failures, secs, cooldown, user_stopped, start_failed, docker_available, busy| {
        decide_hub_watchdog_action(
            failures,
            secs,
            cooldown,
            user_stopped,
            start_failed,
            &HubStatus::Running,
            docker_available,
            busy,
        )
    };

    for (failures, secs) in [(6, 600), (24, 624), (60, 600), (61, 3600)] {
        assert_eq!(
            decide(failures, secs, None, false, false, true, false),
            HubWatchdogAction::RestartUnreachableRunningHub,
            "after {failures} failed checks over {secs} s"
        );
    }
    // Ten minutes are not enough without the six checks.
    assert_eq!(
        decide(5, 3600, None, false, false, true, false),
        HubWatchdogAction::None
    );
    // The cooldown after a recovery, a stop by the user, a sticky start failure, Docker not
    // answering and a start under way still come first.
    assert_eq!(
        decide(60, 600, Some(301), false, false, true, false),
        HubWatchdogAction::RestartUnreachableRunningHub
    );
    for (cooldown, user_stopped, start_failed, docker_available, busy) in [
        (Some(60), false, false, true, false),
        (None, true, false, true, false),
        (None, false, true, true, false),
        (None, false, false, false, false),
        (None, false, false, true, true),
    ] {
        assert_eq!(
            decide(
                60,
                600,
                cooldown,
                user_stopped,
                start_failed,
                docker_available,
                busy
            ),
            HubWatchdogAction::None
        );
    }
}

/// A check that fails at once, as when the port refuses the connection: the 10 s pause and little
/// else.
const QUICK_CHECK: std::time::Duration = std::time::Duration::from_secs(10);
/// A check whose requests time out: in Companion-Hub#2723 the first and the sixth failed check were
/// 132 s apart.
const SLOW_CHECK: std::time::Duration = std::time::Duration::from_millis(26_400);

/// The tray watchdog's counting over runs of checks on a clock the test moves, with no cooldown.
struct Watch {
    failures: HubWatchdogFailures,
    now: std::time::Instant,
}

impl Watch {
    fn new() -> Self {
        Self {
            failures: HubWatchdogFailures::default(),
            now: std::time::Instant::now(),
        }
    }

    /// `count` checks, `every` apart, that each found `check`: `None` where the API answered, else
    /// what the Hub read. Returns what the watchdog decided at each check and whether it logged it.
    fn checks(
        &mut self,
        check: Option<HubStatus>,
        count: u32,
        every: std::time::Duration,
    ) -> Vec<(HubWatchdogAction, bool)> {
        (0..count)
            .map(|_| {
                self.now += every;
                let Some(status) = &check else {
                    self.failures.record_success();
                    return (HubWatchdogAction::None, false);
                };
                let in_a_row = self.failures.record_failure(status, self.now);
                let secs = self.failures.running_unreachable_secs(self.now);
                let action = decide_hub_watchdog_action(
                    in_a_row, secs, None, false, false, status, true, false,
                );
                (action, self.failures.record_action(action))
            })
            .collect()
    }
}

fn count_of(run: &[(HubWatchdogAction, bool)], action: HubWatchdogAction) -> usize {
    run.iter().filter(|(taken, _)| *taken == action).count()
}

fn logged(run: &[(HubWatchdogAction, bool)]) -> Vec<HubWatchdogAction> {
    run.iter()
        .filter(|(_, logged)| *logged)
        .map(|(action, _)| *action)
        .collect()
}

/// Checks that fit in a stretch of `every` apart without reaching the ten minutes: the first is at
/// 0 s.
fn checks_short_of_the_limit(every: std::time::Duration) -> u32 {
    let limit = std::time::Duration::from_secs(HUB_WATCHDOG_RUNNING_UNREACHABLE_SECS);
    (limit.as_millis().div_ceil(every.as_millis())) as u32
}

/// Through a whole outage of a Hub that reads Running: nothing until the restart threshold, then
/// left alone and logged once, then restarted at the first check ten minutes after the first
/// failed one. That holds whether each check fails at once or times out. The restart starts the
/// clock over, so the next one needs the whole ten minutes again and its stretch is logged again.
#[test]
fn hub_watchdog_restarts_a_running_hub_ten_minutes_into_its_stretch_however_long_a_check_takes() {
    let wedge = HUB_WATCHDOG_WEDGE_FAILURE_THRESHOLD;
    for every in [QUICK_CHECK, SLOW_CHECK] {
        let short = checks_short_of_the_limit(every);
        let mut watch = Watch::new();
        let outage = watch.checks(Some(HubStatus::Running), short + 1, every);
        let expected: Vec<(HubWatchdogAction, bool)> = (1..=short + 1)
            .map(|check| match check {
                n if n < wedge => (HubWatchdogAction::None, false),
                n if n == wedge => (HubWatchdogAction::LeaveRunningHubAlone, true),
                n if n <= short => (HubWatchdogAction::LeaveRunningHubAlone, false),
                _ => (HubWatchdogAction::RestartUnreachableRunningHub, true),
            })
            .collect();
        assert_eq!(outage, expected, "checks {every:?} apart");
        // The first check is at 0 s, so the restart comes at `short` checks' time.
        let restarted_after = every * short;
        assert!(
            restarted_after >= std::time::Duration::from_secs(600)
                && restarted_after < std::time::Duration::from_secs(600) + every,
            "checks {every:?} apart restarted after {restarted_after:?}"
        );

        let after_restart = watch.checks(Some(HubStatus::Running), short, every);
        assert_eq!(
            count_of(
                &after_restart,
                HubWatchdogAction::RestartUnreachableRunningHub
            ),
            0,
            "checks {every:?} apart"
        );
        assert_eq!(
            logged(&after_restart),
            [HubWatchdogAction::LeaveRunningHubAlone]
        );
        assert_eq!(
            watch.checks(Some(HubStatus::Running), 1, every),
            [(HubWatchdogAction::RestartUnreachableRunningHub, true)]
        );
    }
}

/// Ten minutes alone don't restart the Hub: the six failed checks must be there too.
#[test]
fn hub_watchdog_restarts_a_running_hub_only_after_six_failed_checks() {
    let mut watch = Watch::new();
    let run = watch.checks(
        Some(HubStatus::Running),
        HUB_WATCHDOG_WEDGE_FAILURE_THRESHOLD,
        std::time::Duration::from_secs(300),
    );
    let mut expected =
        vec![(HubWatchdogAction::None, false); HUB_WATCHDOG_WEDGE_FAILURE_THRESHOLD as usize - 1];
    expected.push((HubWatchdogAction::RestartUnreachableRunningHub, true));
    assert_eq!(run, expected);
}

/// The ten minutes are timed over checks in a row that all read Running. One that reads anything
/// else starts the clock over. The stretch after it is logged again.
#[test]
fn hub_watchdog_times_only_checks_in_a_row_that_read_running() {
    let short = checks_short_of_the_limit(QUICK_CHECK);
    let mut watch = Watch::new();
    let mut run = watch.checks(Some(HubStatus::Running), short, QUICK_CHECK);
    run.extend(watch.checks(Some(HubStatus::Starting), 1, QUICK_CHECK));
    run.extend(watch.checks(Some(HubStatus::Running), short, QUICK_CHECK));

    assert_eq!(
        count_of(&run, HubWatchdogAction::RestartUnreachableRunningHub),
        0
    );
    assert_eq!(
        logged(&run),
        [
            HubWatchdogAction::LeaveRunningHubAlone,
            HubWatchdogAction::LeaveRunningHubAlone
        ]
    );
}

/// A Hub left running that then reboots on its own reads Starting while it boots, or Stopped if its
/// container went. It gets the whole grace from the first check that reads so, not a restart or a
/// start at once for the checks it spent reading Running.
#[test]
fn hub_watchdog_gives_a_hub_that_leaves_running_the_whole_grace() {
    let wedge = HUB_WATCHDOG_WEDGE_FAILURE_THRESHOLD;
    let start = HUB_WATCHDOG_FAILURE_THRESHOLD;
    let mut watch = Watch::new();
    watch.checks(Some(HubStatus::Running), 15, QUICK_CHECK);
    let booting = watch.checks(Some(HubStatus::Starting), wedge, QUICK_CHECK);
    let mut expected = vec![(HubWatchdogAction::None, false); wedge as usize - 1];
    expected.push((HubWatchdogAction::RestartWedgedContainer, true));
    assert_eq!(booting, expected);

    let mut watch = Watch::new();
    watch.checks(Some(HubStatus::Running), 15, QUICK_CHECK);
    let gone = watch.checks(Some(HubStatus::Stopped), start, QUICK_CHECK);
    let mut expected = vec![(HubWatchdogAction::None, false); start as usize - 1];
    expected.push((HubWatchdogAction::StartHub, true));
    assert_eq!(gone, expected);

    // The other way round too: a check that reads Running starts the Starting count over.
    let mut watch = Watch::new();
    let mut run = watch.checks(Some(HubStatus::Starting), wedge - 1, QUICK_CHECK);
    run.extend(watch.checks(Some(HubStatus::Running), 1, QUICK_CHECK));
    run.extend(watch.checks(Some(HubStatus::Starting), wedge - 1, QUICK_CHECK));
    assert_eq!(count_of(&run, HubWatchdogAction::RestartWedgedContainer), 0);
}

/// A check the API answers, a start and a restart each make every count and the clock start over.
#[test]
fn hub_watchdog_counts_start_over_after_a_success_a_start_and_a_restart() {
    let wedge = HUB_WATCHDOG_WEDGE_FAILURE_THRESHOLD;
    let start = HUB_WATCHDOG_FAILURE_THRESHOLD;
    let short = checks_short_of_the_limit(QUICK_CHECK);

    // A success between two long stretches: neither reaches the ten minutes. Each is logged once.
    let mut watch = Watch::new();
    let mut run = watch.checks(Some(HubStatus::Running), short, QUICK_CHECK);
    run.extend(watch.checks(None, 1, QUICK_CHECK));
    run.extend(watch.checks(Some(HubStatus::Running), short, QUICK_CHECK));
    assert_eq!(
        count_of(&run, HubWatchdogAction::RestartUnreachableRunningHub),
        0
    );
    assert_eq!(
        logged(&run),
        [
            HubWatchdogAction::LeaveRunningHubAlone,
            HubWatchdogAction::LeaveRunningHubAlone
        ]
    );

    // A start: the next start needs the whole threshold again.
    let mut watch = Watch::new();
    let run = watch.checks(Some(HubStatus::Stopped), start * 2, QUICK_CHECK);
    assert_eq!(count_of(&run, HubWatchdogAction::StartHub), 2);
    assert_eq!(run[start as usize - 1].0, HubWatchdogAction::StartHub);
    assert_eq!(run[start as usize * 2 - 1].0, HubWatchdogAction::StartHub);

    // A restart: the same.
    let mut watch = Watch::new();
    let run = watch.checks(Some(HubStatus::Starting), wedge * 2 - 1, QUICK_CHECK);
    assert_eq!(count_of(&run, HubWatchdogAction::RestartWedgedContainer), 1);
    assert_eq!(
        run[wedge as usize - 1].0,
        HubWatchdogAction::RestartWedgedContainer
    );

    // The clock itself: nothing before a Running failure. Nothing again after a success.
    let mut failures = HubWatchdogFailures::default();
    let t0 = std::time::Instant::now();
    assert_eq!(failures.running_unreachable_secs(t0), 0);
    failures.record_failure(&HubStatus::Running, t0);
    let later = t0 + std::time::Duration::from_secs(90);
    failures.record_failure(&HubStatus::Running, later);
    assert_eq!(failures.running_unreachable_secs(later), 90);
    failures.record_success();
    assert_eq!(failures.running_unreachable_secs(later), 0);
}

#[test]
fn format_start_failure_message_rate_limit() {
    let msg = crate::hub_manager::format_start_failure_message(
            "Database bootstrap failed. Error response from daemon: unexpected status from HEAD request: 429 Too Many Requests",
        );
    assert!(msg.contains("Docker Hub rate-limited"));
    assert!(msg.contains("429"));
}

#[test]
fn compose_missing_race_is_not_sticky() {
    let err = "docker compose pull failed. open /home/ci/.local/share/companion-hub/docker-compose.prod.yml: no such file or directory";
    assert!(!crate::hub_manager::should_persist_start_failure(err));
    assert!(crate::hub_manager::should_persist_start_failure(
        "Database bootstrap failed. 429 Too Many Requests"
    ));
    // Seed materialization failures must stick — they are not a setup race.
    assert!(crate::hub_manager::should_persist_start_failure(
            "Failed to materialize /home/ci/.local/share/companion-hub/docker-compose.prod.yml from the embedded seed (no bundled resource found): Permission denied"
        ));
}

#[test]
fn detached_start_keeps_desktop_launch_mode_while_the_window_is_open() {
    let dir = tempfile::tempdir().expect("tempdir");
    crate::hub_manager::persist_launch_mode(
        dir.path(),
        crate::hub_manager::PersistedLaunchMode::Desktop,
    );

    let window = crate::hub_manager::try_acquire_desktop_window(dir.path()).expect("window lock");
    assert!(crate::hub_manager::desktop_window_is_open(dir.path()));
    crate::hub_manager::persist_detached_launch_mode(dir.path());
    assert_eq!(
        crate::hub_manager::read_launch_mode(dir.path()),
        crate::hub_manager::PersistedLaunchMode::Desktop
    );

    drop(window);
    assert!(!crate::hub_manager::desktop_window_is_open(dir.path()));
    crate::hub_manager::persist_detached_launch_mode(dir.path());
    assert_eq!(
        crate::hub_manager::read_launch_mode(dir.path()),
        crate::hub_manager::PersistedLaunchMode::Detached
    );
}

#[test]
fn start_failed_marker_roundtrip() {
    let dir = tempfile::tempdir().expect("tempdir");
    assert!(!crate::hub_manager::is_start_failed(dir.path()));
    crate::hub_manager::mark_start_failed(dir.path(), "429 Too Many Requests on postgres:14");
    assert!(crate::hub_manager::is_start_failed(dir.path()));
    let stored = crate::hub_manager::read_start_failed(dir.path()).expect("message");
    assert!(stored.contains("Docker Hub rate-limited"));
    crate::hub_manager::clear_start_failed(dir.path());
    assert!(!crate::hub_manager::is_start_failed(dir.path()));
}

/// Stop Hub stops the apps with `docker stop`, and `restart: unless-stopped` leaves a container
/// stopped by hand stopped. So the next start has to start exactly the ones Stop Hub stopped, and
/// only once (Companion-Hub#1938).
#[test]
fn the_next_start_gets_the_app_containers_stop_hub_stopped_once() {
    let tempdir = tempfile::tempdir().expect("tempdir");
    let data_dir = tempdir.path();

    remember_apps_stopped_with_hub(data_dir, &["wordpress-1".to_string(), "db-1".to_string()]);

    assert_eq!(
        take_apps_stopped_with_hub(data_dir),
        ["wordpress-1", "db-1"]
    );
    assert!(take_apps_stopped_with_hub(data_dir).is_empty());
}

/// A second Stop Hub before the Hub was started again finds no app running, and must not lose the
/// apps the first one stopped.
#[test]
fn a_second_stop_hub_keeps_the_apps_the_first_one_stopped() {
    let tempdir = tempfile::tempdir().expect("tempdir");
    let data_dir = tempdir.path();

    remember_apps_stopped_with_hub(data_dir, &["wordpress-1".to_string(), "db-1".to_string()]);
    remember_apps_stopped_with_hub(data_dir, &[]);
    remember_apps_stopped_with_hub(data_dir, &["db-1".to_string(), "cyberchef-1".to_string()]);

    assert_eq!(
        take_apps_stopped_with_hub(data_dir),
        ["wordpress-1", "db-1", "cyberchef-1"]
    );
}
