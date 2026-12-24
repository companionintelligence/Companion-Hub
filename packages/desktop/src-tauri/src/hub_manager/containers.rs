//! Container conflict healing, port release and health waiting.

use super::*;
use std::process::Output;

const TRAEFIK_REMOVE_ATTEMPTS: u32 = 4;
const TRAEFIK_REMOVE_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);
const TRAEFIK_GONE_POLL_ATTEMPTS: u32 = 20;
const TRAEFIK_GONE_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(500);

/// An engine refusal that clears on its own: the old process is still stopping, or another
/// recreate is already removing the same container.
pub(crate) fn is_transient_container_removal_failure(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("could not kill container")
        || lower.contains("marked for removal")
        || lower.contains("did not receive an exit event")
}

/// Removes the Traefik container before a recreate. A refusal that clears on its own is retried
/// after a pause, and a removal that succeeds is followed by a wait until the name is free, because
/// compose cannot recreate Traefik while the old container still holds the name.
pub(crate) fn remove_existing_traefik_container(data_dir: &Path) -> Result<(), String> {
    let mut attempt = 1;
    loop {
        match remove_traefik_container_once(data_dir) {
            Ok(()) => return wait_until_traefik_gone(),
            Err(error)
                if attempt < TRAEFIK_REMOVE_ATTEMPTS
                    && is_transient_container_removal_failure(&error) =>
            {
                // The line carries no error text: a refusal that a retry clears is not a fault.
                let _ = append_desktop_log_for(
                    data_dir,
                    "hub.start",
                    &format!(
                        "Traefik removal was refused (attempt {attempt} of {TRAEFIK_REMOVE_ATTEMPTS}); trying again in {}s.",
                        TRAEFIK_REMOVE_RETRY_DELAY.as_secs()
                    ),
                );
                std::thread::sleep(TRAEFIK_REMOVE_RETRY_DELAY);
                attempt += 1;
            }
            Err(error) => return Err(error),
        }
    }
}

/// Waits until `docker container inspect traefik` reports that the name is free.
fn wait_until_traefik_gone() -> Result<(), String> {
    for _ in 0..TRAEFIK_GONE_POLL_ATTEMPTS {
        let output = docker_command()
            .args(["container", "inspect", "traefik"])
            .output()
            .map_err(|error| format!("Could not check the Traefik container: {error}"))?;
        if output.status.success() {
            std::thread::sleep(TRAEFIK_GONE_POLL_INTERVAL);
            continue;
        }
        let combined = format_command_output(
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        );
        if is_docker_missing_resource_message(&combined) {
            return Ok(());
        }
        return Err(format!("Could not check the Traefik container. {combined}"));
    }
    Err("The Traefik container is still present after its removal.".to_string())
}

fn remove_traefik_container_once(data_dir: &Path) -> Result<(), String> {
    let output = docker_command()
        .args(["rm", "-f", "traefik"])
        .output()
        .map_err(|error| {
            format!(
                "Failed to remove the existing Traefik container before recreate: {}",
                error
            )
        })?;

    let combined_output = format_command_output(
        &String::from_utf8_lossy(&output.stdout),
        &String::from_utf8_lossy(&output.stderr),
    );

    // `docker rm -f` exits 0 even when the container is already gone, but still
    // prints "No such container" to stderr. Treat that as a normal clean-state
    // condition — not a failure and not an error-level telemetry event.
    if is_docker_missing_resource_message(&combined_output) {
        let _ = append_desktop_log_for(
            data_dir,
            "hub.start",
            "Traefik recreate was requested, but no existing Traefik container was present.",
        );
        return Ok(());
    }

    if output.status.success() {
        let message = if combined_output.is_empty() {
            "Removed existing Traefik container before recreate.".to_string()
        } else {
            format!(
                "Removed existing Traefik container before recreate. {}",
                combined_output
            )
        };
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        return Ok(());
    }

    if combined_output.is_empty() {
        Err(format!(
            "Failed to remove the existing Traefik container before recreate (exit code {:?}).",
            output.status.code()
        ))
    } else {
        Err(format!(
            "Failed to remove the existing Traefik container before recreate. {}",
            combined_output
        ))
    }
}

