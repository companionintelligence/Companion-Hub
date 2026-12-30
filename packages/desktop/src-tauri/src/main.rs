// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_binary;
mod commands;
mod desktop_sign_in_wait;
mod digest_hex;
mod discovery;
pub mod docker_engine;
mod error_reporting;
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
))]
mod gtk_resize_edges;
pub mod hub_env;
pub mod hub_manager;
mod hub_names;
mod inference_runners;
mod installer_signature;
#[cfg(target_os = "linux")]
mod linux_process_setup;
mod login_autostart;
mod login_start_unit;
mod page_access;
pub mod port_manager;
mod portal_token;
mod portal_url;
mod sentry_scrubber;
mod tls;
mod tray;
mod update_signature;
mod updater;
mod webview_navigation;
#[cfg(any(test, windows))]
mod working_dir;

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Listener, Manager};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_store::StoreExt;

const DETACHED_FLAG: &str = "--detached";
const STACK_DEV_ENV: &str = "CI_HUB_STACK_DEV";
const STACK_DEV_COMPOSE_PATH_ENV: &str = "CI_HUB_STACK_DEV_COMPOSE_PATH";
const STACK_DEV_ENV_PATH_ENV: &str = "CI_HUB_STACK_DEV_ENV_PATH";
const HUB_STATUS_CHECK_TIMEOUT: Duration = Duration::from_millis(2500);

struct PendingPairingCode(Mutex<Option<String>>);
struct PendingPortalAuth(Mutex<Option<DesktopPortalAuthPayload>>);
struct PendingInstallIntent(Mutex<Option<DesktopInstallIntentPayload>>);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct DesktopPortalAuthPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct DesktopInstallIntentPayload {
    app_slug: String,
    #[serde(default = "default_install_store_id")]
    store_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_id: Option<String>,
}

fn default_install_store_id() -> String {
    "ci-marketplace".to_string()
}

fn stack_dev_mode_enabled() -> bool {
    std::env::var(STACK_DEV_ENV)
        .ok()
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

fn non_empty_path_env(var_name: &str) -> Option<PathBuf> {
    std::env::var(var_name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn stack_dev_override_paths() -> Result<Option<(PathBuf, PathBuf)>, String> {
    if !stack_dev_mode_enabled() {
        return Ok(None);
    }

    let compose_path = non_empty_path_env(STACK_DEV_COMPOSE_PATH_ENV)
        .ok_or_else(|| format!("{} is not set.", STACK_DEV_COMPOSE_PATH_ENV))?;
    let env_path = non_empty_path_env(STACK_DEV_ENV_PATH_ENV)
        .ok_or_else(|| format!("{} is not set.", STACK_DEV_ENV_PATH_ENV))?;

    if !compose_path.exists() {
        return Err(format!(
            "stack-dev compose file does not exist: {}",
            compose_path.display()
        ));
    }
    if !env_path.exists() {
        return Err(format!(
            "stack-dev env file does not exist: {}",
            env_path.display()
        ));
    }

    Ok(Some((compose_path, env_path)))
}

/// Check if the Hub backend is reachable at the given URL.
#[tauri::command]
async fn check_hub_status(url: String) -> Result<bool, String> {
    let client = reqwest::Client::builder()
        .timeout(HUB_STATUS_CHECK_TIMEOUT)
        .build()
        .map_err(|error| error.to_string())?;

    match client.get(format!("{}/api/health/live", url)).send().await {
        Ok(resp) => Ok(resp.status().is_success()),
        Err(_) => Ok(false),
    }
}

/// Discover Hub instances on the local network via mDNS.
#[tauri::command]
async fn discover_hubs() -> Result<Vec<String>, String> {
    discovery::find_hubs().await.map_err(|e| e.to_string())
}

/// Start the Hub via docker compose.
#[tauri::command]
async fn start_hub_command(
    state: tauri::State<'_, hub_manager::HubPaths>,
) -> Result<String, String> {
    let compose = state.compose_path.clone();
    let env = state.env_path.clone();
    let data = state.data_dir.clone();
    tokio::task::spawn_blocking(move || hub_manager::start_hub(&compose, &env, &data))
        .await
        .map_err(|e| {
            if e.is_panic() {
                format!("start_hub task panicked: {}", e)
            } else {
                format!("start_hub task was cancelled: {}", e)
            }
        })?
}

/// How long a restart waits, after its stop, for a start that was already running to end. One in a
/// wait ends within a second or two. One in `compose up` ends once that returns.
const RESTART_WAITS_FOR_START: Duration = Duration::from_secs(60);

/// Restart the Hub by stopping (if running) and starting the compose stack.
#[tauri::command]
async fn restart_hub_command(
    state: tauri::State<'_, hub_manager::HubPaths>,
) -> Result<String, String> {
    let compose = state.compose_path.clone();
    let env = state.env_path.clone();
    let data = state.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        // Across both halves, so nothing reads the gap between the stop and the start as settled.
        let _stack_change = hub_manager::StackChange::begin();
        let _ = hub_manager::stop_hub_for_update(&compose, &env);
        // A start that was already running ends once the stop has begun. Until it has, this start
        // would be skipped as a duplicate and leave the Hub down.
        if !hub_manager::wait_for_running_start_to_end(RESTART_WAITS_FOR_START) {
            let _ = hub_manager::append_desktop_log_for(
                &data,
                "hub.start",
                "Restart: the start already running did not end after the stop, so this start may be skipped.",
            );
        }
        hub_manager::start_hub(&compose, &env, &data)
    })
    .await
    .map_err(|e| {
        if e.is_panic() {
            format!("restart_hub task panicked: {}", e)
        } else {
            format!("restart_hub task was cancelled: {}", e)
        }
    })?
}

#[tauri::command]
fn is_stack_dev_mode_command() -> bool {
    stack_dev_mode_enabled()
}

/// Check if Docker is available on this machine.
#[tauri::command]
async fn check_docker_available() -> Result<bool, String> {
    Ok(hub_manager::is_docker_available())
}

/// Return richer Docker access diagnostics for post-install handling.
#[tauri::command]
async fn check_docker_access_command() -> Result<hub_manager::DockerAccessCheck, String> {
    Ok(hub_manager::check_docker_access())
}

/// Install Docker using the platform-native bootstrap flow.
#[tauri::command]
async fn install_docker_command() -> Result<hub_manager::DockerInstallResult, String> {
    hub_manager::install_docker()
}

/// Install Ollama using the platform-native bootstrap flow.
#[tauri::command]
async fn install_ollama_command() -> Result<hub_manager::OllamaInstallResult, String> {
    // Run on the blocking pool: on a WSL2 engine this shells out to an unbounded
    // in-distro `apt`/Ollama install, which must not pin an async-runtime worker.
    let result = tokio::task::spawn_blocking(hub_manager::install_ollama)
        .await
        .map_err(|e| format!("Ollama install task failed: {e}"))?;
    // The page shows the error once; the log keeps it for whoever looks into it later.
    if let Err(error) = &result {
        let _ = hub_manager::append_desktop_log("ollama.install", error);
    }
    result
}

/// Install the NVIDIA container runtime through pkexec (native Linux only).
#[tauri::command]
async fn install_nvidia_runtime_command() -> Result<String, String> {
    tokio::task::spawn_blocking(hub_manager::install_nvidia_runtime)
        .await
        .map_err(|e| format!("NVIDIA runtime install task failed: {e}"))?
}

/// What a Companion OS live session can't run, so setup can say so instead of offering it.
#[tauri::command]
async fn live_session_state_command() -> Result<hub_manager::LiveSessionState, String> {
    // Looks on the boot medium, which can be a slow USB stick, so it stays off the main thread.
    tokio::task::spawn_blocking(hub_manager::live_session_state)
        .await
        .map_err(|e| format!("Live session check failed: {e}"))
}

/// Install and start the host/container inference runners selected by onboarding.
#[tauri::command]
async fn install_and_start_inference_runners_command(
    state: tauri::State<'_, hub_manager::HubPaths>,
    backends: Vec<String>,
) -> Result<Vec<inference_runners::InferenceRunnerResult>, String> {
    let data_dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        Ok(inference_runners::install_and_start_inference_runners(
            &data_dir, &backends,
        ))
    })
    .await
    .map_err(|error| format!("Inference runner setup task failed: {error}"))?
}

