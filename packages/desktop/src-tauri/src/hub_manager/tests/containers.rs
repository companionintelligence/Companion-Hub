//! Tests for the `containers` module.

#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::hub_manager::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::process::Output;
use std::time::Duration;

#[test]
fn only_refusals_that_clear_on_their_own_are_retried() {
    assert!(is_transient_container_removal_failure(
        "cannot remove container \"traefik\": could not kill container: container aa669b695e5a PID 4123"
    ));
    assert!(is_transient_container_removal_failure(
        "Cannot restart container ci-hub: container is marked for removal and cannot be started"
    ));
    assert!(is_transient_container_removal_failure(
        "Cannot restart container ci-os-hub: tried to kill container, but did not receive an exit event"
    ));
    // A runtime that cannot start a shim does not clear by waiting, and neither does a socket that is down.
    assert!(!is_transient_container_removal_failure(
        "Cannot restart container ci-hub: failed to create task for container: failed to start shim"
    ));
    assert!(!is_transient_container_removal_failure(
        "failed to connect to the docker API at unix:///home/cid/.docker/desktop/docker.sock"
    ));
}

#[test]
fn prefers_a_running_legacy_hub_over_an_exited_canonical_container() {
    let names = ["ci-hub", "ci-os-hub"];
    let chosen = crate::hub_manager::first_preferred_container(&names, |name| match name {
        "ci-hub" => "exited:none".to_string(),
        "ci-os-hub" => "running:healthy".to_string(),
        _ => String::new(),
    });

    assert_eq!(chosen, Some("ci-os-hub"));
}

#[test]
fn wait_decision_keeps_looking_when_the_new_name_exited() {
    let decision = crate::hub_manager::named_container_wait_decision(
        &["ci-hub", "ci-os-hub"],
        &[("ci-hub", "exited:none"), ("ci-os-hub", "running:starting")],
        "Hub",
    );

    assert_eq!(
        decision,
        crate::hub_manager::NamedContainerWaitDecision::KeepWaiting
    );
}

#[test]
fn wait_decision_succeeds_when_the_legacy_name_is_healthy() {
    let decision = crate::hub_manager::named_container_wait_decision(
        &["ci-hub", "ci-os-hub"],
        &[("ci-hub", "exited:none"), ("ci-os-hub", "running:healthy")],
        "Hub",
    );

    assert_eq!(
        decision,
        crate::hub_manager::NamedContainerWaitDecision::Ready
    );
}

#[test]
fn wait_decision_fails_only_when_every_known_name_has_exited() {
    let decision = crate::hub_manager::named_container_wait_decision(
        &["ci-hub", "ci-os-hub"],
        &[("ci-hub", "exited:none"), ("ci-os-hub", "dead:none")],
        "Hub",
    );

    assert!(matches!(
        decision,
        crate::hub_manager::NamedContainerWaitDecision::Failed(message) if message.contains("exited during startup")
    ));
}