/// Remove a Traefik container that is not running but still holds 80/443 via docker-proxy.
///
/// Docker can leave a `created` (or exited) Traefik container with published ports while
/// `compose up` fails on the next start with "ports are not available".
pub(crate) fn ensure_traefik_container_released(data_dir: &Path) -> Result<(), String> {
    let output = docker_command()
        .args(["inspect", "traefik", "--format", "{{.State.Status}}"])
        .output()
        .map_err(|error| format!("Failed to inspect Traefik container state: {}", error))?;

    if !output.status.success() {
        let combined = format_command_output(
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        );
        if is_docker_missing_resource_message(&combined) {
            return Ok(());
        }
        return Err(format!(
            "Failed to inspect Traefik container state. {}",
            combined
        ));
    }

    let status = String::from_utf8_lossy(&output.stdout)
        .trim()
        .to_lowercase();
    if status == "running" || status == "restarting" {
        return Ok(());
    }

    let _ = append_desktop_log_for(
        data_dir,
        "hub.start",
        &format!(
            "Removing non-running Traefik container (state={}) to release host ports 80/443.",
            status
        ),
    );
    remove_existing_traefik_container(data_dir)
}

/// Runs `docker compose down --remove-orphans` for the Hub stack, then removes the volume its queue
/// used. That volume has no name, so `down` keeps it, no later container mounts it again, and each
/// update or Stop Hub left one more behind. `down -v` isn't the way: it takes the database too.
pub(crate) fn compose_down_hub_stack(
    compose_path: &Path,
    env_path: &Path,
    data_dir: &Path,
) -> std::io::Result<Output> {
    let docker = |args: &[&str]| docker_command().args(args).output();
    let queue_volumes = anonymous_queue_volumes(&docker);
    let output = docker_command()
        .envs(compose_env_file_vars(env_path))
        .args([
            "compose",
            "--env-file",
            &env_path.to_string_lossy(),
            "--project-name",
            "ci-hub",
            "-f",
            &compose_path.to_string_lossy(),
            "down",
            "--remove-orphans",
        ])
        .output()?;
    remove_queue_volumes(&docker, &queue_volumes, data_dir);
    Ok(output)
}

/// The volumes without a name that the Hub queue's container mounts. Docker names those with 64 hex
/// digits. Empty when there is no such container or Docker can't say.
pub(crate) fn anonymous_queue_volumes(
    docker: &dyn Fn(&[&str]) -> std::io::Result<Output>,
) -> Vec<String> {
    let mut args = vec![
        "container",
        "inspect",
        "--format",
        "{{range .Mounts}}{{println .Name}}{{end}}",
    ];
    args.extend(HUB_QUEUE_NAMES);
    // Docker exits 1 when it lacks either container, and still prints what it knows of the other.
    let Ok(output) = docker(&args) else {
        return Vec::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|name| name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_string)
        .collect()
}

/// Removes them once the queue's container is gone. Docker refuses while a container still uses one,
/// as after a `down` that didn't finish, and then it stays. Never a reason to fail the stop.
pub(crate) fn remove_queue_volumes(
    docker: &dyn Fn(&[&str]) -> std::io::Result<Output>,
    volumes: &[String],
    data_dir: &Path,
) {
    for volume in volumes {
        let removed = docker(&["volume", "rm", volume]).is_ok_and(|output| output.status.success());
        let _ = append_desktop_log_for(
            data_dir,
            "hub.cleanup",
            &if removed {
                format!("Removed the Hub queue's unused volume {volume}.")
            } else {
                format!("Docker kept the Hub queue's volume {volume}.")
            },
        );
    }
}

/// Runs `docker rm -f` on a container that holds a host port. When it is the Hub queue's, the volume
/// without a name that it mounted goes too, since no later container mounts that again. Not `rm -v`:
/// the port can belong to a container that isn't the Hub's, and its volumes are not ours to delete.
pub(crate) fn force_remove_container(
    docker: &dyn Fn(&[&str]) -> std::io::Result<Output>,
    container: &str,
    is_queue: bool,
    data_dir: &Path,
) -> std::io::Result<Output> {
    let queue_volumes = if is_queue {
        anonymous_queue_volumes(docker)
    } else {
        Vec::new()
    };
    let output = docker(&["rm", "-f", container])?;
    if output.status.success() {
        remove_queue_volumes(docker, &queue_volumes, data_dir);
    }
    Ok(output)
}