/// Give a running oMLX with no main key one, so the Hub can download models through its admin
/// API. Returns the key once; oMLX refuses when it already has a key or does not listen on
/// loopback alone, and the error says so.
#[tauri::command]
async fn omlx_setup_admin_key_command(
    state: tauri::State<'_, hub_manager::HubPaths>,
) -> Result<inference_runners::OmlxAdminKeySetup, String> {
    let data_dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || inference_runners::setup_omlx_admin_key(&data_dir))
        .await
        .map_err(|error| format!("oMLX key setup task failed: {error}"))?
}

/// Whether oMLX's own settings already hold a main key. Only the answer leaves the app, not the key.
#[tauri::command]
async fn omlx_admin_key_status_command() -> Result<inference_runners::OmlxAdminKeyStatus, String> {
    tokio::task::spawn_blocking(inference_runners::omlx_admin_key_status)
        .await
        .map_err(|error| format!("oMLX key check failed: {error}"))
}

/// Install ROCm on Ubuntu via pkexec-elevated AMDGPU installer.
#[tauri::command]
async fn install_rocm_command() -> Result<hub_manager::RocmInstallResult, String> {
    tokio::task::spawn_blocking(hub_manager::install_rocm)
        .await
        .map_err(|e| format!("ROCm install task failed: {e}"))?
}

/// Re-probe host ROCm after reboot and refresh probe caches.
#[tauri::command]
async fn verify_rocm_command() -> Result<hub_manager::RocmInstallResult, String> {
    tokio::task::spawn_blocking(hub_manager::verify_rocm_probe)
        .await
        .map_err(|e| format!("ROCm verify task failed: {e}"))?
}

/// Install a licensing-free Docker engine (Colima on macOS, Engine-in-WSL2 on
/// Windows, the standard Engine on Linux).
#[tauri::command]
async fn install_docker_engine_alternative_command(
) -> Result<hub_manager::DockerInstallResult, String> {
    // The install can run for several minutes (first run downloads a VM image),
    // so keep it off the async runtime to avoid starving status polling.
    tokio::task::spawn_blocking(hub_manager::install_docker_engine_alternative)
        .await
        .map_err(|e| {
            if e.is_panic() {
                format!("Docker engine install task panicked: {e}")
            } else {
                format!("Docker engine install task was cancelled: {e}")
            }
        })?
}

/// Start the Docker engine inside WSL and wait until it answers (Start engine on the startup
/// screens of a Hub that runs on it).
#[tauri::command]
async fn start_wsl_engine_command(
    state: tauri::State<'_, hub_manager::HubPaths>,
) -> Result<String, String> {
    let data = state.data_dir.clone();
    tokio::task::spawn_blocking(move || hub_manager::start_wsl_engine(&data))
        .await
        .map_err(|e| format!("WSL engine start task failed: {e}"))?
}

/// Local Hub UI/API origin for the desktop bootstrap (respects API_PORT in .env).
#[tauri::command]
fn get_hub_api_url_command(state: tauri::State<'_, hub_manager::HubPaths>) -> String {
    let port = port_manager::read_api_port(&state.env_path);
    format!("http://127.0.0.1:{port}")
}

/// Tell the local Hub this window is signed out and waiting for a sign-in (see
/// desktop_sign_in_wait.rs). `useDesktopPortalAuth` calls it every 60 s while signed out.
#[tauri::command]
async fn announce_desktop_sign_in_wait_command(
    webview: tauri::Webview,
    state: tauri::State<'_, hub_manager::HubPaths>,
) -> Result<bool, String> {
    let api_port = port_manager::read_api_port(&state.env_path);
    let on_this_machines_hub = webview
        .url()
        .is_ok_and(|page| desktop_sign_in_wait::shows_this_machines_hub(&page, api_port));
    let outcome = if on_this_machines_hub {
        let settings_path =
            desktop_sign_in_wait::hub_settings_path(&state.data_dir, &state.env_path);
        desktop_sign_in_wait::announce(&format!("http://127.0.0.1:{api_port}"), &settings_path)
            .await
    } else {
        desktop_sign_in_wait::Outcome::NotThisMachinesHub
    };
    if let Some(line) = desktop_sign_in_wait::log_line_on_change(&outcome) {
        let _ = hub_manager::append_desktop_log("sign-in-wait", &line);
    }
    outcome.into_command_result()
}

/// Whether this machine's AI servers (Ollama, vLLM) can be reached from the network: listening on
/// every interface with no guard. See `hub_manager::installers::inference_guard`.
#[tauri::command]
async fn local_ai_network_exposure_command() -> hub_manager::LocalAiNetworkExposure {
    tokio::task::spawn_blocking(hub_manager::local_ai_network_exposure)
        .await
        .unwrap_or_default()
}

/// The guard toggles act only for this machine's own Hub page, whatever else the command list lets
/// through: under `tauri dev` that includes the dev server's page.
fn require_this_machines_hub_for_guard(
    webview: &tauri::Webview,
    state: &hub_manager::HubPaths,
) -> Result<(), String> {
    let api_port = port_manager::read_api_port(&state.env_path);
    if webview
        .url()
        .is_ok_and(|page| hub_manager::may_change_local_ai_guard(&page, api_port))
    {
        Ok(())
    } else {
        Err(hub_manager::LOCAL_AI_GUARD_ELSEWHERE.to_string())
    }
}

/// Install the guard that keeps this machine's AI servers off the network (asks for the password).
#[tauri::command]
async fn protect_local_ai_command(
    webview: tauri::Webview,
    state: tauri::State<'_, hub_manager::HubPaths>,
) -> Result<(), String> {
    require_this_machines_hub_for_guard(&webview, &state)?;
    tokio::task::spawn_blocking(hub_manager::protect_local_ai)
        .await
        .map_err(|error| format!("The protection task failed: {error}"))?
}

/// Turn the guard off, so other devices on the network can use this machine's AI servers. The
/// choice is remembered (asks for the password on Linux).
#[tauri::command]
async fn allow_local_ai_on_network_command(
    webview: tauri::Webview,
    state: tauri::State<'_, hub_manager::HubPaths>,
) -> Result<(), String> {
    require_this_machines_hub_for_guard(&webview, &state)?;
    tokio::task::spawn_blocking(hub_manager::allow_local_ai_on_network)
        .await
        .map_err(|error| format!("The guard task failed: {error}"))?
}

/// The setup code an unpaired Hub asks for before it pairs, read from its data directory so a
/// person pairing in this window is never asked for it. Only for this machine's Hub as the shell
/// opens it: under `tauri dev` the dev server's page may call this too, and its Hub is another one.
#[tauri::command]
fn hub_setup_code(
    webview: tauri::Webview,
    state: tauri::State<'_, hub_manager::HubPaths>,
) -> Option<String> {
    let api_port = port_manager::read_api_port(&state.env_path);
    let page = webview.url().ok()?;
    if !desktop_sign_in_wait::shows_this_machines_hub(&page, api_port) {
        return None;
    }
    desktop_sign_in_wait::read_hub_setup_code(&desktop_sign_in_wait::hub_settings_path(
        &state.data_dir,
        &state.env_path,
    ))
}

/// Get the current Hub status (Docker availability, container state, health).
#[tauri::command]
async fn get_hub_status_command() -> hub_manager::HubStatus {
    tokio::task::spawn_blocking(hub_manager::get_hub_status)
        .await
        .unwrap_or_else(|err| panic!("hub status task failed: {err}"))
}

/// Whether the launch check, a stop, a restart or a start may still remove the containers that
/// answer now. The startup page waits for all of them to finish before it opens the Hub.
#[tauri::command]
fn get_stack_change_state_command() -> hub_manager::StackChangeState {
    hub_manager::stack_change_state()
}

/// Keep waiting on "hasn't finished starting": the start in progress waits longer for the
/// database, the message queue and the Hub.
/// Async so the log write runs off the main thread, which a sync command would block.
#[tauri::command]
async fn keep_waiting_for_hub_command(
    state: tauri::State<'_, hub_manager::HubPaths>,
) -> Result<(), String> {
    let until = hub_manager::keep_waiting_for_hub();
    if hub_manager::stack_change_state().start_in_progress {
        let secs = until
            .saturating_duration_since(std::time::Instant::now())
            .as_secs();
        let _ = hub_manager::append_desktop_log_for(
            &state.data_dir,
            "hub.start",
            &format!(
                "Keep waiting: the start now waits for the database, the message queue and the Hub until at least {secs} s from now."
            ),
        );
    }
    Ok(())
}

/// Get per-service startup progress for the frontend loading screen.
#[tauri::command]
async fn get_startup_progress_command() -> hub_manager::StartupProgress {
    tokio::task::spawn_blocking(hub_manager::get_startup_progress)
        .await
        .unwrap_or_else(|err| panic!("startup progress task failed: {err}"))
}

