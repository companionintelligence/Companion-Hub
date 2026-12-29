//! Hub start/stop lifecycle: image pulls, staged startup and shutdown.

use super::quiet_watch::{run_until_quiet, WatchedRun};
use super::*;

/// How long `docker compose pull` may print nothing before it counts as hung. It prints every layer's
/// progress, so a slow connection keeps it talking and only a download that has stopped goes quiet:
/// a 1 GB image over a 2 MB/s link printed 3,464 lines and was never silent for more than 4 seconds.
const PULL_QUIET_LIMIT: Duration = Duration::from_secs(3 * 60);
/// A new pull opens new connections, which gets past a stalled one, so it gets a second try before
/// the start gives up. It doesn't help when Docker itself is stuck: that takes a Docker restart.
const PULL_ATTEMPTS: u32 = 2;

fn start_database_first(
    compose_path: &Path,
    env_path: &Path,
    data_dir: &Path,
) -> Result<(), String> {
    let _ = append_desktop_log_for(
        data_dir,
        "hub.start",
        "Starting database service first to ensure initialization before full stack startup.",
    );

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
            "up",
            "-d",
            "ci-hub-db",
        ])
        .output()
        .map_err(|error| {
            let message = format!("Failed to start database service: {}", error);
            let _ = append_desktop_log_for(data_dir, "hub.start", &message);
            with_view_logs_hint(message)
        })?;

    let combined_output = format_command_output(
        &String::from_utf8_lossy(&output.stdout),
        &String::from_utf8_lossy(&output.stderr),
    );

    if !output.status.success() {
        let failure = if combined_output.is_empty() {
            format!(
                "Database bootstrap failed with exit code {:?}.",
                output.status.code()
            )
        } else {
            format!("Database bootstrap failed. {}", combined_output)
        };
        let _ = append_desktop_log_for(data_dir, "hub.start", &failure);
        return Err(with_view_logs_hint(failure));
    }

    let _ = append_desktop_log_for(
        data_dir,
        "hub.start",
        "Database bootstrap command succeeded. Waiting for ci-hub-db health.",
    );

    wait_for_database_healthy().map_err(|error| {
        if ended_by_stop(&error) {
            return error;
        }
        let message = format!("Database did not become healthy after bootstrap: {}", error);
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        with_view_logs_hint(message)
    })
}

/// Refresh host RAM/disk probe files under the data dir so the Hub backend reports
/// physical host resources instead of the Docker Desktop VM when running in containers.
pub fn refresh_host_metrics_probe_cache(data_dir: &Path) {
    refresh_macos_host_probe_cache(data_dir);
    refresh_windows_host_metrics_probe_cache(data_dir);
    refresh_linux_host_metrics_probe_cache(data_dir);
}

pub fn refresh_host_hardware_probe_cache(data_dir: &Path) {
    refresh_nvidia_host_probe_cache(data_dir);
    #[cfg(target_os = "linux")]
    refresh_rocm_host_probe_cache(data_dir);
    #[cfg(target_os = "windows")]
    refresh_amd_host_probe_cache(data_dir);
    refresh_host_metrics_probe_cache(data_dir);
}

/// True while a `start_hub` call runs or the app is taking the stack down (Stop Hub, a restart, an
/// update). Either way the app owns the containers, so the watchdog must not restart one. A restart
/// ends the start it replaces before its own start begins, and its stop is still running then.
pub fn hub_stack_busy() -> bool {
    let state = stack_change_state();
    state.start_in_progress || state.stack_change_pending
}

/// Start Hub using docker compose up (with port conflict resolution).
///
/// Uses a global `AtomicBool` guard to prevent concurrent invocations.
/// A `Drop` guard ensures the flag is cleared even if the inner logic panics.
pub fn start_hub(compose_path: &Path, env_path: &Path, data_dir: &Path) -> Result<String, String> {
    start_hub_with_origin(compose_path, env_path, data_dir, StartOrigin::Explicit)
}