/// Remove stale project containers left behind by a previous installation.
/// Runs `docker compose down --remove-orphans` to clean up before a fresh start.
pub fn cleanup_stale_project_containers(
    compose_path: &Path,
    env_path: &Path,
    data_dir: &Path,
) -> Result<(), String> {
    let _ = append_desktop_log_for(
        data_dir,
        "hub.cleanup",
        "Cleaning up stale containers before start.",
    );

    let output = compose_down_hub_stack(compose_path, env_path, data_dir).map_err(|e| {
        let message = format!("Failed to run cleanup compose down: {}", e);
        let _ = append_desktop_log_for(data_dir, "hub.cleanup", &message);
        message
    })?;

    let combined_output = format_command_output(
        &String::from_utf8_lossy(&output.stdout),
        &String::from_utf8_lossy(&output.stderr),
    );

    // Log result but treat non-zero exit as non-fatal — the subsequent start
    // will surface any real problem.
    if output.status.success() {
        let _ = append_desktop_log_for(
            data_dir,
            "hub.cleanup",
            &format!("Stale container cleanup succeeded. {}", combined_output),
        );
    } else {
        let _ = append_desktop_log_for(
            data_dir,
            "hub.cleanup",
            &format!(
                "Stale container cleanup returned non-zero (non-fatal). {}",
                combined_output
            ),
        );
    }

    Ok(())
}

/// Returns `true` if the error output indicates a Docker container name conflict
/// ("is already in use by container").
pub(crate) fn is_container_name_conflict(output: &str) -> bool {
    let lower = output.to_lowercase();
    lower.contains("is already in use by container")
}

/// Returns `true` if the error output indicates an OCI runtime creation failure.
pub(crate) fn is_oci_runtime_error(output: &str) -> bool {
    let lower = output.to_lowercase();
    lower.contains("oci runtime create failed") || lower.contains("failed to create shim task")
}

pub(crate) fn is_docker_config_mount_path_error(output: &str) -> bool {
    let lower = output.to_lowercase();
    lower.contains("docker-config.json")
        && (lower.contains("not a directory")
            || lower.contains("is a directory")
            || lower.contains("mount a directory onto a file"))
}

/// Returns `true` when Docker cannot publish Traefik's HTTP/HTTPS host ports.
pub(crate) fn is_host_port_bind_conflict(output: &str) -> bool {
    let lower = output.to_lowercase();
    lower.contains("ports are not available")
        || lower.contains("address already in use")
        || lower.contains("bind: address already in use")
        || lower.contains("port is already allocated")
}

const HUB_STACK_CONTAINERS: &[&str] = &[
    HUB_CONTAINER,
    LEGACY_HUB_CONTAINER,
    "ci-hub-db",
    HUB_QUEUE,
    LEGACY_HUB_QUEUE,
    "traefik",
    "cloudflared",
    "hub-tailscale",
];

/// Remove stopped Hub stack containers (and optionally Traefik) that still claim
/// a host port publish mapping. Running non-Hub containers are left alone so we
/// can reassign HTTP_PORT/HTTPS_PORT instead of killing unrelated services.
pub(crate) fn release_stale_port_publishers(
    port: u16,
    data_dir: &Path,
    force_traefik: bool,
) -> Result<(), String> {
    let filter = format!("publish={}", port);
    let output = docker_command()
        .args([
            "ps",
            "-a",
            "--format",
            "{{.ID}}\t{{.Names}}\t{{.Status}}",
            "--filter",
            &filter,
        ])
        .output()
        .map_err(|error| {
            format!(
                "Failed to list containers publishing host port {}: {}",
                port, error
            )
        })?;

    if !output.status.success() {
        return Ok(());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        let parts: Vec<&str> = line.splitn(3, '\t').collect();
        if parts.len() < 3 {
            continue;
        }
        let id = parts[0].trim();
        let names = parts[1].trim();
        let status = parts[2].trim();
        if id.is_empty() {
            continue;
        }

        let status_lower = status.to_lowercase();
        let is_running = status_lower.starts_with("up");
        let is_traefik = names
            .split(',')
            .any(|name| name.trim().eq_ignore_ascii_case("traefik"));
        let is_ours = names.split(',').any(|name| {
            HUB_STACK_CONTAINERS
                .iter()
                .any(|container| name.trim().eq_ignore_ascii_case(container))
        });

        let should_remove = if force_traefik && is_traefik {
            true
        } else if is_traefik && !is_running {
            true
        } else if is_ours && !is_running {
            true
        } else if !is_running {
            true
        } else {
            false
        };

        if !should_remove {
            continue;
        }

        let _ = append_desktop_log_for(
            data_dir,
            "hub.start",
            &format!(
                "Removing container {} ({}, {}) to release host port {}.",
                id, names, status, port
            ),
        );

        let is_queue = names
            .split(',')
            .any(|name| HUB_QUEUE_NAMES.contains(&name.trim()));
        let docker = |args: &[&str]| docker_command().args(args).output();
        let rm_output = force_remove_container(&docker, id, is_queue, data_dir);
        match rm_output {
            Ok(rm) if rm.status.success() => {}
            Ok(rm) => {
                let combined = format_command_output(
                    &String::from_utf8_lossy(&rm.stdout),
                    &String::from_utf8_lossy(&rm.stderr),
                );
                let _ = append_desktop_log_for(
                    data_dir,
                    "hub.start",
                    &format!(
                        "Failed to remove container {} publishing port {} (non-fatal). {}",
                        id, port, combined
                    ),
                );
            }
            Err(error) => {
                let _ = append_desktop_log_for(
                    data_dir,
                    "hub.start",
                    &format!(
                        "Failed to remove container {} publishing port {} (non-fatal): {}",
                        id, port, error
                    ),
                );
            }
        }
    }

    Ok(())
}