/// Read recent desktop log lines for in-app diagnostics (last 200 lines).
#[tauri::command]
async fn read_desktop_logs_command() -> String {
    hub_manager::read_desktop_logs(200)
}

/// Validate that `path` is an absolute, existing directory we can open in the
/// OS file explorer. Returns a human-readable error string (surfaced to the user
/// as a toast) otherwise. Pure and side-effect free so it can be unit tested.
fn validate_open_path(path: &Path) -> Result<(), String> {
    if path.as_os_str().is_empty() {
        return Err("Path is empty".to_string());
    }
    if !path.is_absolute() {
        return Err(format!("Path is not absolute: {}", path.display()));
    }
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(()),
        Ok(_) => Err(format!("Path is not a directory: {}", path.display())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Err(format!("Path does not exist: {}", path.display()))
        }
        // Other errors (permission denied, invalid path, ...) — report accurately
        // rather than claiming the path is missing.
        Err(err) => Err(format!("Cannot access path: {} ({err})", path.display())),
    }
}

/// Shared logic behind every "open folder" button: optionally create the
/// directory, validate it, log the attempt to desktop.log, then reveal it in the
/// OS default file explorer. The single open/log/validate code path so the logs,
/// per-app data, and root app-data buttons all behave identically.
///
/// `create_if_missing` is `true` for the logs folder and for an app data folder
/// whose parent already exists (fresh install, volume not written yet). A path
/// with no existing parent stays an error so a wrong or remote path does not
/// silently create a stray directory tree.
fn open_directory(
    app: &tauri::AppHandle,
    path: &Path,
    create_if_missing: bool,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    if create_if_missing {
        let _ = std::fs::create_dir_all(path);
    }

    let data_dir = hub_manager::get_hub_data_dir();
    if let Err(err) = validate_open_path(path) {
        let _ = hub_manager::append_desktop_log_for(
            &data_dir,
            "open_folder",
            &format!("refused to open {}: {err}", path.display()),
        );
        return Err(err);
    }

    let _ = hub_manager::append_desktop_log_for(
        &data_dir,
        "open_folder",
        &format!("opening {}", path.display()),
    );

    // Prefer opening the directory itself. `reveal_item_in_dir` highlights an
    // item in its *parent* (Finder/Explorer/FileManager1), which is wrong UX for
    // "open this app's data folder" and on Linux needs a working D-Bus session
    // (fails headless / some Wayland sessions). `open_path` maps to `open` /
    // `explorer` / `xdg-open` and opens the folder directly on every desktop OS.
    // Fall back to reveal only when open_path fails (rare; e.g. no handler).
    if let Err(open_err) = app
        .opener()
        .open_path(path.to_string_lossy().to_string(), None::<&str>)
    {
        let _ = hub_manager::append_desktop_log_for(
            &data_dir,
            "open_folder",
            &format!(
                "open_path failed for {}: {open_err}; falling back to reveal_item_in_dir",
                path.display()
            ),
        );
        app.opener().reveal_item_in_dir(path).map_err(|err| {
            let message = err.to_string();
            let _ = hub_manager::append_desktop_log_for(
                &data_dir,
                "open_folder",
                &format!("failed to open {}: {message}", path.display()),
            );
            message
        })
    } else {
        Ok(())
    }
}

/// Open the desktop logs directory in the system file manager.
/// The splash and the tray both call this, so View logs does one thing.
pub(crate) fn open_logs_folder(app: &tauri::AppHandle) -> Result<(), String> {
    let logs_dir = hub_manager::logs_open_target();
    open_directory(app, &logs_dir, true)
}

/// Open the desktop logs directory in the system file manager.
#[tauri::command]
async fn open_logs_dir_command(app: tauri::AppHandle) -> Result<(), String> {
    open_logs_folder(&app)
}

/// Open an absolute host directory in the OS default file explorer. The path is
/// resolved by the backend (an app's data folder or the root app-data folder)
/// and passed through here. The desktop app and the data must be on the same
/// machine. Creates the leaf directory when its parent already exists so a
/// freshly installed app whose container has not written yet still opens.
#[tauri::command]
async fn open_path_command(app: tauri::AppHandle, path: String) -> Result<(), String> {
    // The backend resolves host paths from ROOT_FOLDER_HOST, which on Windows is
    // stored in Docker bind-mount format (e.g. `/c/Users/...`). Convert it back
    // to a native host path (`C:\Users\...`) so the OS file explorer can open it;
    // otherwise `validate_open_path` rejects it as non-absolute. No-op on POSIX hosts.
    let native = hub_manager::host_path_from_docker_path(&path);
    let path = std::path::PathBuf::from(native);
    let create_if_missing = path.parent().is_some_and(|parent| parent.is_dir()) && !path.exists();
    open_directory(&app, &path, create_if_missing)
}

#[tauri::command]
async fn save_download_command(filename: String, contents: Vec<u8>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let target = unique_download_path(&filename)?;
        std::fs::write(&target, contents)
            .map_err(|error| format!("Failed to write download {}: {error}", target.display()))?;
        Ok(target.to_string_lossy().to_string())
    })
    .await
    .map_err(|error| format!("Save download task failed: {error}"))?
}

/// Returns `true` if the user intentionally stopped the Hub on last use.
#[tauri::command]
async fn is_user_stopped_command() -> bool {
    hub_manager::is_user_stopped(&hub_manager::get_hub_data_dir())
}

/// Returns a pairing code from a deep link that arrived before the UI was ready.
#[tauri::command]
fn consume_pending_pairing_code(state: tauri::State<'_, PendingPairingCode>) -> Option<String> {
    state.0.lock().ok()?.take()
}

#[tauri::command]
fn consume_pending_portal_auth(
    state: tauri::State<'_, PendingPortalAuth>,
) -> Option<DesktopPortalAuthPayload> {
    state.0.lock().ok()?.take()
}

/// Returns a store install intent from a deep link that arrived before the UI was ready.
#[tauri::command]
fn consume_pending_install_intent(
    state: tauri::State<'_, PendingInstallIntent>,
) -> Option<DesktopInstallIntentPayload> {
    state.0.lock().ok()?.take()
}

#[tauri::command]
async fn check_desktop_update_command() -> Result<updater::DesktopUpdateInfo, String> {
    let current = option_env!("CI_HUB_BUILD_VERSION")
        .unwrap_or(env!("CARGO_PKG_VERSION"))
        .trim_start_matches('v')
        .to_string();
    tokio::task::spawn_blocking(move || updater::check_desktop_update_naming_installer(&current))
        .await
        .map_err(|e| format!("Update check task failed: {}", e))?
}

#[tauri::command]
fn get_desktop_release_version_command() -> String {
    option_env!("CI_HUB_BUILD_VERSION")
        .unwrap_or(env!("CARGO_PKG_VERSION"))
        .trim_start_matches('v')
        .to_string()
}