/// A start the desktop begins on its own: launch auto-start and the watchdog. Unlike
/// [`start_hub`], it leaves the automatic-retry budget alone, so a failure counts against it.
pub(crate) fn start_hub_automatic(
    compose_path: &Path,
    env_path: &Path,
    data_dir: &Path,
) -> Result<String, String> {
    start_hub_with_origin(compose_path, env_path, data_dir, StartOrigin::Automatic)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StartOrigin {
    /// The user, the tray, a restart, or the updater asked for this start.
    Explicit,
    /// The desktop started the Hub on its own.
    Automatic,
}

fn start_hub_with_origin(
    compose_path: &Path,
    env_path: &Path,
    data_dir: &Path,
    origin: StartOrigin,
) -> Result<String, String> {
    // Clear the user-stopped marker: the user has explicitly requested a start.
    if !stack_dev_mode_enabled() {
        clear_user_stopped(data_dir);
    }
    if origin == StartOrigin::Explicit {
        // An explicit start gets a fresh automatic-retry budget.
        reset_start_retry_budget(data_dir);
    }

    // Prevent concurrent start attempts.
    if START_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        let message = "A Hub start operation is already in progress — skipping duplicate request.";
        let _ = append_desktop_log_for(data_dir, "hub.start", message);
        return Ok(message.to_string());
    }

    // RAII guard: always clear the flag when the function exits, including panics.
    struct StartGuard;
    impl Drop for StartGuard {
        fn drop(&mut self) {
            START_RECREATE_PENDING.store(false, Ordering::SeqCst);
            START_IN_PROGRESS.store(false, Ordering::SeqCst);
        }
    }
    let _guard = StartGuard;
    begin_start_waits();

    // Startup progress compares container exit times against this, and re-decides whether
    // image downloads count toward the percentage.
    START_BEGAN_AT_MS.store(
        u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0),
        Ordering::SeqCst,
    );
    START_IMAGE_DOWNLOADS_SEEN.store(false, Ordering::SeqCst);

    // Clear sticky failure only once this call owns the start lock — UI can show Starting.
    clear_start_failed(data_dir);

    match start_hub_inner(compose_path, env_path, data_dir) {
        Ok(summary) => Ok(summary),
        // Stop Hub or a restart ended this start on purpose: nothing to show as a failure or retry.
        Err(error) if ended_by_stop(&error) => {
            let _ = append_desktop_log_for(data_dir, "hub.start", &error);
            Ok(START_ENDED_BY_STOP.to_string())
        }
        Err(error) => {
            let formatted = format_start_failure_message(&error);
            if should_persist_start_failure(&error) {
                let _ = mark_start_failed(data_dir, &error);
                let outcome = record_start_failure(data_dir, now_ms());
                let _ =
                    append_desktop_log_for(data_dir, "hub.start", &outcome.log_message(&formatted));
            } else {
                let _ = append_desktop_log_for(
                    data_dir,
                    "hub.start",
                    &format!("Start failed (transient, not sticky): {}", formatted),
                );
            }
            Err(formatted)
        }
    }
}