/// Targeted self-heal for Traefik host port bind failures.
pub(crate) fn heal_host_port_bind_conflict(
    compose_path: &Path,
    env_path: &Path,
    data_dir: &Path,
    error_output: &str,
) {
    let ports: Vec<u16> = crate::port_manager::parse_bind_conflict_port(error_output)
        .map(|port| vec![port])
        .unwrap_or_else(|| vec![80, 443]);

    for port in ports {
        let _ = release_stale_port_publishers(port, data_dir, true);
    }

    let _ = ensure_traefik_container_released(data_dir);
    let _ = ensure_container_released_if_not_running(data_dir, "ci-hub-db", "6543");
    let _ = ensure_container_released_if_not_running(data_dir, HUB_QUEUE, "5001");
    let _ = ensure_container_released_if_not_running(data_dir, LEGACY_HUB_QUEUE, "5001");
    let _ = cleanup_stale_project_containers(compose_path, env_path, data_dir);
    let _ = release_orphaned_traefik_port_proxies(data_dir);

    match crate::port_manager::refresh_ports_if_needed(env_path) {
        Ok(resolution) => {
            let mut log_lines = vec!["Port re-resolution after bind conflict:".to_string()];
            for message in &resolution.info {
                log_lines.push(format!("  INFO: {}", message));
            }
            for message in &resolution.warnings {
                log_lines.push(format!("  WARN: {}", message));
            }
            for (var, port) in &resolution.env_vars {
                if var == "HTTP_PORT" || var == "HTTPS_PORT" {
                    log_lines.push(format!("  {}={}", var, port));
                }
            }
            let _ = append_desktop_log_for(data_dir, "hub.start", &log_lines.join("\n"));
        }
        Err(error) => {
            let _ = append_desktop_log_for(
                data_dir,
                "hub.start",
                &format!(
                    "Port re-resolution after bind conflict failed (non-fatal): {}",
                    error
                ),
            );
        }
    }
}