#[test]
fn rocm_linux_installer_script_gates_on_ubuntu_and_supported_versions() {
    let script = rocm_linux_install_script();

    assert!(script.contains(r#"${ID:-}" != "ubuntu"#));
    assert!(script.contains("22.04) CODENAME=jammy"));
    assert!(script.contains("24.04|26.04) CODENAME=noble"));
    assert!(script.contains("amdgpu-install"));
    assert!(script.contains("--usecase=rocm"));
    assert!(script.contains("reboot_required"));
    assert!(script.contains("repo.radeon.com/amdgpu-install"));
}

// --- is_container_name_conflict / is_oci_runtime_error classifiers ---

#[test]
fn detects_container_name_conflict_from_docker_daemon_message() {
    let output = r#"Error response from daemon: Conflict. The container name "/ci-hub-app" is already in use by container "8dfafdbc3a40". You have to remove (or rename) that container to be able to reuse that name."#;
    assert!(is_container_name_conflict(output));
    assert!(!is_oci_runtime_error(output));
}

#[test]
fn detects_container_name_conflict_case_insensitively() {
    let output = r#"service-app-1  Recreate
Error response from daemon: CONFLICT. The container name "/ci-hub-app" IS ALREADY IN USE BY CONTAINER "8dfafdbc3a40"."#;
    assert!(is_container_name_conflict(output));
}

#[test]
fn does_not_treat_port_allocation_failure_as_container_name_conflict() {
    let output = "Error response from daemon: driver failed programming external connectivity on endpoint ci-hub-app-1: Bind for 0.0.0.0:5432 failed: port is already allocated";
    assert!(!is_container_name_conflict(output));
}

#[test]
fn detects_host_port_bind_conflict_from_traefik_publish_error() {
    let output = r#"Error response from daemon: ports are not available: exposing port TCP 0.0.0.0:443 -> 127.0.0.1:0: listen tcp 0.0.0.0:443: bind: address already in use"#;
    assert!(is_host_port_bind_conflict(output));
    assert!(!is_container_name_conflict(output));
}

#[test]
fn detects_oci_runtime_create_failed_message() {
    let output = r#"Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: exec: "/app/start.sh": stat /app/start.sh: no such file or directory: unknown"#;
    assert!(is_oci_runtime_error(output));
    assert!(!is_container_name_conflict(output));
}

#[test]
fn detects_failed_to_create_shim_task_message() {
    let output = "service-app-1  Starting\nError response from daemon: failed to create shim task: context deadline exceeded: unknown";
    assert!(is_oci_runtime_error(output));
}

#[test]
fn does_not_treat_pull_access_denied_as_oci_runtime_error() {
    let output = "Error response from daemon: pull access denied for ci-hub-app, repository does not exist or may require 'docker login'";
    assert!(!is_oci_runtime_error(output));
}

// --- Hub Node arch check against a stand-in Docker engine ---

/// An engine running the Hub, whose Node prints `node_arch` for `process.arch`.
struct FakeHubEngine {
    /// False acts like the WSL engine at `tcp://127.0.0.1:2376`: `docker exec` exits 0 whatever the
    /// command did and prints only `plain_exec_prints`.
    streams_output: bool,
    /// With `streams_output` false, the part of Node's answer a plain `docker exec` brings back, as
    /// when the WSL engine passes on only the first part of the output. Empty by default.
    plain_exec_prints: &'static str,
    node_arch: &'static str,
    node_exit: i32,
    /// The Hub container isn't running, so docker refuses every `docker exec`.
    stopped: bool,
    /// The docker CLI can't be started.
    no_docker: bool,
    /// `docker cp` finds nothing, so no result comes back through the copy route.
    copy_fails: bool,
    /// Folders the copy route left in the container, with what Node printed.
    container_dirs: RefCell<HashMap<String, String>>,
    calls: RefCell<Vec<String>>,
}

impl FakeHubEngine {
    fn new(streams_output: bool, node_arch: &'static str) -> Self {
        Self {
            streams_output,
            plain_exec_prints: "",
            node_arch,
            node_exit: 0,
            stopped: false,
            no_docker: false,
            copy_fails: false,
            container_dirs: RefCell::new(HashMap::new()),
            calls: RefCell::new(Vec::new()),
        }
    }

    fn streaming_engine(node_arch: &'static str) -> Self {
        Self::new(true, node_arch)
    }

    fn wsl_engine(node_arch: &'static str) -> Self {
        Self::new(false, node_arch)
    }

    fn used_copy_route(&self) -> bool {
        self.calls
            .borrow()
            .iter()
            .any(|call| call.starts_with("exec -d "))
    }

    /// How many times Node ran, by a plain `docker exec` or through the copy route.
    fn node_starts(&self) -> usize {
        self.calls
            .borrow()
            .iter()
            .filter(|call| call.ends_with(" node -p process.arch"))
            .count()
    }

    fn docker(&self, args: &[&str]) -> std::io::Result<Output> {
        self.calls.borrow_mut().push(args.join(" "));
        if self.no_docker {
            return Err(std::io::Error::from(std::io::ErrorKind::NotFound));
        }
        let printed = format!("{}\n", self.node_arch);
        match args {
            ["exec", ..] if self.stopped => Ok(output(
                1,
                "",
                "Error response from daemon: container 3c5e0f1b2a7d is not running",
            )),
            ["exec", "-d", _, "rm", "-rf", dir] => {
                self.container_dirs.borrow_mut().remove(*dir);
                Ok(output(0, "", ""))
            }
            ["exec", "-d", _, "sh", "-c", _, "sh", dir, "node", "-p", "process.arch"] => {
                self.container_dirs
                    .borrow_mut()
                    .insert(dir.to_string(), printed);
                Ok(output(0, "", ""))
            }
            ["exec", _, "node", "-p", "process.arch"] if self.streams_output => {
                Ok(output(self.node_exit, &printed, ""))
            }
            ["exec", _, "node", "-p", "process.arch"] => Ok(output(0, self.plain_exec_prints, "")),
            ["cp", source, target] => fake_copy_route_cp(source, target, |dir| {
                let stdout = self.container_dirs.borrow().get(dir).cloned()?;
                (!self.copy_fails).then_some((self.node_exit, stdout, String::new()))
            }),
            _ => Ok(output(
                1,
                "",
                &format!("fake docker: unexpected call {args:?}"),
            )),
        }
    }

    /// Runs the arch check against this engine and returns the desktop log it wrote.
    fn check_arch(&self, expected: &str) -> String {
        let data_dir = tempfile::tempdir().expect("tempdir");
        let docker = |args: &[&str]| self.docker(args);
        // The fake has a result ready at the first look, so the copy route needn't wait.
        let hub = ContainerReader::new(&docker, "ci-hub", Duration::ZERO);
        log_hub_node_arch(&hub, expected, data_dir.path());
        desktop_log(data_dir.path())
    }
}

#[test]
fn hub_node_arch_is_ok_from_a_plain_exec_on_an_engine_that_streams_exec_output() {
    let engine = FakeHubEngine::streaming_engine("x64");

    let log = engine.check_arch("x64");

    assert!(
        log.contains("Hub Node arch ok: process.arch=x64"),
        "log: {log}"
    );
    assert!(
        !engine.used_copy_route(),
        "calls: {:?}",
        engine.calls.borrow()
    );
}

#[test]
fn hub_node_arch_is_read_through_the_copy_route_on_an_engine_that_drops_exec_output() {
    let engine = FakeHubEngine::wsl_engine("x64");

    let log = engine.check_arch("x64");

    assert!(
        log.contains("Hub Node arch ok: process.arch=x64"),
        "log: {log}"
    );
    assert!(!log.contains("mismatch"), "log: {log}");
    assert!(
        engine.container_dirs.borrow().is_empty(),
        "the copy route left its folders behind"
    );
}

#[test]
fn hub_node_arch_that_cannot_be_read_is_not_a_mismatch() {
    let mut copy_fails = FakeHubEngine::wsl_engine("x64");
    copy_fails.copy_fails = true;
    for (engine, reason) in [
        (copy_fails, "No result came back from ci-hub"),
        (FakeHubEngine::wsl_engine(""), "node printed nothing."),
        (FakeHubEngine::streaming_engine(""), "node printed nothing."),
    ] {
        let log = engine.check_arch("x64");

        assert!(
            log.contains(&format!("Hub Node arch not read: {reason}")),
            "log: {log}"
        );
        assert!(!log.contains("mismatch"), "log: {log}");
    }
}

#[test]
fn hub_node_arch_check_logs_the_reason_when_docker_or_node_fails() {
    let mut stopped = FakeHubEngine::streaming_engine("x64");
    stopped.stopped = true;
    let mut no_docker = FakeHubEngine::streaming_engine("x64");
    no_docker.no_docker = true;
    let mut node_crashes = FakeHubEngine::streaming_engine("");
    node_crashes.node_exit = 139;
    let mut node_crashes_on_wsl = FakeHubEngine::wsl_engine("");
    node_crashes_on_wsl.node_exit = 139;
    for (engine, reason) in [
        (stopped, "container 3c5e0f1b2a7d is not running"),
        (no_docker, "Failed to exec into ci-hub"),
        (node_crashes, "node exited with status 139."),
        (node_crashes_on_wsl, "node exited with status 139."),
    ] {
        let log = engine.check_arch("x64");

        assert!(log.contains("Hub Node arch not read: "), "log: {log}");
        assert!(log.contains(reason), "log: {log}");
        assert!(!log.contains("mismatch"), "log: {log}");
    }
}

#[test]
fn hub_node_arch_mismatch_is_reported_on_either_engine() {
    // An engine that streams exec output answers from one plain exec, with no copy route.
    for (engine, node_starts) in [
        (FakeHubEngine::streaming_engine("arm64"), 1),
        (FakeHubEngine::wsl_engine("arm64"), 2),
    ] {
        let log = engine.check_arch("x64");

        assert!(
            log.contains(
                "WARNING: Hub Node arch mismatch: container process.arch=arm64, desktop expects x64."
            ),
            "log: {log}"
        );
        assert!(!log.contains("On Apple Silicon"), "log: {log}");
        assert_eq!(
            engine.node_starts(),
            node_starts,
            "calls: {:?}",
            engine.calls.borrow()
        );
        assert_eq!(
            engine.used_copy_route(),
            node_starts > 1,
            "calls: {:?}",
            engine.calls.borrow()
        );
    }
}

#[test]
fn hub_node_arch_is_ok_when_node_prints_another_line_before_it() {
    let log = FakeHubEngine::streaming_engine("preloaded\nx64").check_arch("x64");

    assert!(
        log.contains("Hub Node arch ok: process.arch=x64"),
        "log: {log}"
    );
    assert!(!log.contains("mismatch"), "log: {log}");
}

#[test]
fn hub_node_arch_mismatch_names_the_arch_when_node_prints_another_line_before_it() {
    let log = FakeHubEngine::streaming_engine("preloaded\narm64").check_arch("x64");

    assert!(
        log.contains(
            "WARNING: Hub Node arch mismatch: container process.arch=arm64, desktop expects x64."
        ),
        "log: {log}"
    );
}

#[test]
fn hub_node_arch_mismatch_gives_the_apple_silicon_advice_only_on_macos() {
    let log = FakeHubEngine::streaming_engine("x64").check_arch("arm64");

    assert!(log.contains("Hub Node arch mismatch"), "log: {log}");
    assert_eq!(
        log.contains("On Apple Silicon"),
        cfg!(target_os = "macos"),
        "log: {log}"
    );
}

#[test]
fn hub_node_arch_mismatch_is_reported_on_a_streaming_engine_whose_copy_route_fails() {
    let mut engine = FakeHubEngine::streaming_engine("arm64");
    engine.copy_fails = true;

    let log = engine.check_arch("x64");

    assert!(
        log.contains(
            "WARNING: Hub Node arch mismatch: container process.arch=arm64, desktop expects x64."
        ),
        "log: {log}"
    );
    assert!(!log.contains("Hub Node arch not read"), "log: {log}");
}

#[test]
fn hub_node_arch_plain_exec_answer_with_no_arch_line_takes_the_copy_route() {
    // A preload script prints a line before Node does and only that line comes back.
    let mut engine = FakeHubEngine::wsl_engine("preloaded\nx64");
    engine.plain_exec_prints = "preloaded";

    let log = engine.check_arch("x64");

    assert!(
        log.contains("Hub Node arch ok: process.arch=x64"),
        "log: {log}"
    );
    assert!(!log.contains("mismatch"), "log: {log}");
    assert!(
        engine.used_copy_route(),
        "calls: {:?}",
        engine.calls.borrow()
    );
}

#[test]
fn hub_node_arch_missing_from_the_list_of_node_arches_is_still_a_mismatch() {
    for engine in [
        FakeHubEngine::streaming_engine("riscv32"),
        FakeHubEngine::wsl_engine("riscv32"),
    ] {
        let log = engine.check_arch("x64");

        assert!(
            log.contains(
                "WARNING: Hub Node arch mismatch: container process.arch=riscv32, desktop expects x64."
            ),
            "log: {log}"
        );
        assert!(!log.contains("Hub Node arch not read"), "log: {log}");
    }
}

#[test]
fn a_hub_wait_ends_at_the_later_of_its_own_end_and_keep_waiting() {
    let now = std::time::Instant::now();
    let own = now + Duration::from_secs(60);

    assert_eq!(later_deadline(own, None), own);
    assert_eq!(later_deadline(own, Some(now)), own);
    assert_eq!(
        later_deadline(own, Some(own + Duration::from_secs(1))),
        own + Duration::from_secs(1)
    );
}

/// Held by the tests that set the start waits' process-wide state, so they don't undo each other.
static START_WAIT_STATE: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[test]
fn keep_waiting_buys_another_question_and_time_to_answer_it() {
    let _state = START_WAIT_STATE.lock().unwrap_or_else(|e| e.into_inner());
    let pressed = std::time::Instant::now();
    let until = keep_waiting_for_hub();

    // The screen asks again after another three minutes; the start must still be waiting then,
    // with time left for the answer.
    assert!(
        until
            >= pressed
                + Duration::from_secs(STARTUP_SCREEN_STUCK_AFTER_SECS + KEEP_WAITING_ANSWER_SECS)
    );
    // Pressing again never brings the end closer.
    assert!(keep_waiting_for_hub() >= until);
    begin_start_waits();
}

#[test]
fn a_wait_keeps_polling_past_its_own_end_while_keep_waiting_moved_it() {
    let polls = std::cell::Cell::new(0);
    let healthy_on_third_poll = |_: &str| {
        polls.set(polls.get() + 1);
        if polls.get() >= 3 {
            "running:healthy".to_string()
        } else {
            "running:starting".to_string()
        }
    };
    let moved_to = std::time::Instant::now() + Duration::from_secs(30);

    // Its own end has passed before the first poll: only the moved end keeps it going.
    let result = wait_for_named_containers(
        &["ci-hub"],
        "Hub",
        Duration::ZERO,
        || Some(moved_to),
        || false,
        healthy_on_third_poll,
        Duration::from_millis(1),
    );
    assert_eq!(result, Ok(()));
    assert_eq!(polls.get(), 3);

    let unmoved = wait_for_named_containers(
        &["ci-hub"],
        "Hub",
        Duration::ZERO,
        || None,
        || false,
        |_: &str| "running:starting".to_string(),
        Duration::from_millis(1),
    );
    assert!(
        unmoved
            .as_ref()
            .is_err_and(|error| error.starts_with("Timed out waiting for Hub")),
        "{unmoved:?}"
    );
}

/// Restart Hub on "hasn't finished starting" stops the Hub while the start still waits. The start
/// used to wait out its time on containers that were gone, so the restart's own start was skipped
/// as a duplicate and the Hub stayed down.
#[test]
fn a_stop_ends_a_start_that_is_waiting_for_the_hub() {
    let polls = std::cell::Cell::new(0);
    let result = wait_for_named_containers(
        &["ci-hub"],
        "Hub",
        Duration::from_secs(5),
        || None,
        || true,
        |_: &str| {
            polls.set(polls.get() + 1);
            "running:starting".to_string()
        },
        Duration::from_millis(1),
    );
    assert_eq!(result, Err(START_ENDED_BY_STOP.to_string()));
    assert_eq!(polls.get(), 0);
    // The start ends without a failure to show or retry, whichever wait it was in.
    assert!(ended_by_stop(&format!(
        "docker compose up -d succeeded but Hub did not become ready: {START_ENDED_BY_STOP}"
    )));
    assert!(ended_by_stop(&format!(
        "Database did not become healthy after bootstrap: {START_ENDED_BY_STOP}"
    )));
}

/// The stop began between the stop check and the look: the container the stop took down reads as
/// exited, which would otherwise fail the start for good.
#[test]
fn a_container_a_stop_took_down_does_not_fail_the_start() {
    let looked = std::cell::Cell::new(false);
    let result = wait_for_named_containers(
        &["ci-hub"],
        "Hub",
        Duration::from_secs(5),
        || None,
        || looked.get(),
        |_: &str| {
            looked.set(true);
            "exited:unhealthy".to_string()
        },
        Duration::from_millis(1),
    );
    assert_eq!(result, Err(START_ENDED_BY_STOP.to_string()));

    let not_stopped = wait_for_named_containers(
        &["ci-hub"],
        "Hub",
        Duration::from_secs(5),
        || None,
        || false,
        |_: &str| "exited:unhealthy".to_string(),
        Duration::from_millis(1),
    );
    assert!(
        not_stopped
            .as_ref()
            .is_err_and(|error| error.contains("exited during startup")),
        "{not_stopped:?}"
    );
}

#[test]
fn only_a_stop_after_the_start_began_ends_its_waits() {
    let _state = START_WAIT_STATE.lock().unwrap_or_else(|e| e.into_inner());
    note_hub_stop();
    begin_start_waits();
    assert!(!stopped_since_start_began(), "a stop before the start");

    note_hub_stop();
    assert!(stopped_since_start_began(), "a stop during the start");
    assert_eq!(end_if_stopped(), Err(START_ENDED_BY_STOP.to_string()));

    // The restart's own start, after its stop.
    begin_start_waits();
    assert!(!stopped_since_start_began());
    assert_eq!(end_if_stopped(), Ok(()));
    // With no start running, a restart goes on at once.
    assert!(wait_for_running_start_to_end(Duration::ZERO));
}

/// Between the start a restart ended and the restart's own start, its stop still runs. The
/// watchdog restarted ci-hub in that gap on a test machine.
#[test]
fn the_watchdog_leaves_the_stack_alone_while_the_app_stops_it() {
    let _state = START_WAIT_STATE.lock().unwrap_or_else(|e| e.into_inner());
    let stop = StackChange::begin();
    assert!(hub_stack_busy());
    drop(stop);
}

#[test]
fn a_start_outlasts_the_keep_waiting_question_on_both_startup_screens() {
    let bootstrap = include_str!("../../../../bootstrap/bootstrap.js");
    let app = include_str!("../../../../../frontend/src/components/hub-status/hub-status.tsx");
    assert_eq!(STARTUP_SCREEN_STUCK_AFTER_SECS, 180);
    assert!(bootstrap.contains("const STUCK_AFTER_MS = 3 * 60 * 1000;"));
    assert!(app.contains("const STUCK_AFTER_SECONDS = 180;"));

    // Checked when the tests compile: the start outlasts the question and the time to answer it.
    // The database and message queue come first, and the question can come while either waits.
    const _: () = assert!(
        HUB_START_HEALTHY_TIMEOUT_SECS
            >= STARTUP_SCREEN_STUCK_AFTER_SECS + KEEP_WAITING_ANSWER_SECS
    );
    const _: () = assert!(
        DB_START_HEALTHY_TIMEOUT_SECS >= STARTUP_SCREEN_STUCK_AFTER_SECS + KEEP_WAITING_ANSWER_SECS
    );
    assert!(bootstrap.contains("keep_waiting_for_hub_command"));
    assert!(app.contains("keep_waiting_for_hub_command"));
}

/// An engine with the Hub queue's container, which mounts a volume without a name.
struct FakeQueueEngine {
    queue_container: RefCell<bool>,
    volumes: RefCell<Vec<String>>,
}

impl FakeQueueEngine {
    fn docker(&self, args: &[&str]) -> std::io::Result<Output> {
        let queue = *self.queue_container.borrow();
        match args {
            ["container", "inspect", "--format", _, "ci-hub-queue", "ci-os-hub-queue"] => {
                // One of the two names is always missing, which docker reports with exit 1. A bind
                // mount has no name, so it prints an empty line.
                let mounts = format!("\n{}\nsome_named_volume\n", queue_volume());
                let missing = "Error response from daemon: No such container: ci-os-hub-queue";
                Ok(output(1, if queue { &mounts } else { "" }, missing))
            }
            ["volume", "rm", name] if queue => Ok(output(
                1,
                "",
                &format!("Error response from daemon: remove {name}: volume is in use"),
            )),
            ["volume", "rm", name] => {
                self.volumes.borrow_mut().retain(|volume| volume != name);
                Ok(output(0, name, ""))
            }
            ["rm", "-f", "stuck"] => {
                Ok(output(1, "", "Error response from daemon: device is busy"))
            }
            ["rm", "-f", name] => {
                if *name == "ci-hub-queue" {
                    *self.queue_container.borrow_mut() = false;
                }
                Ok(output(0, name, ""))
            }
            _ => panic!("fake docker: unexpected call {args:?}"),
        }
    }
}

fn queue_volume() -> String {
    "7f1d2c93b8e04a56".repeat(4)
}

fn queue_engine() -> FakeQueueEngine {
    FakeQueueEngine {
        queue_container: RefCell::new(true),
        volumes: RefCell::new(vec![
            queue_volume(),
            "ci_hub_pgdata".to_string(),
            "some_named_volume".to_string(),
        ]),
    }
}

#[test]
fn the_queues_unnamed_volume_goes_once_its_container_is_gone() {
    let engine = queue_engine();
    let docker = |args: &[&str]| engine.docker(args);
    let data_dir = tempfile::tempdir().expect("tempdir");

    let volumes = anonymous_queue_volumes(&docker);
    assert_eq!(volumes, [queue_volume()], "named volumes must stay out");
    *engine.queue_container.borrow_mut() = false;
    remove_queue_volumes(&docker, &volumes, data_dir.path());

    assert_eq!(
        *engine.volumes.borrow(),
        ["ci_hub_pgdata", "some_named_volume"]
    );
    let log = desktop_log(data_dir.path());
    assert!(
        log.contains("Removed the Hub queue's unused volume"),
        "log: {log}"
    );
}

#[test]
fn the_queues_unnamed_volume_stays_while_a_container_uses_it() {
    let engine = queue_engine();
    let docker = |args: &[&str]| engine.docker(args);
    let data_dir = tempfile::tempdir().expect("tempdir");

    remove_queue_volumes(&docker, &anonymous_queue_volumes(&docker), data_dir.path());

    assert_eq!(engine.volumes.borrow().len(), 3);
    let log = desktop_log(data_dir.path());
    assert!(
        log.contains("Docker kept the Hub queue's volume"),
        "log: {log}"
    );
}

#[test]
fn no_queue_container_or_no_docker_means_no_volume_to_remove() {
    let engine = queue_engine();
    *engine.queue_container.borrow_mut() = false;
    assert!(anonymous_queue_volumes(&|args: &[&str]| engine.docker(args)).is_empty());
    assert!(anonymous_queue_volumes(&|_: &[&str]| {
        Err(std::io::Error::from(std::io::ErrorKind::NotFound))
    })
    .is_empty());
}

#[test]
fn freeing_a_port_removes_only_the_hubs_own_containers() {
    let stopped = [
        "Exited (0) 2 days ago",
        "Created",
        "Restarting (1) 5 seconds ago",
    ];
    for status in stopped {
        for ours in [
            "traefik",
            "ci-hub",
            "ci-os-hub",
            "ci-hub-queue",
            "ci-hub-db",
        ] {
            assert!(
                should_release_port_publisher(ours, status, false),
                "{ours} {status}"
            );
        }
        for other in ["nginx", "myproject-web-1", "my-traefik", "ci-hub-backup"] {
            for force_traefik in [false, true] {
                assert!(
                    !should_release_port_publisher(other, status, force_traefik),
                    "{other} {status}"
                );
            }
        }
    }

    let running = "Up 3 hours (healthy)";
    assert!(!should_release_port_publisher("ci-hub", running, true));
    assert!(!should_release_port_publisher("nginx", running, true));
    assert!(!should_release_port_publisher("traefik", running, false));
    assert!(should_release_port_publisher("traefik", running, true));
}

#[test]
fn freeing_a_port_the_queue_holds_takes_its_unnamed_volume() {
    let engine = queue_engine();
    let docker = |args: &[&str]| engine.docker(args);
    let data_dir = tempfile::tempdir().expect("tempdir");

    let removed = force_remove_container(&docker, "ci-hub-queue", true, data_dir.path());

    assert!(removed.expect("docker ran").status.success());
    assert_eq!(
        *engine.volumes.borrow(),
        ["ci_hub_pgdata", "some_named_volume"]
    );
}

#[test]
fn freeing_a_port_leaves_volumes_when_docker_refuses_or_the_container_is_not_the_queue() {
    let engine = queue_engine();
    let calls = RefCell::new(Vec::new());
    let docker = |args: &[&str]| {
        calls.borrow_mut().push(args.join(" "));
        engine.docker(args)
    };
    let data_dir = tempfile::tempdir().expect("tempdir");

    let refused = force_remove_container(&docker, "stuck", true, data_dir.path());
    assert!(!refused.expect("docker ran").status.success());
    assert!(!calls
        .borrow()
        .iter()
        .any(|call| call.starts_with("volume rm")));

    calls.borrow_mut().clear();
    force_remove_container(&docker, "someone-elses", false, data_dir.path()).expect("docker ran");
    assert_eq!(*calls.borrow(), ["rm -f someone-elses"]);
    assert_eq!(engine.volumes.borrow().len(), 3);
}

/// Only Traefik, which has no volume without a name, is force-removed outside the helper.
#[test]
fn containers_that_hold_a_port_are_removed_in_one_place() {
    let sources = [
        include_str!("../containers.rs"),
        include_str!("../runtime_state.rs"),
    ];
    let removals: Vec<&str> = sources
        .iter()
        .flat_map(|source| source.lines())
        .filter(|line| line.contains("[\"rm\", \"-f\""))
        .map(str::trim)
        .collect();
    assert_eq!(
        removals,
        [
            ".args([\"rm\", \"-f\", \"traefik\"])",
            "let output = docker(&[\"rm\", \"-f\", container])?;"
        ]
    );
}

/// Every stop of the Hub stack goes through the helper that removes the queue's volume.
#[test]
fn compose_down_for_the_hub_is_run_in_one_place() {
    let sources = [
        include_str!("../containers.rs"),
        include_str!("../lifecycle.rs"),
    ];
    let downs: usize = sources
        .iter()
        .map(|source| source.matches("\"down\",").count())
        .sum();
    assert_eq!(downs, 1);
}