#[tauri::command]
async fn perform_desktop_update_command(download_url: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let current = option_env!("CI_HUB_BUILD_VERSION")
            .unwrap_or(env!("CARGO_PKG_VERSION"))
            .trim_start_matches('v')
            .to_string();
        let info = updater::check_desktop_update(&current)?;
        let url = if download_url.trim().is_empty() {
            info.download_url.clone()
        } else {
            download_url
        };
        if url.is_empty() {
            return Err("No download URL available for this platform".to_string());
        }
        if !updater::is_trusted_download_url(&url) {
            return Err("Untrusted download URL".to_string());
        }
        let (expected_size, expected_sha256) =
            updater::artifact_expectations_for_url(&info.latest_version, &info, &url)?;
        updater::perform_host_update_from_open_window(
            &url,
            expected_size,
            expected_sha256.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Update task failed: {}", e))?
}

#[tauri::command]
async fn get_update_progress_command() -> Option<updater::UpdateProgress> {
    updater::get_update_progress()
}

#[tauri::command]
async fn trigger_host_update_command() -> Result<String, String> {
    tokio::task::spawn_blocking(updater::trigger_host_update_via_listener)
        .await
        .map_err(|e| format!("Update trigger failed: {}", e))?
}

/// Whether an update installed another version while this app was open, so only a restart
/// starts using it.
#[tauri::command]
async fn get_desktop_restart_state_command() -> Result<app_binary::RestartState, String> {
    tokio::task::spawn_blocking(|| app_binary::restart_state(&app_binary::running_version()))
        .await
        .map_err(|e| format!("Restart check failed: {}", e))
}

/// Restarts onto the version an update installed while this app was open. Refused when there is
/// none, so a page cannot restart the app at will.
#[tauri::command]
async fn restart_desktop_app_command(app: tauri::AppHandle) -> Result<(), String> {
    let state =
        tokio::task::spawn_blocking(|| app_binary::restart_state(&app_binary::running_version()))
            .await
            .map_err(|e| format!("Restart check failed: {}", e))?;
    if !state.restart_required {
        return Err("Companion Hub is already running the installed version".to_string());
    }
    restart_onto_installed_app(&app)
}

/// Starts the program now on disk and exits this copy, leaving the Hub stack running.
fn restart_onto_installed_app(app: &tauri::AppHandle) -> Result<(), String> {
    updater::prepare_restart_onto_installed_app()?;
    let _ = hub_manager::append_desktop_log(
        "app.restart",
        "Restarting onto the Companion Hub version installed while the app was open.",
    );
    tray::save_window_geometry(app);
    app.exit(0);
    Ok(())
}

/// A launch with nothing to hand over (no deep link or other arguments), like starting the app from
/// a terminal or a launcher that starts a second copy. `args[0]` is the program.
fn is_plain_launch(args: &[String]) -> bool {
    args.iter().skip(1).all(|arg| arg.trim().is_empty())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before WebView2 is created, drop a disk cache left corrupt by the previous
    // version's update-time force-kill (surfaces as ERR_CACHE_READ_FAILURE / blank
    // window on Windows). Runs at most once per version; no-op off Windows.
    hub_manager::clear_stale_webview_cache_on_version_change(
        option_env!("CI_HUB_BUILD_VERSION")
            .unwrap_or(env!("CARGO_PKG_VERSION"))
            .trim_start_matches('v'),
    );

    let builder = tauri::Builder::default()
        .manage(PendingPairingCode(Mutex::new(None)))
        .manage(PendingPortalAuth(Mutex::new(None)))
        .manage(PendingInstallIntent(Mutex::new(None)))
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // A freshly-updated instance signals us (the old binary, still running)
            // to restart so the new binary on disk takes over.
            if args.iter().any(|a| a == updater::RELAUNCH_AFTER_UPDATE_FLAG)
                && updater::prepare_self_restart_for_update().is_ok()
            {
                app.exit(0);
                return;
            }
            // So does starting the app again once an update has replaced it, which
            // would otherwise only bring this old window back. A deep link is handled
            // here as usual.
            if is_plain_launch(&args)
                && app_binary::restart_state(&app_binary::running_version()).restart_required
                && restart_onto_installed_app(app).is_ok()
            {
                return;
            }
            // A second login start (the session restored twice, say) finds the app already in
            // the tray. Leave it there rather than opening the window nobody asked for.
            if login_autostart::is_login_start(&args) {
                return;
            }
            focus_main_window(app);
            for arg in &args {
                handle_deep_link_url(app, arg);
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(webview_navigation::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .invoke_handler(page_access::only_our_pages(tauri::generate_handler![
            portal_token::portal_token_request_command,
            check_hub_status,
            discover_hubs,
            start_hub_command,
            restart_hub_command,
            is_stack_dev_mode_command,
            check_docker_available,
            check_docker_access_command,
            get_hub_api_url_command,
            announce_desktop_sign_in_wait_command,
            get_hub_status_command,
            get_stack_change_state_command,
            get_startup_progress_command,
            keep_waiting_for_hub_command,
            read_desktop_logs_command,
            open_logs_dir_command,
            open_path_command,
            save_download_command,
            is_user_stopped_command,
            install_docker_command,
            install_ollama_command,
            install_nvidia_runtime_command,
            live_session_state_command,
            install_and_start_inference_runners_command,
            local_ai_network_exposure_command,
            protect_local_ai_command,
            allow_local_ai_on_network_command,
            omlx_setup_admin_key_command,
            omlx_admin_key_status_command,
            install_rocm_command,
            verify_rocm_command,
            install_docker_engine_alternative_command,
            start_wsl_engine_command,
            consume_pending_pairing_code,
            hub_setup_code,
            consume_pending_portal_auth,
            consume_pending_install_intent,
            check_desktop_update_command,
            get_desktop_release_version_command,
            perform_desktop_update_command,
            get_update_progress_command,
            trigger_host_update_command,
            get_desktop_restart_state_command,
            restart_desktop_app_command,
            commands::dns::flush_dns_cache,
        ]))
        .setup(|app| {
            if tauri::is_dev() {
                page_access::allow_dev_server_page(app)?;
            }

            // Restore saved window geometry
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| {
                    let message = "main window not found".to_string();
                    error_reporting::capture_setup_failure(&message);
                    message
                })?;

            // macOS: config has decorations:true + titleBarStyle:Overlay which gives
            // native traffic lights over the WebView content. Perfect.
            //
            // Windows: titleBarStyle:Overlay is macOS-only, and native decorations
            // look wrong with our custom titlebar. Turn decorations off at runtime so
            // the custom HTML titlebar takes over.
            //
            // Linux: tauri.linux.conf.json creates the window undecorated and hidden
            // instead, and it is shown below. GTK documents decoration changes on a
            // window that is already shown as unreliable, and turning them off here
            // (after tao had shown the window with its Wayland header bar) left a
            // blank strip about the height of that header bar along the bottom of the
            // window on GNOME Wayland.
            #[cfg(target_os = "windows")]
            {
                let _ = window.set_decorations(false);
            }

            // Devtools available via right-click → Inspect Element in debug builds
            // but don't auto-open (blocks app interaction on macOS)
            // #[cfg(debug_assertions)]
            // window.open_devtools();

            if let Ok(store) = app.store("settings.json") {
                // Geometry is persisted on window close and on tray Quit (see
                // tray.rs). When nothing is saved yet the window keeps the
                // configured default (1280x800, centered) — never maximized.
                if let Some(x) = store
                    .get("window_x")
                    .and_then(|v: serde_json::Value| v.as_f64())
                {
                    if let Some(y) = store
                        .get("window_y")
                        .and_then(|v: serde_json::Value| v.as_f64())
                    {
                        let _ =
                            window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
                    }
                }
                if let Some(w) = store
                    .get("window_width")
                    .and_then(|v: serde_json::Value| v.as_f64())
                {
                    if let Some(h) = store
                        .get("window_height")
                        .and_then(|v: serde_json::Value| v.as_f64())
                    {
                        let _ = window.set_size(tauri::PhysicalSize::new(w as u32, h as u32));
                    }
                }
            }

            // An undecorated GTK window has no resize borders, and the webview covering it
            // takes the pointer events that would show tao's resize cursors. Show them
            // along the edges from the webview instead.
            #[cfg(any(
                target_os = "linux",
                target_os = "dragonfly",
                target_os = "freebsd",
                target_os = "netbsd",
                target_os = "openbsd"
            ))]
            {
                let _ = window.with_webview(|webview| {
                    gtk_resize_edges::install(&webview.inner());
                });
            }

            // Linux (and every other target that reads tauri.linux.conf.json) creates the
            // window hidden, so GTK first lays it out undecorated and at the restored size.
            // Started by the login autostart entry, it stays in the tray: the launch check
            // below brings the Hub back, and the tray (or opening the app) shows the window.
            let args: Vec<String> = std::env::args().skip(1).collect();
            let window_shown = window_shown_at_launch(&args);
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                if window_shown {
                    let _ = window.show();
                }
            }

            // Build system tray (also registers close-to-hide handler)
            tray::create_tray(app, window_shown)?;

            // Initialize Hub data directory and compose file
            let resource_dir = app.path().resource_dir().map_err(|e| format!("{}", e))?;
            let initialization = hub_manager::initialize_hub(&resource_dir).map_err(|error| {
                error_reporting::capture_setup_failure(&error);
                error
            })?;
            let data_dir = initialization.data_dir.clone();
            hub_manager::hold_desktop_window(&data_dir);
            hub_manager::persist_launch_mode(
                &data_dir,
                hub_manager::PersistedLaunchMode::Desktop,
            );
            let mut compose_path = initialization.compose_path.clone();
            let mut env_path = initialization.env_path.clone();
            if let Some((stack_dev_compose, stack_dev_env)) = stack_dev_override_paths()
                .map_err(|error| format!("Invalid stack-dev launch configuration: {}", error))?
            {
                compose_path = stack_dev_compose;
                env_path = stack_dev_env;
            }
            error_reporting::init_from_env(
                &env_path,
                &data_dir,
                option_env!("CI_HUB_BUILD_VERSION").unwrap_or("0.0.0"),
            );
            let traefik_preflight = initialization.traefik_preflight;
            let _ = hub_manager::append_desktop_log_for(
                &data_dir,
                "setup",
                &format!(
                    "Desktop setup completed. compose={} env={} traefik_changed={} traefik_repaired_conflicts={}",
                    compose_path.display(),
                    env_path.display(),
                    traefik_preflight.changed,
                    traefik_preflight.repaired_conflicting_paths,
                ),
            );

            // Store paths in app state for tray and commands to use
            app.manage(hub_manager::HubPaths {
                data_dir: data_dir.clone(),
                compose_path: compose_path.clone(),
                env_path: env_path.clone(),
            });

            // Inside Docker Desktop the Hub can't see the computer's memory and disk, only the
            // figures the start probe wrote. Keep those current while the app runs.
            hub_manager::spawn_host_load_refresher(data_dir.clone());

            if stack_dev_mode_enabled() {
                // Stack was started externally (e.g. `cihub up dev`); still refresh host
                // metrics so the dashboard shows physical disk/RAM, not the Docker VM.
                hub_manager::refresh_host_hardware_probe_cache(&data_dir);
                if let Some(stack_data_dir) = hub_manager::host_data_dir_from_env_path(&env_path) {
                    if stack_data_dir != data_dir {
                        hub_manager::refresh_host_hardware_probe_cache(&stack_data_dir);
                        hub_manager::spawn_host_load_refresher(stack_data_dir.clone());
                        let _ = hub_manager::append_desktop_log_for(
                            &data_dir,
                            "hw.probe",
                            &format!(
                                "stack-dev host hardware probes refreshed for mounted data root {}",
                                stack_data_dir.display()
                            ),
                        );
                    }
                }
                let _ = hub_manager::append_desktop_log_for(
                    &data_dir,
                    "setup",
                    &format!(
                        "stack-dev mode active: attaching to externally managed stack (compose={} env={}) and skipping reconciliation.",
                        compose_path.display(),
                        env_path.display()
                    ),
                );
                return Ok(());
            }

            // Start the host update listener (0.0.0.0:17400) in desktop mode too,
            // not just headless/detached. When Settings asks for an update, the Hub
            // backend calls this listener with its token, so the app updates along
            // with the stack (see docs/DESKTOP-AUTO-UPDATE.md). Without this, that
            // path is dead whenever the Hub runs via the desktop app. The listener
            // binds a fixed port, so a duplicate/leftover instance fails to bind and
            // exits. It has issued a new token by then, which the running listener
            // picks up: it reads the token file on every request.
            updater::spawn_update_listener_daemon();

            // Defer Docker probing and auto-start reconciliation until after setup returns
            // so the main window can appear quickly. These checks can take noticeable
            // time on cold desktop launches, especially while Docker Desktop or the
            // engine is still waking up.
            {
                let compose = compose_path.clone();
                let env = env_path.clone();
                let data = data_dir.clone();
                // Taken here, before the startup page can ask: Tauri runs setup inside the event
                // loop's Ready handler, so the window's IPC waits until it returns. The task holds
                // it to the end, through every early return below.
                let launch_check = hub_manager::StackChange::begin();
                tauri::async_runtime::spawn(async move {
                    let _launch_check = launch_check;
                    let compose_for_decision = compose.clone();
                    let env_for_decision = env.clone();
                    let data_for_decision = data.clone();

                    let decision = tokio::task::spawn_blocking(move || {
                        // Not about Docker answering now: put back the logon script that starts
                        // the WSL engine, which an uninstall can remove and a reinstall over an
                        // engine that is already set up doesn't write again.
                        hub_manager::ensure_wsl_engine_logon_script(&data_for_decision);
                        // Linux's counterpart: start the app at login, so a Hub on a home that is
                        // only unlocked at login comes back after a reboot (see login_autostart).
                        login_autostart::ensure(&data_for_decision);
                        // A reboot brings the containers back by their restart policy, so the start
                        // below doesn't run and nothing else writes nvidia.json for this boot. Rescan
                        // would keep saying a driver installed before the reboot isn't answering.
                        #[cfg(target_os = "linux")]
                        hub_manager::refresh_nvidia_host_probe_cache(&data_for_decision);
                        if !hub_manager::docker_available_for_launch(&data_for_decision) {
                            return Ok::<_, String>(None);
                        }
                        // Both also when the Hub is already up and isn't started below.
                        #[cfg(target_os = "windows")]
                        hub_manager::ensure_wsl_engine_mtu(&data_for_decision);
                        hub_manager::record_update_listener_host(&data_for_decision);

                        let config_hash =
                            hub_manager::compute_config_hash(&compose_for_decision, &env_for_decision);
                        let hash_path = data_for_decision.join(".config-hash");
                        let saved_hash = std::fs::read_to_string(&hash_path).ok();
                        let containers_exist = hub_manager::hub_containers_exist();
                        let traefik_recreate_required = traefik_preflight.changed
                            || hub_manager::is_traefik_recreate_required(&data_for_decision);
                        // Respect the user's explicit decision to stop the Hub: if they clicked
                        // "Stop Hub" last time, don't auto-restart on the next launch until they
                        // explicitly click "Start Hub" again.
                        let user_stopped = hub_manager::is_user_stopped(&data_for_decision);
                        let start_failed = hub_manager::is_start_failed(&data_for_decision);
                        // A sticky failure holds auto-start only until its automatic retry is due.
                        let retry_due = start_failed
                            && hub_manager::automatic_retry_due(
                                &data_for_decision,
                                hub_manager::now_ms(),
                            );
                        let needs_runtime_recovery = hub_manager::hub_needs_runtime_recovery();
                        // Another `docker inspect`, so only when nothing above decided already.
                        let stopped_core_services = if user_stopped
                            || start_failed
                            || !containers_exist
                            || needs_runtime_recovery
                        {
                            Vec::new()
                        } else {
                            hub_manager::stopped_core_services()
                        };

                        let should_start = if user_stopped {
                            false
                        } else if start_failed {
                            retry_due
                        } else if !containers_exist {
                            true
                        } else if needs_runtime_recovery {
                            true
                        } else if !stopped_core_services.is_empty() {
                            true
                        } else if traefik_recreate_required {
                            true
                        } else if saved_hash.as_deref() != Some(&config_hash) {
                            true
                        } else {
                            false
                        };

                        let reason = if user_stopped {
                            "user intentionally stopped the Hub — respecting decision across relaunch"
                                .to_string()
                        } else if retry_due {
                            "an earlier start failed and its automatic retry is due".to_string()
                        } else if start_failed {
                            "an earlier start failed; waiting for its automatic retry or a user retry"
                                .to_string()
                        } else if !containers_exist {
                            "containers are missing".to_string()
                        } else if needs_runtime_recovery {
                            "containers exist but hub API is not healthy — attempting recovery"
                                .to_string()
                        } else if !stopped_core_services.is_empty() {
                            format!(
                                "the Hub is up, but not every service it needs is running ({})",
                                stopped_core_services.join(", ")
                            )
                        } else if traefik_recreate_required {
                            "Traefik runtime preflight changed mounted state and requires container recreation"
                                .to_string()
                        } else if saved_hash.as_deref() != Some(&config_hash) {
                            "configuration hash changed".to_string()
                        } else {
                            "containers exist, configuration is unchanged, and no runtime repair is pending"
                                .to_string()
                        };

                        Ok(Some((should_start, reason)))
                    })
                    .await;

                    match decision {
                        Ok(Ok(Some((should_start, reason)))) => {
                            let _ = hub_manager::append_desktop_log_for(
                                &data,
                                "setup",
                                &format!(
                                    "Auto-start decision: should_start={} ({})",
                                    should_start, reason
                                ),
                            );

                            if should_start {
                                // Pre-cleanup: remove stale containers from a previous install
                                // before attempting compose up. This prevents "container name
                                // already in use" errors after an uninstall/reinstall cycle.
                                if let Err(err) = hub_manager::cleanup_stale_project_containers(
                                    &compose,
                                    &env,
                                    &data,
                                ) {
                                    let _ = hub_manager::append_desktop_log_for(
                                        &data,
                                        "setup",
                                        &format!("Pre-start cleanup failed (non-fatal): {}", err),
                                    );
                                }

                                let compose_for_start = compose.clone();
                                let env_for_start = env.clone();
                                let data_for_start = data.clone();
                                let result = tokio::task::spawn_blocking(move || {
                                    hub_manager::start_hub_automatic(
                                        &compose_for_start,
                                        &env_for_start,
                                        &data_for_start,
                                    )
                                })
                                .await;

                                match result {
                                    Ok(Ok(message)) => {
                                        let _ = hub_manager::append_desktop_log_for(
                                            &data,
                                            "setup",
                                            &message,
                                        );
                                    }
                                    Ok(Err(error)) => {
                                        let _ = hub_manager::append_desktop_log_for(
                                            &data,
                                            "setup",
                                            &format!("Auto-start failed: {}", error),
                                        );
                                    }
                                    Err(join_err) => {
                                        let msg = if join_err.is_panic() {
                                            format!("start_hub task panicked: {}", join_err)
                                        } else {
                                            format!("start_hub task was cancelled: {}", join_err)
                                        };
                                        let _ = hub_manager::append_desktop_log_for(
                                            &data,
                                            "setup",
                                            &msg,
                                        );
                                    }
                                }
                            }
                        }
                        Ok(Ok(None)) => {
                            let _ = hub_manager::append_desktop_log_for(
                                &data,
                                "setup",
                                "Skipping auto-start because Docker is not currently available.",
                            );
                        }
                        Ok(Err(error)) => {
                            let _ = hub_manager::append_desktop_log_for(
                                &data,
                                "setup",
                                &format!("Auto-start decision failed: {}", error),
                            );
                        }
                        Err(join_err) => {
                            let msg = if join_err.is_panic() {
                                format!("auto-start decision task panicked: {}", join_err)
                            } else {
                                format!("auto-start decision task was cancelled: {}", join_err)
                            };
                            let _ = hub_manager::append_desktop_log_for(&data, "setup", &msg);
                        }
                    }
                });
            }

            let app_handle = app.handle().clone();

            // Linux .desktop handlers pass the URL as a CLI arg (%u). Parse cold-start
            // argv before the UI mounts so pairing codes are not lost.
            for arg in std::env::args().skip(1) {
                handle_deep_link_url(&app_handle, &arg);
            }

            #[cfg(any(target_os = "linux", target_os = "macos"))]
            {
                for scheme in ["cihub", "cihub-dev"] {
                    if let Err(err) = app.deep_link().register(scheme) {
                        log::warn!("Failed to register {scheme}:// deep-link handler: {err}");
                    }
                }
            }

            let app_handle_for_listener = app_handle.clone();
            app.listen("deep-link://new-url", move |event| {
                handle_deep_link_payload(&app_handle_for_listener, event.payload());
            });

            // The deep-link plugin may emit before our listener is registered (cold start).
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                for url in urls {
                    handle_deep_link_url(&app_handle, url.as_ref());
                }
            }

            Ok(())
        });

    // Desktop sign-in runs the loopback flow in tauri-plugin-ci-auth, so the plugin is
    // registered on desktop only.
    #[cfg(desktop)]
    let builder = builder.plugin(page_access::OnlyOurPages(tauri_plugin_ci_auth::init()));

    builder
        .run(tauri::generate_context!())
        .expect("error while running Companion Hub Desktop");
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LaunchMode {
    Desktop,
    Detached,
}