/// On Linux, find `docker-proxy` PIDs holding Traefik's target ports with no
/// corresponding *running* container (i.e. orphaned after Docker cleanup).
///
/// `/proc/<pid>/cmdline` is world-readable even for root-owned processes, so
/// this requires no elevated privileges.  Each returned tuple is `(pid, port)`.
#[cfg(target_os = "linux")]
fn find_orphaned_traefik_proxy_pids(target_ports: &[u16]) -> Vec<(u32, u16)> {
    let mut proxy_pids: Vec<(u32, u16)> = Vec::new();

    let proc_dir = match std::fs::read_dir("/proc") {
        Ok(d) => d,
        Err(_) => return proxy_pids,
    };

    for entry in proc_dir.flatten() {
        let name = entry.file_name();
        let pid = match name.to_string_lossy().parse::<u32>() {
            Ok(n) => n,
            Err(_) => continue,
        };

        let bytes = match std::fs::read(format!("/proc/{}/cmdline", pid)) {
            Ok(b) => b,
            Err(_) => continue,
        };

        // argv is NUL-separated; last element may be empty
        let args: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();

        let is_docker_proxy = args
            .first()
            .and_then(|a| std::str::from_utf8(a).ok())
            .map(|s| s.ends_with("docker-proxy"))
            .unwrap_or(false);

        if !is_docker_proxy {
            continue;
        }

        for window in args.windows(2) {
            let key = std::str::from_utf8(window[0]).unwrap_or("");
            let val = std::str::from_utf8(window[1]).unwrap_or("");
            if key == "-host-port" {
                if let Ok(port) = val.parse::<u16>() {
                    if target_ports.contains(&port) {
                        proxy_pids.push((pid, port));
                    }
                }
            }
        }
    }

    if proxy_pids.is_empty() {
        return proxy_pids;
    }

    // Keep only proxies for ports not legitimately owned by a *running* container.
    proxy_pids
        .into_iter()
        .filter(|(_, port)| {
            let claimed = docker_command()
                .args(["ps", "-q", "--filter", &format!("publish={}", port)])
                .output()
                .map(|o| !String::from_utf8_lossy(&o.stdout).trim().is_empty())
                .unwrap_or(false);
            !claimed
        })
        .collect()
}

#[cfg(not(target_os = "linux"))]
fn find_orphaned_traefik_proxy_pids(_target_ports: &[u16]) -> Vec<(u32, u16)> {
    Vec::new()
}

/// Kill orphaned `docker-proxy` processes that may be preventing Traefik from
/// binding its host ports. Uses `sudo -n kill` when available; otherwise logs
/// remediation steps and continues startup (compose will surface a real bind error).
pub(crate) fn release_orphaned_traefik_port_proxies(data_dir: &Path) -> Result<(), String> {
    let target_ports: &[u16] = &[80, 443, 8080];
    let orphaned = find_orphaned_traefik_proxy_pids(target_ports);

    if orphaned.is_empty() {
        return Ok(());
    }

    let pids: Vec<String> = orphaned.iter().map(|(pid, _)| pid.to_string()).collect();
    let ports: Vec<String> = {
        let mut seen = std::collections::HashSet::new();
        orphaned
            .iter()
            .filter(|(_, p)| seen.insert(*p))
            .map(|(_, p)| p.to_string())
            .collect()
    };

    let _ = append_desktop_log_for(
        data_dir,
        "hub.start",
        &format!(
            "Orphaned docker-proxy processes detected on Traefik ports [{}] (PIDs: {}). Attempting cleanup.",
            ports.join(", "),
            pids.join(", ")
        ),
    );

    // Attempt: sudo -n kill <pids>
    let mut kill_args = vec!["kill"];
    kill_args.extend(pids.iter().map(String::as_str));

    let kill_ok = std::process::Command::new("sudo")
        .arg("-n")
        .args(&kill_args)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);

    if kill_ok {
        // Poll briefly for the processes to disappear (up to ~2 s).
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            let still_alive = find_orphaned_traefik_proxy_pids(target_ports);
            if still_alive.is_empty() {
                let _ = append_desktop_log_for(
                    data_dir,
                    "hub.start",
                    "Orphaned docker-proxy processes cleared; Traefik ports are now available.",
                );
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
    }

    // Best-effort cleanup; do not block hub startup when sudo is unavailable.
    let _ = append_desktop_log_for(
        data_dir,
        "hub.start",
        &format!(
            "Could not clear orphaned docker-proxy on ports [{}] (PIDs: {}). \
             If Traefik fails to start, run `sudo systemctl restart docker` or restart Docker Desktop.",
            ports.join(", "),
            pids.join(", ")
        ),
    );
    Ok(())
}