/// Inner start logic, called under the `START_IN_PROGRESS` guard.
fn start_hub_inner(
    compose_path: &Path,
    env_path: &Path,
    data_dir: &Path,
) -> Result<String, String> {
    let _ = append_desktop_log_for(
        data_dir,
        "hub.start",
        &format!(
            "Requested start via docker compose up -d\ncompose={}\nenv={}",
            compose_path.display(),
            env_path.display()
        ),
    );

    // The WSL engine answers only TLS clients with this user's certificate; one still on plain TCP is
    // moved over first, so that waking it below already asks the listener it now has.
    #[cfg(target_os = "windows")]
    ensure_wsl_engine_tls(data_dir).map_err(|error| {
        let message = format!("Couldn't secure the Docker engine in WSL: {error}");
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        with_view_logs_hint(message)
    })?;

    // The WSL engine stops whenever WSL does. Start it before choosing an engine: with no engine
    // answering, the start would fail with Docker Desktop advice that doesn't apply.
    #[cfg(target_os = "windows")]
    wake_wsl_engine_for_start(data_dir).map_err(|error| {
        let message =
            format!("Docker is not running: the Docker engine in WSL didn't start. {error}");
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        with_view_logs_hint(message)
    })?;

    // Re-resolve on every start/retry so affinity tracks the live Hub stack.
    crate::docker_engine::clear_process_pin();
    let engine =
        crate::docker_engine::resolve_and_pin_hub_docker_engine(data_dir).map_err(|error| {
            let message = format!("Docker engine selection failed: {error}");
            let _ = append_desktop_log_for(data_dir, "hub.start", &message);
            with_view_logs_hint(message)
        })?;
    let _ = append_desktop_log_for(
        data_dir,
        "hub.start",
        &format!(
            "using {} at {} because {}",
            engine.kind.as_str(),
            engine.docker_host,
            engine.reason
        ),
    );

    let candidates = crate::docker_engine::enumerate_docker_engine_candidates(None);
    let reachable = crate::docker_engine::probe_reachable_engines(&candidates);
    if let Some(conflict) = crate::docker_engine::split_brain_conflict(&engine, &reachable) {
        let _ = append_desktop_log_for(data_dir, "hub.start", &conflict);
        return Err(with_view_logs_hint(conflict));
    }

    if !is_docker_available() {
        let message = "Docker is not running — please start Docker Desktop and try again.";
        let _ = append_desktop_log_for(data_dir, "hub.start", message);
        return Err(message.to_string());
    }

    // Before anything is pulled or created: an older Compose rejects the stack file outright, and
    // its error does not say that Docker is the problem. An older Engine only gets a warning.
    ensure_docker_supports_hub_stack(data_dir)?;

    let traefik_preflight = prepare_traefik_runtime_state(data_dir).map_err(|error| {
        let message = format!("Traefik runtime preflight failed before startup: {}", error);
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        with_view_logs_hint(message)
    })?;

    if traefik_preflight.changed {
        mark_traefik_recreate_required(data_dir).map_err(|error| {
            let message = format!(
                "Traefik runtime preflight changed mounted state, but the recreate marker could not be written: {}",
                error
            );
            let _ = append_desktop_log_for(data_dir, "hub.start", &message);
            with_view_logs_hint(message)
        })?;
    }

    let recreate_traefik = is_traefik_recreate_required(data_dir);
    let _ = append_desktop_log_for(
        data_dir,
        "hub.start",
        &format!(
            "Traefik runtime preflight: changed={} repaired_conflicting_paths={} recreate_pending={}",
            traefik_preflight.changed,
            traefik_preflight.repaired_conflicting_paths,
            recreate_traefik
        ),
    );

    if recreate_traefik {
        remove_existing_traefik_container(data_dir).map_err(|error| {
            let message = format!("Traefik recreate preparation failed: {}", error);
            let _ = append_desktop_log_for(data_dir, "hub.start", &message);
            with_view_logs_hint(message)
        })?;
        // Traefik container has been removed — clear the marker now regardless of
        // whether compose-up succeeds.  The marker's purpose ("Traefik must be
        // recreated") is satisfied once the old container is gone.
        if let Err(error) = clear_traefik_recreate_required(data_dir) {
            let _ = append_desktop_log_for(
                data_dir,
                "hub.start",
                &format!(
                    "Traefik container removed but the recreate marker could not be cleared: {}",
                    error
                ),
            );
        }
    }

    ensure_hub_compose_file(compose_path, data_dir).map_err(|message| {
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        with_view_logs_hint(message)
    })?;

    // Ensure the file-mounted Docker config path is a file, not a directory.
    // If Docker ever created this path with the wrong type, compose startup fails
    // with an OCI runtime mount error.
    ensure_hub_docker_config_state(data_dir).map_err(|error| {
        let message = format!(
            "Failed to prepare internal docker-config file before startup: {}",
            error
        );
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        with_view_logs_hint(message)
    })?;

    // The env file names the PostgreSQL that compose starts, so what is in the database's volume is
    // looked at first, on every start.
    let database = read_database_files(&run_docker_cli_until_quiet);
    let env_changed = ensure_runtime_env_state(data_dir, env_path, database).map_err(|error| {
        let message = format!(
            "Failed to prepare runtime env state before startup: {}",
            error
        );
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        with_view_logs_hint(message)
    })?;
    if env_changed {
        let _ = append_desktop_log_for(
            data_dir,
            "hub.start",
            &format!(
                "Runtime env file was repaired before startup: {}",
                env_path.display()
            ),
        );
    }

    let config_hash = compute_config_hash(compose_path, env_path);
    let hash_path = data_dir.join(".config-hash");
    let saved_hash = std::fs::read_to_string(&hash_path).ok();
    let should_refresh_stack = env_changed || saved_hash.as_deref() != Some(config_hash.as_str());
    START_RECREATE_PENDING.store(should_refresh_stack, Ordering::SeqCst);
    // Also when nothing changed: an image that was cleaned up since would be fetched by its tag below.
    ensure_hub_release_image(compose_path, env_path, data_dir, should_refresh_stack)?;
    if should_refresh_stack {
        let _ = append_desktop_log_for(
            data_dir,
            "hub.start",
            "Stack configuration changed — pulling images and recreating containers.",
        );
        match pull_stack_images(compose_path, env_path, data_dir) {
            Ok(()) => {}
            Err(StackPullError::Failed(error)) => {
                let _ = append_desktop_log_for(
                    data_dir,
                    "hub.start",
                    &format!("Stack image pull failed (non-fatal, continuing): {}", error),
                );
            }
            // Compose would only pull what is missing again, and hang on it the same way.
            Err(StackPullError::Hung) => {
                let missing = missing_startup_images();
                if !missing.is_empty() {
                    let message = hung_pull_message(&missing);
                    let _ = append_desktop_log_for(data_dir, "hub.start", &message);
                    return Err(with_view_logs_hint(message));
                }
                let _ = append_desktop_log_for(
                    data_dir,
                    "hub.start",
                    "Stack image pull hung, but every image is here: continuing with them.",
                );
            }
        }
    }

    // Surface host NVIDIA hardware to the backend even when the container lacks
    // direct GPU devices; this enables runtime-missing warnings instead of
    // misclassifying NVIDIA hosts as "no GPU detected".
    refresh_nvidia_host_probe_cache(data_dir);
    // On a native WSL2 Docker engine, configure the in-distro NVIDIA container
    // runtime (Docker Desktop does this automatically; a native engine does not).
    // Runs before compose up so the backend container comes up GPU-capable.
    #[cfg(target_os = "windows")]
    ensure_wsl_engine_gpu_runtime(data_dir);
    // Likewise, make an already-installed in-distro Ollama reachable from the Hub
    // container by binding it to 0.0.0.0 (a native WSL2 engine has no
    // host.docker.internal bridge). No-op once configured or if Ollama isn't present.
    #[cfg(target_os = "windows")]
    ensure_wsl_engine_ollama_reachable(data_dir);
    // And let full-size Tailscale packets out of the distro, which an MTU WSL can set stops.
    #[cfg(target_os = "windows")]
    ensure_wsl_engine_mtu(data_dir);
    // And tell the Hub where the update listener answers: there, host.docker.internal is the WSL VM.
    record_update_listener_host(data_dir);
    #[cfg(target_os = "linux")]
    refresh_rocm_host_probe_cache(data_dir);

    // Likewise surface host AMD/Radeon hardware on Windows. WMI's 32-bit
    // AdapterRAM field saturates at 4 GiB, so this probe reads the 64-bit
    // qwMemorySize registry value to report true VRAM (e.g. 24 GB).
    #[cfg(target_os = "windows")]
    refresh_amd_host_probe_cache(data_dir);

    // Surface host macOS hardware (RAM, CPU, Apple Silicon) to the backend so it
    // can report correct values instead of the Docker VM's constrained resources.
    refresh_macos_host_probe_cache(data_dir);
    refresh_windows_host_metrics_probe_cache(data_dir);
    // Surface Linux host hardware so the backend reports true RAM/CPU instead of
    // the Docker Desktop VM's capped resources (e.g. 8 GB instead of 128 GB).
    refresh_linux_host_metrics_probe_cache(data_dir);

    // With Docker Desktop, best-effort raise VM memory/CPUs/disk toward host capacity before compose up.
    ensure_docker_vm_resources(data_dir);

    // Release stale Docker publish mappings before resolving host ports.
    for port in [80u16, 443] {
        let _ = release_stale_port_publishers(port, data_dir, false);
    }
    let _ = release_orphaned_traefik_port_proxies(data_dir);

    // Resolve port conflicts and write to the runtime env file before starting.
    let resolution = crate::port_manager::refresh_ports_if_needed(env_path).map_err(|error| {
        let message = format!("Port resolution failed before startup: {}", error);
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        with_view_logs_hint(message)
    })?;

    // Log port resolution results (centralised into desktop.log)
    let mut log_lines = vec!["Port resolution:".to_string()];
    for w in &resolution.warnings {
        log_lines.push(format!("  WARN: {}", w));
    }
    for i in &resolution.info {
        log_lines.push(format!("  INFO: {}", i));
    }
    for (var, port) in &resolution.env_vars {
        log_lines.push(format!("  {}={}", var, port));
    }
    let _ = append_desktop_log_for(data_dir, "hub.start", &log_lines.join("\n"));

    // Bring up PostgreSQL first and wait for health so role/database initialization
    // completes before the rest of the stack starts.
    start_database_first(compose_path, env_path, data_dir)?;
    ensure_postgres_password_matches_env(env_path, data_dir)?;
    // Queue may already be running from a prior start; sync password before Hub comes up.
    let _ = docker_command()
        .envs(compose_env_file_vars(env_path))
        .args([
            "compose",
            "--env-file",
            &env_path.to_string_lossy(),
            "--project-name",
            "ci-hub",
            "-f",
            &compose_path.to_string_lossy(),
            "up",
            "-d",
            "--remove-orphans",
            HUB_QUEUE,
        ])
        .output();
    // Its timeout doesn't fail the start: compose up waits for a healthy queue itself. A stop does.
    let _ = wait_for_queue_healthy();
    end_if_stopped()?;
    ensure_rabbitmq_password_matches_env(compose_path, env_path, data_dir)?;

    ensure_traefik_container_released(data_dir).map_err(|error| {
        let message = format!("Traefik port cleanup failed before startup: {}", error);
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        with_view_logs_hint(message)
    })?;

    // Best-effort: release orphaned docker-proxy processes that may hold Traefik ports.
    let _ = release_orphaned_traefik_port_proxies(data_dir);

    // Here rather than at every launch and only with the Hub down: a running Hub has its logs open.
    // A refresh counts as down. Compose replaces the container below, so the old Hub's open logs go
    // with it. Left in place, the root-owned files would lock out the new Hub that runs as this user.
    remove_stale_root_owned_files(data_dir, || !should_refresh_stack && hub_may_still_be_up());
    ensure_host_state_tree_writable(data_dir).map_err(|error| {
        let message = format!(
            "Failed to prepare writable state directory before startup: {}",
            error
        );
        let _ = append_desktop_log_for(data_dir, "hub.start", &message);
        with_view_logs_hint(message)
    })?;

    // Attempt compose up with automatic retry on transient container conflicts.
    let mut last_error = String::new();
    for attempt in 1..=MAX_START_RETRIES {
        // After a stop, bringing the stack up (or retrying) would undo it.
        end_if_stopped()?;
        if attempt > 1 {
            let _ = append_desktop_log_for(
                data_dir,
                "hub.start",
                &format!(
                    "Retry attempt {}/{} after transient failure.",
                    attempt, MAX_START_RETRIES
                ),
            );
        }

        let mut compose_up_args = vec![
            "compose".to_string(),
            "--env-file".to_string(),
            env_path.to_string_lossy().into_owned(),
            "--project-name".to_string(),
            "ci-hub".to_string(),
            "-f".to_string(),
            compose_path.to_string_lossy().into_owned(),
            "up".to_string(),
            "-d".to_string(),
            "--remove-orphans".to_string(),
        ];
        if should_refresh_stack {
            // A release is here by now, checked, and always pulling would fetch its tag again.
            let pull = if hub_release_of(&hub_image_in(env_path)).is_some() {
                "missing"
            } else {
                "always"
            };
            compose_up_args.extend([
                "--pull".to_string(),
                pull.to_string(),
                "--force-recreate".to_string(),
            ]);
        }
        let output = match docker_command()
            .envs(compose_env_file_vars(env_path))
            .args(&compose_up_args)
            .output()
        {
            Ok(output) => output,
            Err(e) => {
                let message = format!("Failed to run docker compose up -d: {}", e);
                let _ = append_desktop_log_for(data_dir, "hub.start", &message);
                return Err(with_view_logs_hint(message));
            }
        };

        let combined_output = format_command_output(
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        );

        if output.status.success() {
            let compose_message = if combined_output.is_empty() {
                "docker compose up -d succeeded.".to_string()
            } else {
                format!("docker compose up -d succeeded. {}", combined_output)
            };
            let _ = append_desktop_log_for(data_dir, "hub.start", &compose_message);
            START_RECREATE_PENDING.store(false, Ordering::SeqCst);
            // Persist after compose up (even if health check fails later) so retries
            // and subsequent launches do not repeatedly pull/recreate unchanged stacks.
            persist_config_hash(data_dir, compose_path, env_path);
            // Before the Hub is up, so its first status sync finds them running.
            start_apps_stopped_with_hub(data_dir);
            let _ = append_desktop_log_for(
                data_dir,
                "hub.start",
                &format!("Waiting for {HUB_CONTAINER} to report running:healthy."),
            );

            match wait_for_hub_healthy() {
                Ok(()) => {
                    let _ = append_desktop_log_for(
                        data_dir,
                        "hub.start",
                        "Hub reached running:healthy state.",
                    );
                    warn_if_hub_node_arch_mismatches_host(data_dir);
                    return Ok("Hub started successfully".to_string());
                }
                Err(error) if ended_by_stop(&error) => return Err(error),
                Err(error) => {
                    let message = format!(
                        "docker compose up -d succeeded but Hub did not become ready: {}",
                        error
                    );
                    let _ = append_desktop_log_for(data_dir, "hub.start", &message);
                    return Err(with_view_logs_hint(message));
                }
            }
        }

        last_error = combined_output.clone();
        let _ = append_desktop_log_for(
            data_dir,
            "hub.start",
            &format!(
                "docker compose up -d failed (attempt {}). {}",
                attempt, combined_output
            ),
        );

        // Container name conflicts are self-healable: run compose down to clear them,
        // then retry.
        if is_container_name_conflict(&combined_output) && attempt < MAX_START_RETRIES {
            let _ = append_desktop_log_for(
                data_dir,
                "hub.start",
                "Detected stale container name conflict — running compose down to self-heal.",
            );
            let _ = cleanup_stale_project_containers(compose_path, env_path, data_dir);
            // Brief pause to let Docker release resources.
            std::thread::sleep(std::time::Duration::from_secs(2));
            continue;
        }

        if is_host_port_bind_conflict(&combined_output) && attempt < MAX_START_RETRIES {
            let _ = append_desktop_log_for(
                data_dir,
                "hub.start",
                "Detected host port bind conflict — releasing stale publishers, re-resolving ports, and retrying.",
            );
            heal_host_port_bind_conflict(compose_path, env_path, data_dir, &combined_output);
            std::thread::sleep(std::time::Duration::from_secs(2));
            continue;
        }

        // The host path bind-mounted to /data/.docker/config.json can be poisoned as a directory.
        // Self-heal it and retry automatically.
        if is_docker_config_mount_path_error(&combined_output) && attempt < MAX_START_RETRIES {
            let _ = append_desktop_log_for(
                data_dir,
                "hub.start",
                "Detected docker-config mount path type mismatch — attempting self-heal and retry.",
            );
            if let Err(error) = ensure_hub_docker_config_state(data_dir) {
                let _ = append_desktop_log_for(
                    data_dir,
                    "hub.start",
                    &format!(
                        "Self-heal of hub docker-config path failed before retry: {}",
                        error
                    ),
                );
            }
            std::thread::sleep(Duration::from_secs(1));
            continue;
        }

        // Other OCI runtime errors indicate Docker Desktop / WSL2 issues — retrying without
        // user intervention is unlikely to help.
        if is_oci_runtime_error(&combined_output) {
            let _ = append_desktop_log_for(
                data_dir,
                "hub.start",
                "OCI runtime error detected — Docker Desktop may need to be restarted. Stopping retries.",
            );
            break;
        }

        // Any other transient failure — wait a moment and retry.
        if attempt < MAX_START_RETRIES {
            std::thread::sleep(std::time::Duration::from_secs(2u64.pow(attempt)));
        }
    }

    let failure = if last_error.is_empty() {
        "docker compose up -d failed after all retry attempts.".to_string()
    } else {
        format!("docker compose up -d failed. {}", last_error)
    };
    let _ = append_desktop_log_for(data_dir, "hub.start", &failure);
    Err(with_view_logs_hint(failure))
}