fn launch_mode_from_args(args: &[String]) -> LaunchMode {
    if args.iter().any(|arg| arg == DETACHED_FLAG) {
        LaunchMode::Detached
    } else {
        LaunchMode::Desktop
    }
}

fn current_executable_dir() -> Result<PathBuf, String> {
    let exe = std::env::current_exe()
        .map_err(|error| format!("Failed to resolve the companion-hub executable path: {error}"))?;
    Ok(exe
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from(".")))
}

fn run_detached_mode() -> Result<String, String> {
    let resource_dir = current_executable_dir()?;
    let initialization = hub_manager::initialize_hub(&resource_dir).map_err(|error| {
        error_reporting::capture_setup_failure(&error);
        error
    })?;
    let data_dir = initialization.data_dir.clone();
    // A window that is already open keeps its recorded mode. Overwriting it here
    // made the next Settings update relaunch that window headless (#1780).
    hub_manager::persist_detached_launch_mode(&data_dir);
    let compose_path = initialization.compose_path.clone();
    let env_path = initialization.env_path.clone();
    // Headless mode skips run(), so initialize crash reporting here too —
    // otherwise Linux/SSH deployments would report nothing.
    error_reporting::init_from_env(
        &env_path,
        &data_dir,
        option_env!("CI_HUB_BUILD_VERSION").unwrap_or("0.0.0"),
    );

    let _ = hub_manager::append_desktop_log_for(
        &data_dir,
        "headless.start",
        &format!(
            "Starting detached headless mode from {}\ncompose={}\nenv={}",
            resource_dir.display(),
            compose_path.display(),
            env_path.display()
        ),
    );

    if let Err(error) =
        hub_manager::cleanup_stale_project_containers(&compose_path, &env_path, &data_dir)
    {
        let _ = hub_manager::append_desktop_log_for(
            &data_dir,
            "headless.start",
            &format!("Pre-start cleanup failed (non-fatal): {}", error),
        );
    }

    // Headless mode has no tray to come back at login (login_autostart needs a graphical session),
    // so a Hub in a home folder unlocked at login gets the systemd user service instead.
    login_start_unit::ensure(&data_dir);

    let message = hub_manager::start_hub(&compose_path, &env_path, &data_dir).map_err(|error| {
        error_reporting::capture_setup_failure(&error);
        error
    })?;

    updater::spawn_update_listener_daemon();

    Ok(format!("{message} (detached headless mode)"))
}

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.unminimize();
        tray::note_main_window_shown(app);
    }
}