pub(crate) fn inspect_container_state_health(container_name: &str) -> String {
    docker_command()
        .args([
            "inspect",
            "--format",
            "{{.State.Status}}:{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}",
            container_name,
        ])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

pub(crate) fn first_existing_container(names: &[&'static str]) -> Option<&'static str> {
    first_preferred_container(names, |name| inspect_container_state_health(name))
}

fn container_inspect_state(status: &str) -> Option<&str> {
    if !inspect_status_ok(status) {
        return None;
    }
    status.split(':').next().filter(|state| !state.is_empty())
}

pub(crate) fn first_preferred_container<'a>(
    names: &[&'a str],
    inspect_status: impl Fn(&str) -> String,
) -> Option<&'a str> {
    let mut fallback = None;
    for name in names {
        let status = inspect_status(name);
        let Some(state) = container_inspect_state(&status) else {
            continue;
        };
        if fallback.is_none() {
            fallback = Some(*name);
        }
        if state == "running" {
            return Some(*name);
        }
    }
    fallback
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum NamedContainerWaitDecision {
    Ready,
    KeepWaiting,
    Failed(String),
}

pub(crate) fn named_container_wait_decision(
    names: &[&str],
    statuses: &[(&str, &str)],
    display_name: &str,
) -> NamedContainerWaitDecision {
    let mut last_status = String::new();
    let mut saw_existing = false;
    let mut saw_live = false;

    for name in names {
        let Some((_, status)) = statuses.iter().find(|(candidate, _)| *candidate == *name) else {
            continue;
        };
        let Some(state) = container_inspect_state(status) else {
            continue;
        };
        saw_existing = true;
        last_status = (*status).to_string();
        if *status == "running:healthy" {
            return NamedContainerWaitDecision::Ready;
        }
        if matches!(state, "exited" | "dead") {
            continue;
        }
        saw_live = true;
    }

    if saw_existing && !saw_live {
        return NamedContainerWaitDecision::Failed(format!(
            "{} container exited during startup (status: {}).",
            display_name, last_status
        ));
    }

    NamedContainerWaitDecision::KeepWaiting
}

pub(crate) fn hub_container_name() -> &'static str {
    first_existing_container(HUB_CONTAINER_NAMES).unwrap_or(HUB_CONTAINER)
}

pub(crate) fn hub_queue_name() -> &'static str {
    first_existing_container(HUB_QUEUE_NAMES).unwrap_or(HUB_QUEUE)
}

fn inspect_status_ok(status: &str) -> bool {
    !status.is_empty() && !status.contains("No such object") && !status.contains("Error")
}

/// When Keep waiting on a startup screen moved the end of the current start's waits for the
/// database, the message queue and the Hub, the new end.
static START_WAIT_EXTENDED_UNTIL: Mutex<Option<Instant>> = Mutex::new(None);

/// Counts the stops this app runs: Stop Hub, a restart's stop and an update's stop.
static HUB_STOPS: AtomicU64 = AtomicU64::new(0);
/// [`HUB_STOPS`] when the current start began.
static HUB_STOPS_WHEN_START_BEGAN: AtomicU64 = AtomicU64::new(0);

/// What a start that a stop cut short ends with. Not a failure of the Hub, so it isn't kept as one.
pub(crate) const START_ENDED_BY_STOP: &str = "The Hub was stopped while this start waited for it.";

/// Whether a start's error says a stop ended it.
pub(crate) fn ended_by_stop(error: &str) -> bool {
    error.contains(START_ENDED_BY_STOP)
}

/// The later of a wait's own end and the end Keep waiting asked for.
pub(crate) fn later_deadline(own: Instant, extended: Option<Instant>) -> Instant {
    extended.map_or(own, |extended| extended.max(own))
}

/// Keep waiting on a startup screen: the start in progress waits for the database, the message
/// queue and the Hub until [`HUB_START_HEALTHY_TIMEOUT_SECS`] from now, unless it would have
/// waited longer anyway. Without this, only the screen's own clock moved and the start gave up
/// seconds later. Returns the new end.
pub fn keep_waiting_for_hub() -> Instant {
    let wanted = Instant::now() + Duration::from_secs(HUB_START_HEALTHY_TIMEOUT_SECS);
    let mut extended = lock_recovering(&START_WAIT_EXTENDED_UNTIL);
    let until = later_deadline(wanted, *extended);
    *extended = Some(until);
    until
}

/// A new start begins. A Keep waiting from an earlier start, or from a screen with no start
/// running, is history. So is any stop that came before it.
pub(crate) fn begin_start_waits() {
    *lock_recovering(&START_WAIT_EXTENDED_UNTIL) = None;
    HUB_STOPS_WHEN_START_BEGAN.store(HUB_STOPS.load(Ordering::SeqCst), Ordering::SeqCst);
}

/// A stop is taking the Hub's containers down. A start that is waiting for one of them gives up at
/// its next look rather than waiting out its time on containers that are gone, which would also
/// make a restart's own start a duplicate that is skipped.
pub(crate) fn note_hub_stop() {
    HUB_STOPS.fetch_add(1, Ordering::SeqCst);
}

pub(crate) fn stopped_since_start_began() -> bool {
    HUB_STOPS.load(Ordering::SeqCst) != HUB_STOPS_WHEN_START_BEGAN.load(Ordering::SeqCst)
}

/// Ends the start between its steps once a stop has begun.
pub(crate) fn end_if_stopped() -> Result<(), String> {
    if stopped_since_start_began() {
        Err(START_ENDED_BY_STOP.to_string())
    } else {
        Ok(())
    }
}

fn start_wait_extended_until() -> Option<Instant> {
    *lock_recovering(&START_WAIT_EXTENDED_UNTIL)
}

/// Waits up to `timeout` for the start in progress, if any, to end. Says whether none runs now.
pub fn wait_for_running_start_to_end(timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while START_IN_PROGRESS.load(Ordering::SeqCst) {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    true
}

/// A wait inside a start: its own end, moved by Keep waiting and cut short by a stop.
fn wait_during_start(names: &[&str], display_name: &str, timeout_secs: u64) -> Result<(), String> {
    wait_for_named_containers(
        names,
        display_name,
        Duration::from_secs(timeout_secs),
        start_wait_extended_until,
        stopped_since_start_began,
        inspect_container_state_health,
        Duration::from_secs(1),
    )
}

/// Polls `inspect` for each name until one is healthy, one has failed, `stopped` says a stop took
/// the containers down, or both the wait's own end and any end Keep waiting asked for have passed.
pub(crate) fn wait_for_named_containers(
    names: &[&str],
    display_name: &str,
    timeout: Duration,
    extended_until: impl Fn() -> Option<Instant>,
    stopped: impl Fn() -> bool,
    inspect: impl Fn(&str) -> String,
    poll_interval: Duration,
) -> Result<(), String> {
    let own_deadline = Instant::now() + timeout;
    let mut last_status = String::new();

    while Instant::now() < later_deadline(own_deadline, extended_until()) {
        if stopped() {
            return Err(START_ENDED_BY_STOP.to_string());
        }
        let inspected: Vec<(&str, String)> =
            names.iter().map(|name| (*name, inspect(name))).collect();
        let statuses: Vec<(&str, &str)> = inspected
            .iter()
            .map(|(name, status)| (*name, status.as_str()))
            .collect();
        match named_container_wait_decision(names, &statuses, display_name) {
            NamedContainerWaitDecision::Ready => return Ok(()),
            // A stop that began during this look took the container down.
            NamedContainerWaitDecision::Failed(_) if stopped() => {
                return Err(START_ENDED_BY_STOP.to_string());
            }
            NamedContainerWaitDecision::Failed(message) => return Err(message),
            NamedContainerWaitDecision::KeepWaiting => {
                if let Some((_, status)) = statuses
                    .iter()
                    .rev()
                    .find(|(_, status)| inspect_status_ok(status))
                {
                    last_status = (*status).to_string();
                }
            }
        }

        std::thread::sleep(poll_interval);
    }

    if stopped() {
        return Err(START_ENDED_BY_STOP.to_string());
    }
    Err(format!(
        "Timed out waiting for {} to become healthy (last status: {}).",
        display_name,
        if last_status.is_empty() {
            "unknown"
        } else {
            &last_status
        }
    ))
}

/// Starts the app containers Stop Hub stopped (see [`stop_managed_app_containers`]). Best effort:
/// an app that doesn't come back shows as stopped in the Hub, with a Start button.
pub(crate) fn start_apps_stopped_with_hub(data_dir: &Path) {
    let ids = take_apps_stopped_with_hub(data_dir);
    if ids.is_empty() {
        return;
    }

    let message = match docker_command().arg("start").args(&ids).output() {
        Ok(output) if output.status.success() => format!(
            "Started {} app container(s) that Stop Hub stopped.",
            ids.len()
        ),
        Ok(output) => format!(
            "Starting the {} app container(s) that Stop Hub stopped failed. {}",
            ids.len(),
            format_command_output(
                &String::from_utf8_lossy(&output.stdout),
                &String::from_utf8_lossy(&output.stderr),
            )
        ),
        Err(error) => format!("Failed to start the app containers that Stop Hub stopped: {error}"),
    };
    let _ = append_desktop_log_for(data_dir, "hub.start", &message);
}

pub(crate) fn wait_for_database_healthy() -> Result<(), String> {
    wait_during_start(&["ci-hub-db"], "Database", DB_START_HEALTHY_TIMEOUT_SECS)
}

pub(crate) fn wait_for_hub_healthy() -> Result<(), String> {
    wait_during_start(HUB_CONTAINER_NAMES, "Hub", HUB_START_HEALTHY_TIMEOUT_SECS)
}

pub(crate) fn wait_for_queue_healthy() -> Result<(), String> {
    wait_during_start(
        HUB_QUEUE_NAMES,
        "Message queue",
        DB_START_HEALTHY_TIMEOUT_SECS,
    )
}

/// How long the copy route waits for `node -p process.arch` in the Hub container. The start
/// result waits on it, though the answer only goes to the log.
const HUB_NODE_ARCH_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Log loudly when the Hub container's Node arch does not match this desktop binary.
/// An amd64 Node image on Apple Silicon runs under Rosetta and has been observed to
/// wedge the HTTP accept loop shortly after boot.
pub(crate) fn warn_if_hub_node_arch_mismatches_host(data_dir: &Path) {
    let expected = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    let hub = ContainerReader::new(
        &run_docker_cli,
        hub_container_name(),
        HUB_NODE_ARCH_PROBE_TIMEOUT,
    );
    log_hub_node_arch(&hub, expected, data_dir);
}

/// The values Node gives `process.arch`, from Node's docs. `ppc` is from older docs and `mips64el`
/// is a target in Node's configure.py.
const NODE_PROCESS_ARCHES: &[&str] = &[
    "arm", "arm64", "ia32", "loong64", "mips", "mipsel", "mips64el", "ppc", "ppc64", "riscv64",
    "s390", "s390x", "x64",
];

/// Logs the Hub's Node `process.arch` against `expected`. A plain `docker exec` that exits 0 counts
/// when it prints an arch from `NODE_PROCESS_ARCHES`, so a real mismatch costs one Node start. Any
/// other answer with status 0, such as the WSL engine's empty one, is read again through the copy
/// route. One that still can't be read is never a mismatch.
pub(crate) fn log_hub_node_arch(hub: &ContainerReader, expected: &str, data_dir: &Path) {
    // An engine that cuts the output short can't turn `arm64` into `arm`: Node prints the arch in
    // one write and the docker CLI drops an output frame that the stream ends partway through.
    let output = hub.run_accepting(&["node", "-p", "process.arch"], |output| {
        node_arch_line(output).is_some()
    });
    let actual = output.stdout.as_str();
    let message = if !output.succeeded() || actual.is_empty() {
        format!(
            "Hub Node arch not read: {}",
            hub_node_arch_unread_reason(&output)
        )
    } else if output.printed_line(expected) {
        format!("Hub Node arch ok: process.arch={expected}")
    } else {
        hub_node_arch_mismatch_message(node_arch_line(&output).unwrap_or(actual), expected)
    };
    let _ = append_desktop_log_for(data_dir, "hub.start", &message);
}

/// The first line of `output` that is a Node arch.
fn node_arch_line(output: &ContainerOutput) -> Option<&str> {
    output
        .stdout
        .lines()
        .map(str::trim)
        .find(|line| NODE_PROCESS_ARCHES.contains(line))
}

/// What Node or docker printed to stderr, or else what the exit status says.
fn hub_node_arch_unread_reason(output: &ContainerOutput) -> String {
    if !output.stderr.is_empty() {
        return output.stderr.clone();
    }
    match output.status {
        Some(0) => "node printed nothing.".to_string(),
        Some(code) => format!("node exited with status {code}."),
        None => "no exit status came back.".to_string(),
    }
}

/// The Rosetta advice fits only an arm64 Mac running x64 Node, so every other mismatch gets the
/// plain message.
fn hub_node_arch_mismatch_message(actual: &str, expected: &str) -> String {
    let mut message = format!(
        "WARNING: Hub Node arch mismatch: container process.arch={actual}, desktop expects {expected}."
    );
    if cfg!(target_os = "macos") && expected == "arm64" && actual == "x64" {
        message.push_str(
            " On Apple Silicon this usually means the arm64 image slot contains amd64 content (Rosetta). \
             Pull/rebuild a native arm64 Hub image before relying on this stack.",
        );
    }
    message
}