/// Best-effort write of the current compose/env fingerprint after startup.
///
/// Called from `start_hub_inner` so manual/tray starts persist the hash that
/// `should_refresh_stack` compares on the next launch.
pub(crate) fn persist_config_hash(data_dir: &Path, compose_path: &Path, env_path: &Path) {
    let hash_path = data_dir.join(".config-hash");
    let hash = compute_config_hash(compose_path, env_path);
    if let Err(error) = std::fs::write(&hash_path, &hash) {
        let _ = append_desktop_log_for(
            data_dir,
            "hub.start",
            &format!(
                "Failed to persist configuration hash at {}: {}",
                hash_path.display(),
                error
            ),
        );
    }
}

/// Drop the saved configuration hash so the next startup treats the stack as stale.
///
/// Used before host updates so post-install startup always pulls fresh images and
/// recreates containers instead of reusing ones from the previous binary version.
pub fn invalidate_config_hash(data_dir: &Path) {
    let hash_path = data_dir.join(".config-hash");
    let _ = std::fs::remove_file(&hash_path);
}

/// Compute a SHA256 hash of the compose and env file contents, leaving out the env file's `DOMAIN`.
///
/// `DOMAIN` is the zone the Hub learns from its Portal at pairing. The Hub writes it into this env
/// file itself (`ConfigurationService.setDomain`) and applies it without a restart. Its boot reads
/// the zone from its own settings, so the pre-pairing `DOMAIN` that the Hub container keeps in its
/// environment (it gets the file through `env_file`) never wins (CI-Hub#1894). Hashing it made the
/// first window open after pairing recreate the whole running Hub, tunnel included (#2314).
pub fn compute_config_hash(compose_path: &Path, env_path: &Path) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    if let Ok(content) = std::fs::read(compose_path) {
        hasher.update(&content);
    }
    if let Ok(content) = std::fs::read(env_path) {
        for line in env_lines_without_zone(&content) {
            hasher.update(line);
        }
    }
    crate::digest_hex::lower_hex(&hasher.finalize())
}