/// Whether setup shows the main window. macOS and Windows create it shown. Everywhere else it is
/// created hidden and shown in setup, unless the login autostart entry started the app, which
/// leaves it in the tray.
fn window_shown_at_launch(args: &[String]) -> bool {
    cfg!(any(target_os = "macos", target_os = "windows")) || !login_autostart::is_login_start(args)
}

fn sanitize_download_filename(filename: &str) -> String {
    let trimmed = filename.trim();
    let mut sanitized = trimmed
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ => ch,
        })
        .collect::<String>()
        .trim_matches('.')
        .trim()
        .to_string();

    if sanitized.is_empty() {
        sanitized = "download.bin".to_string();
    }

    sanitized
}

fn preferred_download_dir() -> PathBuf {
    dirs::download_dir()
        .or_else(dirs::desktop_dir)
        .or_else(dirs::home_dir)
        .unwrap_or_else(std::env::temp_dir)
}

fn unique_download_path(filename: &str) -> Result<PathBuf, String> {
    let dir = preferred_download_dir();
    std::fs::create_dir_all(&dir).map_err(|error| {
        format!(
            "Failed to create download directory {}: {error}",
            dir.display()
        )
    })?;

    let sanitized = sanitize_download_filename(filename);
    let path = PathBuf::from(&sanitized);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("download");
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");

    for index in 0..10_000 {
        let candidate_name = if index == 0 {
            sanitized.clone()
        } else if extension.is_empty() {
            format!("{stem}-{index}")
        } else {
            format!("{stem}-{index}.{extension}")
        };

        let candidate = dir.join(candidate_name);
        if !candidate.exists() {
            return Ok(candidate);
        }
    }

    Err("Failed to allocate a unique download filename".to_string())
}

fn queue_pairing_code(app: &tauri::AppHandle, code: &str) {
    if let Some(state) = app.try_state::<PendingPairingCode>() {
        if let Ok(mut pending) = state.0.lock() {
            *pending = Some(code.to_string());
        }
    }
    let _ = app.emit("deep-link-pair", code);
}

fn queue_portal_auth(app: &tauri::AppHandle, payload: DesktopPortalAuthPayload) {
    if let Some(state) = app.try_state::<PendingPortalAuth>() {
        if let Ok(mut pending) = state.0.lock() {
            *pending = Some(payload.clone());
        }
    }
    let _ = app.emit("deep-link-auth", payload);
}

fn queue_install_intent(app: &tauri::AppHandle, payload: DesktopInstallIntentPayload) {
    if let Some(state) = app.try_state::<PendingInstallIntent>() {
        if let Ok(mut pending) = state.0.lock() {
            *pending = Some(payload.clone());
        }
    }
    let _ = app.emit("deep-link-install", payload);
}

fn handle_deep_link_url(app: &tauri::AppHandle, url: &str) {
    if let Some(code) = extract_pairing_code(url) {
        focus_main_window(app);
        queue_pairing_code(app, &code);
        return;
    }

    // Desktop sign-in no longer takes a token from a deep link. It runs a PKCE sign-in over a
    // loopback redirect (RFC 8252) in the app (tauri-plugin-ci-auth), so a `cihub://auth?token=`
    // link must not carry a token into the desktop window. Mobile keeps this handling.
    if cfg!(mobile) {
        if let Some(payload) = extract_portal_auth(url) {
            focus_main_window(app);
            queue_portal_auth(app, payload);
            return;
        }
    }

    if let Some(payload) = extract_install_intent(url) {
        focus_main_window(app);
        queue_install_intent(app, payload);
    }
}

