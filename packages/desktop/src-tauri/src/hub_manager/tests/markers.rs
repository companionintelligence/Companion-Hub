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
        decide_hub_watchdog_action(2, None, false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(3, None, false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::StartHub
    );
    assert_eq!(
        decide_hub_watchdog_action(3, None, true, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(3, None, false, true, &HubStatus::Stopped, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(3, Some(60), false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(3, Some(301), false, false, &HubStatus::Stopped, true, false),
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
        decide_hub_watchdog_action(3, None, false, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(5, None, false, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(6, None, false, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::RestartWedgedContainer
    );
    assert_eq!(
        decide_hub_watchdog_action(6, Some(60), false, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(3, None, false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::StartHub
    );
    assert_eq!(
        decide_hub_watchdog_action(6, None, true, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(3, None, false, false, &HubStatus::Stopped, false, false),
        HubWatchdogAction::None
    );
}

#[test]
fn hub_watchdog_starts_a_missing_hub_instead_of_restarting_it() {
    use crate::hub_manager::{decide_hub_watchdog_action, HubStatus, HubWatchdogAction};
    // With no container the status reads Stopped, so the outage takes the full start path at
    // the normal threshold, however long it has lasted. Nothing is restarted.
    assert_eq!(
        decide_hub_watchdog_action(3, None, false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::StartHub
    );
    assert_eq!(
        decide_hub_watchdog_action(6, None, false, false, &HubStatus::Stopped, true, false),
        HubWatchdogAction::StartHub
    );
    assert_eq!(
        decide_hub_watchdog_action(6, Some(301), false, false, &HubStatus::Stopped, true, false),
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
        decide_hub_watchdog_action(6, None, false, false, &HubStatus::Starting, true, true),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(12, None, false, false, &HubStatus::Starting, true, true),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(6, None, false, false, &HubStatus::Stopped, true, true),
        HubWatchdogAction::None
    );
    // The same failures are acted on once the start has finished.
    assert_eq!(
        decide_hub_watchdog_action(6, None, false, false, &HubStatus::Starting, true, false),
        HubWatchdogAction::RestartWedgedContainer
    );
}

/// Under load on Windows the Hub's port stopped answering from the host for over two minutes,
/// while the Hub inside its container kept serving. The watchdog restarted it and cut off its work
/// (Companion-Hub#2723). A Hub that reads Running, because Docker's health check inside the
/// container passes, is left running through a stall like that one and one four times as long.
#[test]
fn hub_watchdog_leaves_a_healthy_hub_running_when_its_port_stops_answering() {
    use crate::hub_manager::{
        decide_hub_watchdog_action, HubStatus, HubWatchdogAction,
        HUB_WATCHDOG_RUNNING_UNREACHABLE_LIMIT,
    };
    for failures in [6, 7, 12, HUB_WATCHDOG_RUNNING_UNREACHABLE_LIMIT - 1] {
        assert_eq!(
            decide_hub_watchdog_action(
                failures,
                None,
                false,
                false,
                &HubStatus::Running,
                true,
                false
            ),
            HubWatchdogAction::LeaveRunningHubAlone,
            "after {failures} failed checks"
        );
    }
    // Before the restart threshold there is nothing to say yet.
    assert_eq!(
        decide_hub_watchdog_action(5, None, false, false, &HubStatus::Running, true, false),
        HubWatchdogAction::None
    );
    // A stop by the user, a sticky start failure and a start under way still come first.
    assert_eq!(
        decide_hub_watchdog_action(6, None, true, false, &HubStatus::Running, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(6, None, false, true, &HubStatus::Running, true, false),
        HubWatchdogAction::None
    );
    assert_eq!(
        decide_hub_watchdog_action(6, None, false, false, &HubStatus::Running, true, true),
        HubWatchdogAction::None
    );
}

/// The way to the port from this computer can also stop for good while the Hub works: the WSL
/// localhost relay or Docker Desktop's port forwarder. Then only a restart, which sets up the
/// container's ports again, brings the Hub back, so one that reads Running is restarted after ten
/// minutes of checks.
#[test]
fn hub_watchdog_restarts_a_running_hub_whose_port_stays_unreachable() {
    use crate::hub_manager::{
        decide_hub_watchdog_action, HubStatus, HubWatchdogAction, HUB_WATCHDOG_CHECK_INTERVAL_SECS,
        HUB_WATCHDOG_RUNNING_UNREACHABLE_LIMIT, HUB_WATCHDOG_WEDGE_FAILURE_THRESHOLD,
    };
    let limit = HUB_WATCHDOG_RUNNING_UNREACHABLE_LIMIT;
    assert_eq!(u64::from(limit) * HUB_WATCHDOG_CHECK_INTERVAL_SECS, 10 * 60);
    assert!(limit > HUB_WATCHDOG_WEDGE_FAILURE_THRESHOLD);

    for failures in [limit, limit + 1, limit * 3] {
        assert_eq!(
            decide_hub_watchdog_action(
                failures,
                None,
                false,
                false,
                &HubStatus::Running,
                true,
                false
            ),
            HubWatchdogAction::RestartUnreachableRunningHub,
            "after {failures} failed checks"
        );
    }
    // The cooldown after a recovery, a stop by the user, a sticky start failure, a start under way
    // and Docker not answering still come first.
    let decide = |cooldown, user_stopped, start_failed, docker_available, busy| {
        decide_hub_watchdog_action(
            limit,
            cooldown,
            user_stopped,
            start_failed,
            &HubStatus::Running,
            docker_available,
            busy,
        )
    };
    assert_eq!(
        decide(Some(301), false, false, true, false),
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
            decide(cooldown, user_stopped, start_failed, docker_available, busy),
            HubWatchdogAction::None
        );
    }
}

/// `count` checks that each found `check`: `None` where the API answered, else what the Hub read.
fn checks(check: Option<HubStatus>, count: u32) -> Vec<Option<HubStatus>> {
    vec![check; count as usize]
}

/// The tray watchdog's counting over a run of checks, with no cooldown. Returns what the watchdog
/// decided at each check and whether it logged it.
fn watch(
    failures: &mut HubWatchdogFailures,
    checks: Vec<Option<HubStatus>>,
) -> Vec<(HubWatchdogAction, bool)> {
    checks
        .into_iter()
        .map(|check| match check {
            None => {
                failures.record_success();
                (HubWatchdogAction::None, false)
            }
            Some(status) => {
                let in_a_row = failures.record_failure(&status);
                let action =
                    decide_hub_watchdog_action(in_a_row, None, false, false, &status, true, false);
                (action, failures.record_action(action))
            }
        })
        .collect()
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

/// Through a whole outage of a Hub that reads Running: nothing until the restart threshold, then
/// left alone and logged once, then restarted at the limit. The restart makes the count start over,
/// so the next one needs the whole limit again and its stretch is logged again.
#[test]
fn hub_watchdog_leaves_a_running_hub_alone_until_the_limit_then_restarts_it_once() {
    let limit = HUB_WATCHDOG_RUNNING_UNREACHABLE_LIMIT;
    let wedge = HUB_WATCHDOG_WEDGE_FAILURE_THRESHOLD;
    let mut failures = HubWatchdogFailures::default();

    let outage = watch(&mut failures, checks(Some(HubStatus::Running), limit));
    let expected: Vec<(HubWatchdogAction, bool)> = (1..=limit)
        .map(|check| match check {
            n if n < wedge => (HubWatchdogAction::None, false),
            n if n == wedge => (HubWatchdogAction::LeaveRunningHubAlone, true),
            n if n < limit => (HubWatchdogAction::LeaveRunningHubAlone, false),
            _ => (HubWatchdogAction::RestartUnreachableRunningHub, true),
        })
        .collect();
    assert_eq!(outage, expected);

    let after_restart = watch(&mut failures, checks(Some(HubStatus::Running), limit - 1));
    assert_eq!(
        count_of(
            &after_restart,
            HubWatchdogAction::RestartUnreachableRunningHub
        ),
        0
    );
    assert_eq!(
        logged(&after_restart),
        [HubWatchdogAction::LeaveRunningHubAlone]
    );
    let at_the_limit = watch(&mut failures, checks(Some(HubStatus::Running), 1));
    assert_eq!(
        at_the_limit,
        [(HubWatchdogAction::RestartUnreachableRunningHub, true)]
    );
}

/// The limit counts checks in a row that all read Running. One that reads anything else starts it
/// over. The stretch after it is logged again.
#[test]
fn hub_watchdog_limit_counts_only_checks_in_a_row_that_read_running() {
    let limit = HUB_WATCHDOG_RUNNING_UNREACHABLE_LIMIT;
    let mut failures = HubWatchdogFailures::default();
    let mut run = watch(&mut failures, checks(Some(HubStatus::Running), limit - 1));
    run.extend(watch(&mut failures, checks(Some(HubStatus::Starting), 1)));
    run.extend(watch(
        &mut failures,
        checks(Some(HubStatus::Running), limit - 1),
    ));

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
    let mut failures = HubWatchdogFailures::default();
    watch(&mut failures, checks(Some(HubStatus::Running), 15));
    let booting = watch(&mut failures, checks(Some(HubStatus::Starting), wedge));
    let mut expected = vec![(HubWatchdogAction::None, false); wedge as usize - 1];
    expected.push((HubWatchdogAction::RestartWedgedContainer, true));
    assert_eq!(booting, expected);

    let mut failures = HubWatchdogFailures::default();
    watch(&mut failures, checks(Some(HubStatus::Running), 15));
    let gone = watch(&mut failures, checks(Some(HubStatus::Stopped), start));
    let mut expected = vec![(HubWatchdogAction::None, false); start as usize - 1];
    expected.push((HubWatchdogAction::StartHub, true));
    assert_eq!(gone, expected);

    // The other way round too: a check that reads Running starts the Starting count over.
    let mut failures = HubWatchdogFailures::default();
    let mut run = watch(&mut failures, checks(Some(HubStatus::Starting), wedge - 1));
    run.extend(watch(&mut failures, checks(Some(HubStatus::Running), 1)));
    run.extend(watch(
        &mut failures,
        checks(Some(HubStatus::Starting), wedge - 1),
    ));
    assert_eq!(count_of(&run, HubWatchdogAction::RestartWedgedContainer), 0);
}

/// A check the API answers, a start and a restart each make every count start over.
#[test]
fn hub_watchdog_counts_start_over_after_a_success_a_start_and_a_restart() {
    let limit = HUB_WATCHDOG_RUNNING_UNREACHABLE_LIMIT;
    let wedge = HUB_WATCHDOG_WEDGE_FAILURE_THRESHOLD;
    let start = HUB_WATCHDOG_FAILURE_THRESHOLD;
    let mut failures = HubWatchdogFailures::default();

    // A success between two long stretches: neither reaches the limit. Each is logged once.
    let mut run = watch(&mut failures, checks(Some(HubStatus::Running), limit - 1));
    run.extend(watch(&mut failures, checks(None, 1)));
    run.extend(watch(
        &mut failures,
        checks(Some(HubStatus::Running), limit - 1),
    ));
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
    let mut failures = HubWatchdogFailures::default();
    let run = watch(&mut failures, checks(Some(HubStatus::Stopped), start * 2));
    assert_eq!(count_of(&run, HubWatchdogAction::StartHub), 2);
    assert_eq!(run[start as usize - 1].0, HubWatchdogAction::StartHub);
    assert_eq!(run[start as usize * 2 - 1].0, HubWatchdogAction::StartHub);

    // A restart: the same.
    let mut failures = HubWatchdogFailures::default();
    let run = watch(
        &mut failures,
        checks(Some(HubStatus::Starting), wedge * 2 - 1),
    );
    assert_eq!(count_of(&run, HubWatchdogAction::RestartWedgedContainer), 1);
    assert_eq!(
        run[wedge as usize - 1].0,
        HubWatchdogAction::RestartWedgedContainer
    );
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