/// The env file's lines, each with its line break, except its `DOMAIN=` lines. Every other line,
/// `PUBLIC_DOMAIN=` and the like included, is kept byte for byte.
fn env_lines_without_zone(content: &[u8]) -> impl Iterator<Item = &[u8]> {
    content
        .split_inclusive(|byte| *byte == b'\n')
        .filter(|line| !line.trim_ascii_start().starts_with(b"DOMAIN="))
}

/// Why a pull didn't finish.
#[derive(Debug, PartialEq, Eq)]
pub enum StackPullError {
    /// Docker answered with an error. Startup carries on: the images may already be here.
    Failed(String),
    /// Docker stopped making progress on every attempt, and nothing would have ended the wait.
    Hung,
}

/// What the start screen says when a pull hangs and an image the Hub needs is missing.
pub(crate) fn hung_pull_message(missing: &[String]) -> String {
    format!(
        "Companion Hub's download has stopped. Docker made no progress for {} minutes and {} still missing: {}. Check your internet connection, restart Docker and try again.",
        PULL_QUIET_LIMIT.as_secs() / 60,
        if missing.len() == 1 { "this image is" } else { "these images are" },
        missing.join(", "),
    )
}

/// Pull the stack's images before compose up when configuration changed. The Hub's own is left out
/// when it is a release: see [`ensure_hub_release_image`].
pub fn pull_stack_images(
    compose_path: &Path,
    env_path: &Path,
    data_dir: &Path,
) -> Result<(), StackPullError> {
    if hub_release_of(&hub_image_in(env_path)).is_none() {
        return run_compose_pull(compose_path, env_path, data_dir, &[], None);
    }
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
            "config",
            "--services",
        ])
        .output()
        .map_err(|e| StackPullError::Failed(format!("Failed to run docker compose config: {e}")))?;
    let listed = String::from_utf8_lossy(&output.stdout);
    let services = services_besides_hub(&listed);
    // No service would mean every service to compose, the Hub's tag included.
    if !output.status.success() || services.is_empty() {
        return Err(StackPullError::Failed(format!(
            "docker compose config listed no services. {}",
            String::from_utf8_lossy(&output.stderr)
        )));
    }
    run_compose_pull(compose_path, env_path, data_dir, &services, None)
}