fn deep_link_urls_from_payload(payload: &str) -> Vec<String> {
    if let Ok(urls) = serde_json::from_str::<Vec<String>>(payload) {
        return urls;
    }

    let trimmed = payload.trim();
    if trimmed.starts_with('"') {
        if let Ok(url) = serde_json::from_str::<String>(trimmed) {
            return vec![url];
        }
    }

    if !trimmed.is_empty() {
        return vec![trimmed.to_string()];
    }

    Vec::new()
}

fn handle_deep_link_payload(app: &tauri::AppHandle, payload: &str) {
    for url in deep_link_urls_from_payload(payload) {
        handle_deep_link_url(app, &url);
    }
}

fn extract_pairing_code(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("cihub://pair") {
        return None;
    }
    if let Some(query) = trimmed.split('?').nth(1) {
        for param in query.split('&') {
            if let Some(code) = param.strip_prefix("code=") {
                let code = code.trim().to_uppercase();
                if code.len() == 6 && code.chars().all(|c| c.is_ascii_alphanumeric()) {
                    return Some(code);
                }
            }
        }
    }
    if let Some(rest) = trimmed.strip_prefix("cihub://pair/") {
        let code = rest.split('?').next().unwrap_or("").trim().to_uppercase();
        if code.len() == 6 && code.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Some(code);
        }
    }
    None
}

fn extract_portal_auth(url: &str) -> Option<DesktopPortalAuthPayload> {
    let trimmed = url.trim();
    if !trimmed.starts_with("cihub://auth") && !trimmed.starts_with("cihub-dev://auth") {
        return None;
    }

    let query = trimmed.split('?').nth(1)?;
    let mut token = None;
    let mut error = None;

    for param in query.split('&') {
        if let Some(value) = param.strip_prefix("token=") {
            let value = value.trim();
            if !value.is_empty() {
                token = Some(value.to_string());
            }
        } else if let Some(value) = param.strip_prefix("error=") {
            let value = value.trim();
            if !value.is_empty() {
                error = Some(value.to_string());
            }
        }
    }

    if token.is_some() || error.is_some() {
        Some(DesktopPortalAuthPayload { token, error })
    } else {
        None
    }
}

fn is_install_deep_link_prefix(url: &str) -> bool {
    url.starts_with("cihub://install") || url.starts_with("cihub-dev://install")
}