pub(crate) fn services_besides_hub(listed: &str) -> Vec<&str> {
    listed
        .split_whitespace()
        .filter(|service| *service != HUB_CONTAINER)
        .collect()
}

/// `docker compose pull` of `services`, or of all of them when none is named. `hub_image` stands in
/// for the env file's `CI_HUB_IMAGE`.
pub(crate) fn run_compose_pull(
    compose_path: &Path,
    env_path: &Path,
    data_dir: &Path,
    services: &[&str],
    hub_image: Option<&str>,
) -> Result<(), StackPullError> {
    let _ = append_desktop_log_for(
        data_dir,
        "hub.start",
        "Pulling stack images before startup…",
    );
    for attempt in 1..=PULL_ATTEMPTS {
        let mut command = docker_command();
        command.envs(compose_env_file_vars(env_path)).args([
            "compose",
            "--env-file",
            &env_path.to_string_lossy(),
            "--project-name",
            "ci-hub",
            "-f",
            &compose_path.to_string_lossy(),
            "pull",
        ]);
        command.args(services);
        if let Some(image) = hub_image {
            command.env("CI_HUB_IMAGE", image);
        }
        let run = run_until_quiet(command, PULL_QUIET_LIMIT).map_err(|e| {
            StackPullError::Failed(format!("Failed to run docker compose pull: {}", e))
        })?;

        match run {
            WatchedRun::Finished {
                status,
                stdout,
                stderr,
            } => {
                let combined = format_command_output(&stdout, &stderr);
                if status.success() {
                    let message = if combined.is_empty() {
                        "docker compose pull succeeded.".to_string()
                    } else {
                        format!("docker compose pull succeeded. {}", combined)
                    };
                    let _ = append_desktop_log_for(data_dir, "hub.start", &message);
                    return Ok(());
                }
                return Err(StackPullError::Failed(if combined.is_empty() {
                    format!(
                        "docker compose pull failed with exit code {:?}",
                        status.code()
                    )
                } else {
                    format!("docker compose pull failed. {}", combined)
                }));
            }
            WatchedRun::WentQuiet { stdout, stderr } => {
                let _ = append_desktop_log_for(
                    data_dir,
                    "hub.start",
                    &format!(
                        "docker compose pull made no progress for {} seconds, so it was stopped (attempt {} of {}). {}",
                        PULL_QUIET_LIMIT.as_secs(),
                        attempt,
                        PULL_ATTEMPTS,
                        format_command_output(&stdout, &stderr),
                    ),
                );
            }
        }
    }
    Err(StackPullError::Hung)
}