fn parse_install_query_param(query: &str, key: &str) -> Option<String> {
    for param in query.split('&') {
        if let Some(value) = param.strip_prefix(&format!("{key}=")) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn extract_install_intent(url: &str) -> Option<DesktopInstallIntentPayload> {
    let trimmed = url.trim();
    if !is_install_deep_link_prefix(trimmed) {
        return None;
    }

    let without_scheme = trimmed
        .strip_prefix("cihub-dev://install/")
        .or_else(|| trimmed.strip_prefix("cihub://install/"))
        .or_else(|| trimmed.strip_prefix("cihub-dev://install?"))
        .or_else(|| trimmed.strip_prefix("cihub://install?"))?;

    let (path_part, query_part) = match without_scheme.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (without_scheme, trimmed.split('?').nth(1)),
    };

    let app_slug = path_part.split('/').next()?.trim().to_string();
    if app_slug.is_empty() {
        return None;
    }

    let store_id = query_part
        .and_then(|query| parse_install_query_param(query, "storeId"))
        .unwrap_or_else(default_install_store_id);
    let device_id = query_part.and_then(|query| parse_install_query_param(query, "deviceId"));

    Some(DesktopInstallIntentPayload {
        app_slug,
        store_id,
        device_id,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        deep_link_urls_from_payload, extract_install_intent, extract_pairing_code,
        extract_portal_auth, is_plain_launch, launch_mode_from_args, sanitize_download_filename,
        stack_dev_mode_enabled, stack_dev_override_paths, validate_open_path, LaunchMode,
        STACK_DEV_COMPOSE_PATH_ENV, STACK_DEV_ENV, STACK_DEV_ENV_PATH_ENV,
    };
    use std::path::{Path, PathBuf};

    /// The tray's first item starts from this, so a login start that leaves the window in the
    /// tray must read Show Hub, or the first click on it only hides the hidden window.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_login_start_leaves_the_window_in_the_tray() {
        // The test runs on Linux only. A shared import would go unused on macOS and Windows.
        use super::window_shown_at_launch;
        assert!(!window_shown_at_launch(&["--login-start".to_string()]));
        assert!(window_shown_at_launch(&[]));
        assert!(window_shown_at_launch(&[
            "cihub://pair?code=ABC123".to_string()
        ]));
    }

    #[test]
    fn validate_open_path_accepts_existing_dir() {
        let tempdir = tempfile::tempdir().expect("tempdir");
        assert!(validate_open_path(tempdir.path()).is_ok());
    }

    #[test]
    fn validate_open_path_rejects_empty() {
        assert!(validate_open_path(Path::new("")).is_err());
    }

    #[test]
    fn validate_open_path_rejects_relative() {
        assert!(validate_open_path(Path::new("relative/dir")).is_err());
    }

    #[test]
    fn validate_open_path_rejects_missing() {
        let tempdir = tempfile::tempdir().expect("tempdir");
        let missing = tempdir.path().join("does-not-exist");
        assert!(validate_open_path(&missing).is_err());
    }

    #[test]
    fn validate_open_path_rejects_file() {
        let tempdir = tempfile::tempdir().expect("tempdir");
        let file = tempdir.path().join("a-file.txt");
        std::fs::write(&file, b"x").expect("write");
        assert!(validate_open_path(&file).is_err());
    }

    #[test]
    fn extract_pairing_code_from_query_param() {
        assert_eq!(
            extract_pairing_code("cihub://pair?code=abc123"),
            Some("ABC123".to_string())
        );
    }

    #[test]
    fn extract_pairing_code_from_path() {
        assert_eq!(
            extract_pairing_code("cihub://pair/abc123"),
            Some("ABC123".to_string())
        );
    }

    #[test]
    fn extract_portal_auth_token_from_query_param() {
        assert_eq!(
            extract_portal_auth("cihub://auth?token=desktop-token"),
            Some(super::DesktopPortalAuthPayload {
                token: Some("desktop-token".to_string()),
                error: None,
            })
        );
        assert_eq!(
            extract_portal_auth("cihub-dev://auth?token=desktop-token"),
            Some(super::DesktopPortalAuthPayload {
                token: Some("desktop-token".to_string()),
                error: None,
            })
        );
    }

    #[test]
    fn extract_portal_auth_error_from_query_param() {
        assert_eq!(
            extract_portal_auth("cihub://auth?error=callback_error"),
            Some(super::DesktopPortalAuthPayload {
                token: None,
                error: Some("callback_error".to_string()),
            })
        );
    }

    #[test]
    fn ignore_non_auth_deep_links_for_portal_auth() {
        assert_eq!(extract_portal_auth("cihub://pair?code=abc123"), None);
    }

    #[test]
    fn extract_install_intent_from_path() {
        assert_eq!(
            extract_install_intent("cihub://install/immich"),
            Some(super::DesktopInstallIntentPayload {
                app_slug: "immich".to_string(),
                store_id: "ci-marketplace".to_string(),
                device_id: None,
            })
        );
    }

    #[test]
    fn extract_install_intent_from_path_with_query() {
        assert_eq!(
            extract_install_intent("cihub://install/immich?storeId=ci-apps&deviceId=dev-1"),
            Some(super::DesktopInstallIntentPayload {
                app_slug: "immich".to_string(),
                store_id: "ci-apps".to_string(),
                device_id: Some("dev-1".to_string()),
            })
        );
    }

    #[test]
    fn extract_install_intent_dev_scheme() {
        assert_eq!(
            extract_install_intent("cihub-dev://install/plane"),
            Some(super::DesktopInstallIntentPayload {
                app_slug: "plane".to_string(),
                store_id: "ci-marketplace".to_string(),
                device_id: None,
            })
        );
    }

    #[test]
    fn ignore_pairing_for_install_intent() {
        assert_eq!(extract_install_intent("cihub://pair?code=abc123"), None);
    }

    #[test]
    fn sanitize_download_filename_removes_path_separators() {
        assert_eq!(
            sanitize_download_filename("../ci:hub\\logs?.log"),
            "_ci_hub_logs_.log".to_string()
        );
    }

    #[test]
    fn deep_link_urls_from_json_array_payload() {
        assert_eq!(
            deep_link_urls_from_payload(r#"["cihub://pair?code=abc123"]"#),
            vec!["cihub://pair?code=abc123".to_string()]
        );
    }

    #[test]
    fn deep_link_urls_from_plain_url_payload() {
        assert_eq!(
            deep_link_urls_from_payload("cihub://pair?code=abc123"),
            vec!["cihub://pair?code=abc123".to_string()]
        );
    }

    #[test]
    fn plain_launch_has_nothing_to_hand_over() {
        let launch = |args: &[&str]| args.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        assert!(is_plain_launch(&launch(&["/usr/bin/companion-hub"])));
        assert!(is_plain_launch(&launch(&["/usr/bin/companion-hub", ""])));
        assert!(is_plain_launch(&[]));
        assert!(!is_plain_launch(&launch(&[
            "/usr/bin/companion-hub",
            "cihub://pair?code=ABC123"
        ])));
        assert!(!is_plain_launch(&launch(&[
            "/usr/bin/companion-hub",
            "--version"
        ])));
    }

    #[test]
    fn launch_mode_defaults_to_desktop() {
        assert_eq!(launch_mode_from_args(&[]), LaunchMode::Desktop);
    }

    #[test]
    fn launch_mode_switches_to_detached_with_flag() {
        assert_eq!(
            launch_mode_from_args(&["--detached".to_string()]),
            LaunchMode::Detached
        );
    }

    #[test]
    fn stack_dev_mode_disabled_by_default() {
        let original = std::env::var_os(STACK_DEV_ENV);
        unsafe {
            std::env::remove_var(STACK_DEV_ENV);
        }

        assert!(!stack_dev_mode_enabled());

        if let Some(value) = original {
            unsafe {
                std::env::set_var(STACK_DEV_ENV, value);
            }
        }
    }

    #[test]
    fn stack_dev_override_paths_require_existing_files() {
        let original_mode = std::env::var_os(STACK_DEV_ENV);
        let original_compose = std::env::var_os(STACK_DEV_COMPOSE_PATH_ENV);
        let original_env = std::env::var_os(STACK_DEV_ENV_PATH_ENV);
        let tempdir = tempfile::tempdir().expect("tempdir");
        let compose_path = tempdir.path().join("docker-compose.prod.yml");
        let env_path = tempdir.path().join(".env.dev");
        std::fs::write(&compose_path, "services: {}\n").expect("compose");
        std::fs::write(&env_path, "API_PORT=5002\n").expect("env");

        unsafe {
            std::env::set_var(STACK_DEV_ENV, "1");
            std::env::set_var(STACK_DEV_COMPOSE_PATH_ENV, &compose_path);
            std::env::set_var(STACK_DEV_ENV_PATH_ENV, &env_path);
        }

        assert_eq!(
            stack_dev_override_paths().expect("paths"),
            Some((PathBuf::from(&compose_path), PathBuf::from(&env_path)))
        );

        match original_mode {
            Some(value) => unsafe { std::env::set_var(STACK_DEV_ENV, value) },
            None => unsafe { std::env::remove_var(STACK_DEV_ENV) },
        }
        match original_compose {
            Some(value) => unsafe { std::env::set_var(STACK_DEV_COMPOSE_PATH_ENV, value) },
            None => unsafe { std::env::remove_var(STACK_DEV_COMPOSE_PATH_ENV) },
        }
        match original_env {
            Some(value) => unsafe { std::env::set_var(STACK_DEV_ENV_PATH_ENV, value) },
            None => unsafe { std::env::remove_var(STACK_DEV_ENV_PATH_ENV) },
        }
    }

    /// Tauri merges tauri.linux.conf.json into tauri.conf.json as a JSON Merge Patch,
    /// which replaces `app.windows` wholesale. Any setting added to the base window
    /// must be repeated for Linux, where only the window chrome differs.
    #[test]
    fn linux_window_config_matches_base_apart_from_chrome() {
        let base: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");
        let linux: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.linux.conf.json"))
                .expect("tauri.linux.conf.json");

        let mut expected = base["app"]["windows"].clone();
        let main_window = expected[0].as_object_mut().expect("base main window");
        // The macOS titlebar overlay settings do not apply on Linux.
        main_window.remove("titleBarStyle");
        main_window.remove("hiddenTitle");
        // Created undecorated and hidden; setup shows it after restoring geometry.
        main_window.insert("decorations".into(), serde_json::json!(false));
        main_window.insert("visible".into(), serde_json::json!(false));

        assert_eq!(linux["app"]["windows"], expected);
    }
}

fn build_version() -> &'static str {
    option_env!("CI_HUB_BUILD_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

/// Plain-text usage, printed before any GTK/windowing initialization so it
/// works over SSH and in containers. This is the first thing users and coding
/// agents probe on a headless machine — it must never panic.
fn print_cli_help() {
    println!(
        "\
Companion Hub {version} — desktop app + headless launcher for the Companion Intelligence Hub

USAGE:
  companion-hub                   Launch the desktop app (requires a graphical session)
  companion-hub --detached        Start the Hub stack headless (no display needed) and exit
  companion-hub --login-start     Start in the tray without opening the window (used at login)
  companion-hub update [--check]  Install (or just check for) desktop + stack updates
  companion-hub --help | -h       Show this help
  companion-hub --version | -V    Show the version

NO GRAPHICAL SESSION? (SSH, servers, CI, agents)
  The Hub itself runs in Docker and does not need a display.
    companion-hub --detached      one-shot headless start of the Hub stack
    cihub --help                  full CLI: lifecycle, status, logs, pairing,
                                  models, and app management
  `cihub` ships with this package and is also available via `npm install -g ci-hub`.

ENVIRONMENT (developer stack override):
  {stack_dev}=1                  Attach to an externally managed compose stack
  {stack_dev_compose}=<path>     Compose file of that stack
  {stack_dev_env}=<path>         Env file of that stack

Docs: https://github.com/companionintelligence/CI-Hub/blob/main/docs/CLI.md",
        version = build_version(),
        stack_dev = STACK_DEV_ENV,
        stack_dev_compose = STACK_DEV_COMPOSE_PATH_ENV,
        stack_dev_env = STACK_DEV_ENV_PATH_ENV,
    );
}

/// Whether a display server is reachable. Launching the GTK/Tauri UI without
/// one panics deep inside tao ("Failed to initialize gtk backend!"), which
/// reads like a crash instead of a usage problem — so we check first and
/// print actionable guidance.
#[cfg(target_os = "linux")]
fn graphical_session_available() -> bool {
    let non_empty = |name: &str| {
        std::env::var_os(name)
            .map(|value| !value.is_empty())
            .unwrap_or(false)
    };
    non_empty("DISPLAY") || non_empty("WAYLAND_DISPLAY")
}

fn main() {
    // Before GTK starts or any thread exists: see linux_process_setup.
    #[cfg(target_os = "linux")]
    linux_process_setup::prepare();
    // Before anything can replace it: see app_binary.
    app_binary::remember_launch_binary();
    // Before anything starts a program: see working_dir.
    #[cfg(windows)]
    working_dir::leave_install_folder();
    let args: Vec<String> = std::env::args().skip(1).collect();

    if args.iter().any(|a| a == "--help" || a == "-h") {
        print_cli_help();
        return;
    }

    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("companion-hub {}", build_version());
        return;
    }

    if args.iter().any(|a| a == "update") {
        let check_only = args.iter().any(|a| a == "--check");
        match updater::run_update_cli(check_only) {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("{}", error);
                std::process::exit(1);
            }
        }
    }

    if args.iter().any(|a| a == "--update-listener") {
        updater::run_update_listener();
        return;
    }

    if launch_mode_from_args(&args) == LaunchMode::Detached {
        match run_detached_mode() {
            Ok(message) => {
                println!("{}", message);
                return;
            }
            Err(error) => {
                eprintln!("{}", error);
                std::process::exit(1);
            }
        }
    }

    #[cfg(target_os = "linux")]
    if !graphical_session_available() {
        eprintln!(
            "\
companion-hub: no graphical session detected (DISPLAY/WAYLAND_DISPLAY are unset).

The desktop UI needs a display, but the Hub itself does not:
  companion-hub --detached      start the Hub stack headless
  cihub --help                  manage the Hub from the terminal
  companion-hub --help          all options

To use the desktop UI, log into a desktop session on this machine."
        );
        std::process::exit(2);
    }

    run();
}