/// Stop Hub containers without marking user-stopped (for updates).
pub fn stop_hub_for_update(compose_path: &Path, env_path: &Path) -> Result<String, String> {
    let _stack_change = StackChange::begin();
    let data_dir = get_hub_data_dir();

    // If Docker is not available there are no containers to tear down.
    let docker_check = check_docker_access();
    if !matches!(docker_check.state, DockerAccessState::Available) {
        let reason = docker_check
            .detail
            .unwrap_or_else(|| "Docker daemon is not running.".to_string());
        let message = format!(
            "Docker is not available ({}); Hub is effectively stopped for update.",
            reason
        );
        let _ = append_desktop_log_for(&data_dir, "hub.update", &message);
        return Ok(message);
    }

    let _ = append_desktop_log_for(
        &data_dir,
        "hub.update",
        &format!(
            "Stopping stack for update\ncompose={}\nenv={}",
            compose_path.display(),
            env_path.display()
        ),
    );

    note_hub_stop();
    let output = compose_down_hub_stack(compose_path, env_path, &data_dir)
        .map_err(|e| format!("Failed to run docker compose down: {}", e))?;

    if output.status.success() {
        Ok("Hub stack stopped for update".to_string())
    } else {
        let combined = format_command_output(
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        );
        Err(format!("docker compose down failed. {}", combined))
    }
}

/// Stop Hub containers
pub fn stop_hub(compose_path: &Path, env_path: &Path) -> Result<String, String> {
    let _stack_change = StackChange::begin();
    let data_dir = get_hub_data_dir();
    marking_user_stopped(
        &data_dir,
        stack_dev_mode_enabled(),
        || stop_hub_stack(compose_path, env_path, &data_dir),
        hub_may_still_be_up,
    )
}

/// Runs `stop` with the Hub marked as stopped by the user, so neither the watchdog nor the next
/// launch starts it again while it goes down. A stop that fails with the Hub still up drops the
/// mark again: kept, it would leave that Hub down for good if it later fell over. A failed
/// `down` can still have taken the Hub down. Then the mark stays so the watchdog doesn't start
/// it again. A mark from an earlier Stop Hub is never dropped here. Stack-dev mode never marks.
pub(crate) fn marking_user_stopped(
    data_dir: &Path,
    stack_dev: bool,
    stop: impl FnOnce() -> Result<String, String>,
    hub_still_up: impl FnOnce() -> bool,
) -> Result<String, String> {
    let marks = !stack_dev && !is_user_stopped(data_dir);
    if marks {
        mark_user_stopped(data_dir);
    }
    START_IMAGE_DOWNLOADS_SEEN.store(false, Ordering::SeqCst);

    let result = stop();
    if marks && result.is_err() && hub_still_up() {
        clear_user_stopped(data_dir);
        let _ = append_desktop_log_for(
            data_dir,
            "hub.stop",
            "The Hub may still be running after the failed stop, so it is no longer marked as stopped by the user.",
        );
    }
    result
}

/// Whether the Hub may still be running after a stop that failed: its container is running or
/// restarting, or Docker couldn't say. A stop that Docker didn't answer left the Hub as it was.
pub(crate) fn hub_may_still_be_up() -> bool {
    match docker_command()
        .args([
            "inspect",
            "--format",
            "{{.State.Status}}",
            hub_container_name(),
        ])
        .output()
    {
        Ok(output) => hub_state_may_be_up(
            output.status.success(),
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        ),
        Err(_) => true,
    }
}

/// [`hub_may_still_be_up`] on what `docker inspect` printed. Only Docker saying the container is
/// gone or not running counts as down.
pub(crate) fn hub_state_may_be_up(inspected: bool, stdout: &str, stderr: &str) -> bool {
    if inspected {
        return matches!(stdout.trim(), "running" | "restarting");
    }
    let stderr = stderr.to_lowercase();
    !(stderr.contains("no such object") || stderr.contains("no such container"))
}

fn stop_hub_stack(compose_path: &Path, env_path: &Path, data_dir: &Path) -> Result<String, String> {
    // Without Docker there are no containers to tear down. Return success at once rather than
    // letting `docker compose down` fail with a confusing plugin-flag error (e.g. "unknown flag:
    // --env-file"). Only when Docker is missing or not running, though: see
    // `stop_without_docker`.
    let mut docker_check = check_docker_access();
    if !matches!(docker_check.state, DockerAccessState::Available) {
        // The answer may be a status poll's from a few seconds ago. Ask once more before
        // counting the Hub stopped or telling the user it could not be stopped.
        forget_docker_access_check();
        docker_check = check_docker_access();
    }
    if !matches!(docker_check.state, DockerAccessState::Available) {
        let outcome = stop_without_docker(&docker_check);
        let (Ok(message) | Err(message)) = &outcome;
        let _ = append_desktop_log_for(data_dir, "hub.stop", message);
        return outcome.map_err(with_view_logs_hint);
    }

    ensure_docker_compose_can_stop_hub_stack(data_dir)?;

    let _ = append_desktop_log_for(
        data_dir,
        "hub.stop",
        &format!(
            "Requested stop via docker compose down{}\ncompose={}\nenv={}",
            if stack_dev_mode_enabled() {
                " (stack-dev mode: user-stopped marker unchanged)"
            } else {
                " (user-stopped marker set)"
            },
            compose_path.display(),
            env_path.display()
        ),
    );

    note_hub_stop();
    let output = compose_down_hub_stack(compose_path, env_path, data_dir).map_err(|e| {
        let message = format!("Failed to run docker compose down: {}", e);
        let _ = append_desktop_log_for(data_dir, "hub.stop", &message);
        with_view_logs_hint(message)
    })?;

    let combined_output = format_command_output(
        &String::from_utf8_lossy(&output.stdout),
        &String::from_utf8_lossy(&output.stderr),
    );

    if output.status.success() {
        let message = if combined_output.is_empty() {
            "docker compose down succeeded.".to_string()
        } else {
            format!("docker compose down succeeded. {}", combined_output)
        };
        let _ = append_desktop_log_for(data_dir, "hub.stop", &message);
        Ok("Hub stopped".to_string())
    } else {
        let failure = if combined_output.is_empty() {
            format!(
                "docker compose down failed with exit code {:?}.",
                output.status.code()
            )
        } else {
            format!("docker compose down failed. {}", combined_output)
        };
        let _ = append_desktop_log_for(data_dir, "hub.stop", &failure);
        Err(with_view_logs_hint(failure))
    }
}

/// Docker that isn't installed or isn't running runs no containers. Any other failed `docker info`
/// (a permission error, or "Too many open files" on a busy host) says nothing about them. They
/// may well run on (Companion-Hub#2554).
///
/// Some failures read as "not running" yet come from a daemon that is up but busy or locked
/// down, so those don't count either.
pub(crate) fn docker_runs_nothing(check: &DockerAccessCheck) -> bool {
    match check.state {
        DockerAccessState::NotInstalled => true,
        DockerAccessState::DaemonUnavailable => {
            let detail = check.detail.as_deref().unwrap_or_default().to_lowercase();
            !DOCKER_UP_BUT_UNREACHABLE
                .iter()
                .any(|marker| detail.contains(marker))
        }
        _ => false,
    }
}

/// Words in a "daemon unavailable" answer that point at a daemon that timed out, ran out of file
/// handles or refused this user. Older Docker CLIs file these under "error during connect".
const DOCKER_UP_BUT_UNREACHABLE: [&str; 5] = [
    "context deadline exceeded",
    "timeout",
    "resource temporarily unavailable",
    "too many open files",
    "access is denied",
];

/// What a message the user reads calls a `docker info` that says nothing about the containers.
fn docker_check_failure(check: &DockerAccessCheck) -> &'static str {
    if matches!(check.state, DockerAccessState::PermissionDenied) {
        "Docker refused this user"
    } else {
        "Docker did not answer"
    }
}

/// The first line of the check's detail, which is the error. `docker info` prints the client's
/// version and plugins after it. Those don't belong in a dialog.
fn docker_check_reason(check: &DockerAccessCheck) -> &str {
    check
        .detail
        .as_deref()
        .and_then(|detail| detail.lines().map(str::trim).find(|line| !line.is_empty()))
        .unwrap_or("docker info gave no reason")
}

/// What Stop Hub makes of a `docker info` that didn't answer: stopped only when Docker runs
/// nothing (see [`docker_runs_nothing`]), else a failure, since the Hub may still be running.
pub(crate) fn stop_without_docker(check: &DockerAccessCheck) -> Result<String, String> {
    if docker_runs_nothing(check) {
        let reason = check
            .detail
            .as_deref()
            .unwrap_or("Docker daemon is not running.");
        return Ok(format!(
            "Docker is not available ({reason}); Hub is effectively stopped."
        ));
    }
    Err(format!(
        "{}, so the Hub may still be running ({}).",
        docker_check_failure(check),
        docker_check_reason(check)
    ))
}

/// Stops the running app containers along with the Hub and remembers them for the next start.
/// `restart: unless-stopped` leaves a container stopped by hand stopped, so nothing else starts
/// them again.
pub fn stop_managed_app_containers(data_dir: &Path) -> Result<Option<String>, String> {
    let docker_check = check_docker_access();
    if !matches!(docker_check.state, DockerAccessState::Available) {
        if docker_runs_nothing(&docker_check) {
            return Ok(None);
        }
        return Err(format!(
            "{}, so installed apps may still be running ({}).",
            docker_check_failure(&docker_check),
            docker_check_reason(&docker_check)
        ));
    }

    let ids = list_managed_app_container_ids()?;
    if ids.is_empty() {
        return Ok(None);
    }
    remember_apps_stopped_with_hub(data_dir, &ids);

    let mut command = docker_command();
    command.arg("stop");
    for id in &ids {
        command.arg(id);
    }

    let stop_output = command
        .output()
        .map_err(|error| format!("Failed to stop running app containers: {}", error))?;

    let combined_stop_output = format_command_output(
        &String::from_utf8_lossy(&stop_output.stdout),
        &String::from_utf8_lossy(&stop_output.stderr),
    );

    if stop_output.status.success() {
        Ok(Some(if combined_stop_output.is_empty() {
            format!("Stopped {} running app container(s).", ids.len())
        } else {
            format!(
                "Stopped {} running app container(s). {}",
                ids.len(),
                combined_stop_output
            )
        }))
    } else {
        Err(if combined_stop_output.is_empty() {
            format!(
                "Stopping running app containers failed with exit code {:?}.",
                stop_output.status.code()
            )
        } else {
            format!(
                "Stopping running app containers failed. {}",
                combined_stop_output
            )
        })
    }
}
