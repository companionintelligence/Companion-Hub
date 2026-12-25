use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    App, Manager,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_store::StoreExt;

/// The page the tray's Help opens: where to get help, on the docs site. The Hub's own menu opens the
/// same one (`lib/docs-links.ts` in the frontend, whose test fails when the two differ).
const GETTING_HELP_URL: &str = "https://docs.ci.computer/docs/troubleshooting/getting-help";

/// Shown before Clear Tunnel Token runs. It stops the Hub and installed apps
/// and removes only the tunnel token — it is not a factory reset.
pub(crate) const CLEAR_TUNNEL_TOKEN_CONFIRM: &str =
    "This stops the Hub and installed apps and removes only the tunnel token.";

pub(crate) fn clear_tunnel_token_result(problems: &[String]) -> String {
    if problems.is_empty() {
        "Stopped the Hub and installed apps, and removed the tunnel token.".to_string()
    } else {
        format!(
            "Clear tunnel token stopped partway.\n{}",
            problems.join("\n")
        )
    }
}

/// Tray Stop Hub: the Hub, then the apps it runs. A Hub that didn't stop keeps running, so its
/// apps are left running too. The error then comes back for the tray to show. A failed `down`
/// can still have taken the Hub down (it removes the networks last), so the apps go down with it.
/// Before, the error only reached the log and Stop Hub seemed to do nothing (Companion-Hub#2536).
pub(crate) fn stop_hub_then_apps(
    stop_hub: impl FnOnce() -> Result<String, String>,
    hub_still_up: impl FnOnce() -> bool,
    stop_apps: impl FnOnce() -> Result<Option<String>, String>,
    log: impl Fn(&str),
) -> Result<(), String> {
    match stop_hub() {
        Ok(message) => log(&message),
        Err(error) => {
            log(&format!("Tray stop request failed: {error}"));
            if hub_still_up() {
                return Err(error);
            }
            log("The Hub is down after the failed stop, so its apps are stopped too.");
        }
    }
    match stop_apps() {
        Ok(Some(summary)) => log(&summary),
        Ok(None) => {}
        Err(error) => log(&format!("Managed app containers cleanup failed: {error}")),
    }
    Ok(())
}

/// What saving the window geometry reads from the window, so a test can stand in for one.
pub(crate) trait GeometrySource {
    fn is_maximized(&self) -> bool;
    fn is_minimized(&self) -> bool;
    fn outer_position(&self) -> Option<tauri::PhysicalPosition<i32>>;
    fn inner_size(&self) -> Option<tauri::PhysicalSize<u32>>;
}

impl<R: tauri::Runtime> GeometrySource for tauri::WebviewWindow<R> {
    fn is_maximized(&self) -> bool {
        tauri::WebviewWindow::is_maximized(self).unwrap_or(false)
    }

    fn is_minimized(&self) -> bool {
        tauri::WebviewWindow::is_minimized(self).unwrap_or(false)
    }

    fn outer_position(&self) -> Option<tauri::PhysicalPosition<i32>> {
        tauri::WebviewWindow::outer_position(self).ok()
    }

    fn inner_size(&self) -> Option<tauri::PhysicalSize<u32>> {
        tauri::WebviewWindow::inner_size(self).ok()
    }
}

pub(crate) struct SavedGeometry {
    pub position: Option<tauri::PhysicalPosition<i32>>,
    pub size: Option<tauri::PhysicalSize<u32>>,
}

/// The position and size the next launch restores, or `None` for a maximized or minimized window.
///
/// The size is the inner one, because the restore in `main.rs` passes it to `set_size`, which sets
/// the inner size. The outer size also counts the invisible resize borders Windows keeps around the
/// undecorated window, so saving it made the window bigger on every launch (Companion-Hub#1932).
pub(crate) fn window_geometry_to_save(window: &impl GeometrySource) -> Option<SavedGeometry> {
    // A maximized window would bake the full screen size into the store, and a minimized one
    // reports Windows' parking spot (-32000, -32000) with an empty client area, which would open
    // the next launch off screen. Keep the last normal geometry instead.
    if window.is_maximized() || window.is_minimized() {
        return None;
    }
    Some(SavedGeometry {
        position: window.outer_position(),
        size: window.inner_size(),
    })
}

pub(crate) fn save_window_geometry(app_handle: &tauri::AppHandle) {
    if let Some(win) = app_handle.get_webview_window("main") {
        let Some(geometry) = window_geometry_to_save(&win) else {
            return;
        };
        if let Ok(store) = app_handle.store("settings.json") {
            if let Some(pos) = geometry.position {
                store.set("window_x", serde_json::json!(pos.x));
                store.set("window_y", serde_json::json!(pos.y));
            }
            if let Some(size) = geometry.size {
                store.set("window_width", serde_json::json!(size.width));
                store.set("window_height", serde_json::json!(size.height));
            }
            let _ = store.save();
        }
    }
}

/// The tray's first item reads **Hide Hub** while the main window shows and **Show Hub** while it
/// is in the tray.
pub(crate) fn show_hide_label(shown: bool) -> &'static str {
    if shown {
        "Hide Hub"
    } else {
        "Show Hub"
    }
}

/// Whether the main window shows. `create_tray` sets where it starts. After that only the main
/// thread changes it: the tray menu, the window's close button and `note_main_window_shown`, which
/// queues its update there.
static MAIN_WINDOW_SHOWN: AtomicBool = AtomicBool::new(false);

/// The tray's first item. It lives in app state so that whatever shows the window outside the
/// tray (opening the app again, a deep link) can keep the label in step. Otherwise the item kept
/// reading **Show Hub** over a window that was back and hiding it took two clicks
/// (Companion-Hub#2537).
struct ShowHideItem(MenuItem<tauri::Wry>);

fn main_window_shown() -> bool {
    MAIN_WINDOW_SHOWN.load(Ordering::SeqCst)
}

fn set_main_window_shown(app: &tauri::AppHandle, shown: bool) {
    MAIN_WINDOW_SHOWN.store(shown, Ordering::SeqCst);
    if let Some(show_hide) = app.try_state::<ShowHideItem>() {
        let _ = show_hide.0.set_text(show_hide_label(shown));
    }
}

/// Records that the main window was shown from outside the tray, so the tray offers to hide it.
///
/// The update runs on the main thread, queued behind the window's own show request. A second launch
/// on Linux calls this from the single-instance D-Bus thread. Setting the label there would hold
/// that thread until the main thread is free. A close or tray click handled in between could also
/// leave the flag saying hidden under a window that then shows.
pub(crate) fn note_main_window_shown(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || set_main_window_shown(&handle, true));
}

fn describe_hub_status(status: &crate::hub_manager::HubStatus) -> String {
    match status {
        crate::hub_manager::HubStatus::DockerNotAvailable => "docker not available".to_string(),
        crate::hub_manager::HubStatus::Stopped => "stopped".to_string(),
        crate::hub_manager::HubStatus::Starting => "starting".to_string(),
        crate::hub_manager::HubStatus::Running => "running".to_string(),
        crate::hub_manager::HubStatus::Error { message } => format!("error: {}", message),
    }
}

/// What the watchdog logs when it leaves a Hub running whose API port doesn't answer its checks.
/// The Hub reads Running when Docker's health check passes or when the API answers on 127.0.0.1,
/// so the message doesn't claim either one.
fn running_but_unreachable_message(api_port: u16, consecutive_failures: u32) -> String {
    format!(
        "Hub API port {api_port} hasn't answered the tray's health check for {consecutive_failures} checks in a row, \
         but the Hub reads Running, so the watchdog leaves it running. It restarts ci-hub if the port still hasn't \
         answered {} minutes after the first of these checks.",
        crate::hub_manager::HUB_WATCHDOG_RUNNING_UNREACHABLE_SECS / 60
    )
}

/// What the watchdog logs when it restarts a Hub it has left running for
/// [`crate::hub_manager::HUB_WATCHDOG_RUNNING_UNREACHABLE_SECS`].
fn running_but_unreachable_restart_message(
    api_port: u16,
    consecutive_failures: u32,
    unreachable_secs: u64,
) -> String {
    format!(
        "Hub API port {api_port} still hasn't answered the tray's health check {} minutes after the first of \
         {consecutive_failures} failed checks in a row with the Hub reading Running. Restarting ci-hub only, so its \
         ports are set up again.",
        unreachable_secs / 60
    )
}

fn stack_dev_mode_enabled() -> bool {
    std::env::var("CI_HUB_STACK_DEV")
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

async fn hub_health_ok(client: &reqwest::Client, base_url: &str) -> bool {
    for endpoint in ["/api/health/live", "/api/health"] {
        if client
            .get(format!("{base_url}{endpoint}"))
            .send()
            .await
            .map(|response| response.status().is_success())
            .unwrap_or(false)
        {
            return true;
        }
    }

    false
}

/// `window_shown` says whether setup showed the main window: a login start leaves it in the tray.
pub fn create_tray(app: &App, window_shown: bool) -> Result<(), Box<dyn std::error::Error>> {
    let show_hide = MenuItem::with_id(
        app,
        "show_hide",
        show_hide_label(window_shown),
        true,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let start_hub = MenuItem::with_id(app, "start_hub", "Start Hub", true, None::<&str>)?;
    let stop_hub = MenuItem::with_id(app, "stop_hub", "Stop Hub", false, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let open_portal =
        MenuItem::with_id(app, "open_portal", "Account Management", true, None::<&str>)?;
    let view_logs = MenuItem::with_id(app, "view_logs", "View Logs", true, None::<&str>)?;
    let help = MenuItem::with_id(app, "help", "Help", true, None::<&str>)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let reset_hub = MenuItem::with_id(
        app,
        "reset_hub",
        "Clear Tunnel Token (not full reset)",
        true,
        None::<&str>,
    )?;
    let sep4 = PredefinedMenuItem::separator(app)?;
    let status = MenuItem::with_id(app, "status", "Status: Checking…", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show_hide,
            &sep1,
            &start_hub,
            &stop_hub,
            &sep2,
            &open_portal,
            &view_logs,
            &help,
            &sep3,
            &reset_hub,
            &sep4,
            &status,
            &quit,
        ],
    )?;

    // A second launch during setup queues its update behind setup, so it lands on this item.
    MAIN_WINDOW_SHOWN.store(window_shown, Ordering::SeqCst);
    app.manage(ShowHideItem(show_hide));

    // Keep refs for background updates
    let status_item = Arc::new(status);
    let start_item = Arc::new(start_hub);
    let stop_item = Arc::new(stop_hub);

    // Register close-requested handler to hide instead of quit
    if let Some(window) = app.get_webview_window("main") {
        let app_handle = app.handle().clone();
        window.on_window_event(move |event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if let Some(win) = app_handle.get_webview_window("main") {
                    save_window_geometry(&app_handle);
                    let _ = win.hide();
                    set_main_window_shown(&app_handle, false);
                }
            }
        });
    }

    // Load the tray icon defensively: prefer the packaged file, fall back to the
    // embedded bytes, and if both fail (corrupt asset / unusual packaging) build
    // the tray without an icon instead of panicking. A missing tray icon must
    // never abort startup. The image is the small Hub mark (packages/frontend/hub-brand),
    // not icon.png: macOS draws a template icon from its alpha channel alone, and the full
    // mark's thin gaps close up at menu-bar size and leave a solid disc.
    let tray_icon = Image::from_path("icons/tray.png")
        .or_else(|_| Image::from_bytes(include_bytes!("../icons/tray.png")))
        .map_err(|error| log::warn!("Tray icon unavailable, continuing without one: {error}"))
        .ok();

    let mut tray_builder = TrayIconBuilder::new();
    if let Some(icon) = tray_icon {
        tray_builder = tray_builder.icon(icon).icon_as_template(true);
    }
    let _tray = tray_builder
        .menu(&menu)
        .tooltip("Companion Hub")
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "show_hide" => {
                if let Some(window) = app.get_webview_window("main") {
                    if main_window_shown() {
                        let _ = window.hide();
                        set_main_window_shown(app, false);
                    } else {
                        let _ = window.show();
                        let _ = window.set_focus();
                        set_main_window_shown(app, true);
                    }
                }
            }
            "start_hub" => {
                let paths = app.state::<crate::hub_manager::HubPaths>();
                let compose = paths.compose_path.clone();
                let env = paths.env_path.clone();
                let data = paths.data_dir.clone();
                let _ = crate::hub_manager::append_desktop_log_for(
                    &data,
                    "tray.start",
                    "Start Hub requested from the tray menu.",
                );
                let data_for_log = data.clone();
                tauri::async_runtime::spawn(async move {
                    match tokio::task::spawn_blocking(move || {
                        crate::hub_manager::start_hub(&compose, &env, &data)
                    })
                    .await
                    {
                        Ok(Ok(message)) => {
                            let _ = crate::hub_manager::append_desktop_log_for(
                                &data_for_log,
                                "tray.start",
                                &message,
                            );
                        }
                        Ok(Err(error)) => {
                            let _ = crate::hub_manager::append_desktop_log_for(
                                &data_for_log,
                                "tray.start",
                                &format!("Tray start request failed: {}", error),
                            );
                        }
                        Err(join_err) => {
                            let msg = if join_err.is_panic() {
                                format!("start_hub task panicked: {}", join_err)
                            } else {
                                format!("start_hub task was cancelled: {}", join_err)
                            };
                            let _ = crate::hub_manager::append_desktop_log_for(
                                &data_for_log,
                                "tray.start",
                                &msg,
                            );
                        }
                    }
                });
            }
            "stop_hub" => {
                let paths = app.state::<crate::hub_manager::HubPaths>();
                let compose = paths.compose_path.clone();
                let env = paths.env_path.clone();
                let data = paths.data_dir.clone();
                let _ = crate::hub_manager::append_desktop_log_for(
                    &data,
                    "tray.stop",
                    "Stop Hub requested from the tray menu.",
                );
                let app_handle = app.clone();
                // `docker compose down` and `docker stop` block, for as long as the containers
                // take to go down, so they run off the async runtime's workers.
                tauri::async_runtime::spawn_blocking(move || {
                    let log = |message: &str| {
                        let _ = crate::hub_manager::append_desktop_log_for(
                            &data,
                            "tray.stop",
                            message,
                        );
                    };
                    if let Err(error) = stop_hub_then_apps(
                        || crate::hub_manager::stop_hub(&compose, &env),
                        crate::hub_manager::hub_may_still_be_up,
                        || crate::hub_manager::stop_managed_app_containers(&data),
                        log,
                    ) {
                        app_handle
                            .dialog()
                            .message(error)
                            .title("Couldn't stop the Hub")
                            .kind(MessageDialogKind::Error)
                            .show(|_| {});
                    }
                });
            }
            "reset_hub" => {
                let paths = app.state::<crate::hub_manager::HubPaths>();
                let compose = paths.compose_path.clone();
                let env = paths.env_path.clone();
                let data = paths.data_dir.clone();
                let app_handle = app.clone();
                app.dialog()
                    .message(CLEAR_TUNNEL_TOKEN_CONFIRM)
                    .title("Clear Tunnel Token?")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "Clear Tunnel Token".to_string(),
                        "Cancel".to_string(),
                    ))
                    .show(move |confirmed| {
                        if !confirmed {
                            return;
                        }
                        let _ = crate::hub_manager::append_desktop_log_for(
                            &data,
                            "tray.reset",
                            "Clear tunnel token requested from tray — stops containers and removes the local tunnel token only. Use Settings → Factory reset or `cihub reset --yes` for a full wipe.",
                        );
                        let data_for_result = data.clone();
                        let app_for_result = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let mut problems = Vec::new();
                            // 1. Stop the Hub compose project (best-effort — keep going on error).
                            match crate::hub_manager::stop_hub(&compose, &env) {
                                Ok(message) => {
                                    let _ = crate::hub_manager::append_desktop_log_for(
                                        &data,
                                        "tray.reset",
                                        &message,
                                    );
                                }
                                Err(error) => {
                                    let _ = crate::hub_manager::append_desktop_log_for(
                                        &data,
                                        "tray.reset",
                                        &format!("stop_hub during reset failed: {}", error),
                                    );
                                    problems.push(format!("Could not stop the Hub: {error}"));
                                }
                            }

                            // 2. Stop any managed app containers (best-effort).
                            match crate::hub_manager::stop_managed_app_containers(&data) {
                                Ok(Some(summary)) => {
                                    let _ = crate::hub_manager::append_desktop_log_for(
                                        &data,
                                        "tray.reset",
                                        &summary,
                                    );
                                }
                                Ok(None) => {}
                                Err(error) => {
                                    let _ = crate::hub_manager::append_desktop_log_for(
                                        &data,
                                        "tray.reset",
                                        &format!(
                                            "Managed app containers cleanup failed: {}",
                                            error
                                        ),
                                    );
                                    problems
                                        .push(format!("Could not stop installed apps: {error}"));
                                }
                            }

                            // 3. Clear the Cloudflare tunnel token from disk. Local-only;
                            // server-side tunnel invalidation requires a Portal call that is
                            // not wired here yet — tracked in issue #453.
                            match crate::hub_manager::clear_tunnel_token(&data) {
                                Ok(message) => {
                                    let _ = crate::hub_manager::append_desktop_log_for(
                                        &data,
                                        "tray.reset",
                                        &message,
                                    );
                                }
                                Err(error) => {
                                    let _ = crate::hub_manager::append_desktop_log_for(
                                        &data,
                                        "tray.reset",
                                        &format!("Tunnel token cleanup failed: {}", error),
                                    );
                                    problems.push(format!(
                                        "Could not remove the tunnel token: {error}"
                                    ));
                                }
                            }

                            let summary = clear_tunnel_token_result(&problems);
                            let _ = crate::hub_manager::append_desktop_log_for(
                                &data_for_result,
                                "tray.reset",
                                &summary,
                            );
                            let kind = if problems.is_empty() {
                                MessageDialogKind::Info
                            } else {
                                MessageDialogKind::Error
                            };
                            app_for_result
                                .dialog()
                                .message(summary)
                                .title("Clear Tunnel Token")
                                .kind(kind)
                                .show(|_| {});
                        });
                    });
            }
            "open_portal" => {
                // The CI_CLOUD_URL the running stack was started with, so an override opens here
                // only once a launch has applied it (and in stack-dev, the stack-dev env file).
                let paths = app.state::<crate::hub_manager::HubPaths>();
                let portal_url = crate::hub_manager::portal_url_from_env_file(&paths.env_path);
                let _ = app.opener().open_url(portal_url, None::<&str>);
            }
            "view_logs" => {
                if let Err(error) = crate::open_logs_folder(app) {
                    app.dialog()
                        .message(error)
                        .title("Couldn't open logs")
                        .kind(MessageDialogKind::Error)
                        .show(|_| {});
                }
            }
            "help" => {
                let _ = app.opener().open_url(GETTING_HELP_URL, None::<&str>);
            }
            "quit" => {
                save_window_geometry(app);
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;

    // Build reusable HTTP client for health checks
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(5))
        .build()?;

    // Spawn background health-check loop
    let status_ref = Arc::clone(&status_item);
    let start_ref = Arc::clone(&start_item);
    let stop_ref = Arc::clone(&stop_item);
    let stack_dev_mode = stack_dev_mode_enabled();
    let env_path_for_health = if stack_dev_mode {
        non_empty_path_env("CI_HUB_STACK_DEV_ENV_PATH")
            .unwrap_or_else(crate::hub_manager::hub_env_path)
    } else {
        crate::hub_manager::hub_env_path()
    };
    let data_dir_for_watchdog = crate::hub_manager::get_hub_data_dir();
    let compose_path_for_watchdog = if stack_dev_mode {
        non_empty_path_env("CI_HUB_STACK_DEV_COMPOSE_PATH")
            .unwrap_or_else(|| data_dir_for_watchdog.join(crate::hub_manager::HUB_COMPOSE_FILENAME))
    } else {
        data_dir_for_watchdog.join(crate::hub_manager::HUB_COMPOSE_FILENAME)
    };
    tauri::async_runtime::spawn(async move {
        let mut last_ok: Option<bool> = None;
        let mut failures = crate::hub_manager::HubWatchdogFailures::default();
        let mut last_watchdog_start: Option<std::time::Instant> = None;
        loop {
            let api_port = crate::port_manager::read_api_port(&env_path_for_health);
            // Try resolved port first, then local source-dev port
            let ok = hub_health_ok(&client, &format!("http://localhost:{}", api_port)).await
                || hub_health_ok(&client, "http://localhost:5004").await;

            if last_ok != Some(ok) {
                let transition = match last_ok {
                    Some(previous) => format!(
                        "Hub connectivity changed: {} -> {} (api port {}).",
                        if previous {
                            "connected"
                        } else {
                            "disconnected"
                        },
                        if ok { "connected" } else { "disconnected" },
                        api_port
                    ),
                    None => format!(
                        "Initial hub connectivity status: {} (api port {}).",
                        if ok { "connected" } else { "disconnected" },
                        api_port
                    ),
                };
                let _ = crate::hub_manager::append_desktop_log("tray.health", &transition);
                if !ok {
                    let status = crate::hub_manager::get_hub_status();
                    let _ = crate::hub_manager::append_desktop_log(
                        "tray.health",
                        &format!(
                            "Hub status snapshot while disconnected: {}",
                            describe_hub_status(&status)
                        ),
                    );
                }
                last_ok = Some(ok);
            }

            if ok {
                failures.record_success();
                let _ = status_ref.set_text("Status: Connected ✓");
                let _ = start_ref.set_enabled(false);
                let _ = stop_ref.set_enabled(true);
            } else {
                let checked_at = std::time::Instant::now();
                let cooldown_secs = last_watchdog_start.map(|t| t.elapsed().as_secs());
                let compose_ready = compose_path_for_watchdog.is_file();
                let hub_status = crate::hub_manager::get_hub_status();
                // Counted apart for Running and for anything else, so a Hub that leaves Running
                // gets the whole grace before a restart or a start. A Running stretch is timed too.
                let consecutive_failures = failures.record_failure(&hub_status, checked_at);
                let running_unreachable_secs = failures.running_unreachable_secs(checked_at);
                let api_container_up = matches!(
                    hub_status,
                    crate::hub_manager::HubStatus::Running
                        | crate::hub_manager::HubStatus::Starting
                );
                // The decision reads the container only through `hub_status`. A missing
                // container reads Stopped, which routes to the start path. One Docker finds
                // healthy reads Running and is left running for up to ten minutes.
                // A sticky start failure holds the watchdog until its automatic retry is due. The
                // retry fires only while the Hub is down, so it never restarts a container that
                // came up on its own.
                let start_failed = crate::hub_manager::is_start_failed(&data_dir_for_watchdog);
                let retry_due = start_failed
                    && !api_container_up
                    && crate::hub_manager::automatic_retry_due(
                        &data_dir_for_watchdog,
                        crate::hub_manager::now_ms(),
                    );
                let action = if !compose_ready {
                    // Desktop initialize copies compose into the data dir; don't race it.
                    crate::hub_manager::HubWatchdogAction::None
                } else {
                    crate::hub_manager::decide_hub_watchdog_action(
                        consecutive_failures,
                        running_unreachable_secs,
                        cooldown_secs,
                        stack_dev_mode
                            || crate::hub_manager::is_user_stopped(&data_dir_for_watchdog),
                        start_failed && !retry_due,
                        &hub_status,
                        crate::hub_manager::is_docker_available(),
                        crate::hub_manager::hub_stack_busy(),
                    )
                };
                // A start or a restart makes the counts start over here.
                let log_action = failures.record_action(action);
                match action {
                    crate::hub_manager::HubWatchdogAction::None => {}
                    // Once per stretch of checks that read Running.
                    crate::hub_manager::HubWatchdogAction::LeaveRunningHubAlone => {
                        if log_action {
                            let _ = crate::hub_manager::append_desktop_log(
                                "tray.watchdog",
                                &running_but_unreachable_message(api_port, consecutive_failures),
                            );
                        }
                    }
                    crate::hub_manager::HubWatchdogAction::StartHub => {
                        let message = if retry_due {
                            format!(
                                "Automatic retry {} of {} after a failed start — starting hub.",
                                crate::hub_manager::start_retry_state(&data_dir_for_watchdog)
                                    .failures,
                                crate::hub_manager::MAX_AUTOMATIC_RETRIES
                            )
                        } else {
                            format!(
                                "Hub API unreachable for {} consecutive checks — auto-starting hub.",
                                consecutive_failures
                            )
                        };
                        let _ = crate::hub_manager::append_desktop_log("tray.watchdog", &message);
                        last_watchdog_start = Some(std::time::Instant::now());
                        let compose = compose_path_for_watchdog.clone();
                        let env = env_path_for_health.clone();
                        let data = data_dir_for_watchdog.clone();
                        tauri::async_runtime::spawn(async move {
                            match tokio::task::spawn_blocking(move || {
                                crate::hub_manager::start_hub_automatic(&compose, &env, &data)
                            })
                            .await
                            {
                                Ok(Ok(summary)) => {
                                    let _ = crate::hub_manager::append_desktop_log(
                                        "tray.watchdog",
                                        &format!("Watchdog start_hub succeeded: {summary}"),
                                    );
                                }
                                Ok(Err(err)) => {
                                    let _ = crate::hub_manager::append_desktop_log(
                                        "tray.watchdog",
                                        &format!("Watchdog start_hub failed: {err}"),
                                    );
                                }
                                Err(join_err) => {
                                    let _ = crate::hub_manager::append_desktop_log(
                                        "tray.watchdog",
                                        &format!("Watchdog start_hub task panicked: {join_err}"),
                                    );
                                }
                            }
                        });
                    }
                    crate::hub_manager::HubWatchdogAction::RestartWedgedContainer
                    | crate::hub_manager::HubWatchdogAction::RestartUnreachableRunningHub => {
                        let message = if matches!(
                            action,
                            crate::hub_manager::HubWatchdogAction::RestartUnreachableRunningHub
                        ) {
                            running_but_unreachable_restart_message(
                                api_port,
                                consecutive_failures,
                                running_unreachable_secs,
                            )
                        } else {
                            format!(
                                "Hub API unreachable for {} consecutive checks while container is up — restarting ci-hub only.",
                                consecutive_failures
                            )
                        };
                        let _ = crate::hub_manager::append_desktop_log("tray.watchdog", &message);
                        last_watchdog_start = Some(std::time::Instant::now());
                        tauri::async_runtime::spawn(async move {
                            match tokio::task::spawn_blocking(
                                crate::hub_manager::restart_wedged_hub_container,
                            )
                            .await
                            {
                                Ok(Ok(summary)) => {
                                    let _ = crate::hub_manager::append_desktop_log(
                                        "tray.watchdog",
                                        &format!("Watchdog container restart succeeded: {summary}"),
                                    );
                                }
                                Ok(Err(err)) => {
                                    let _ = crate::hub_manager::append_desktop_log(
                                        "tray.watchdog",
                                        &format!("Watchdog container restart failed: {err}"),
                                    );
                                }
                                Err(join_err) => {
                                    let _ = crate::hub_manager::append_desktop_log(
                                        "tray.watchdog",
                                        &format!(
                                            "Watchdog container restart task panicked: {join_err}"
                                        ),
                                    );
                                }
                            }
                        });
                    }
                }
                let _ = status_ref.set_text("Status: Disconnected ✗");
                let _ = start_ref.set_enabled(true);
                let _ = stop_ref.set_enabled(false);
            }

            tokio::time::sleep(std::time::Duration::from_secs(
                crate::hub_manager::HUB_WATCHDOG_CHECK_INTERVAL_SECS,
            ))
            .await;
        }
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        clear_tunnel_token_result, stop_hub_then_apps, window_geometry_to_save, GeometrySource,
        CLEAR_TUNNEL_TOKEN_CONFIRM,
    };
    use std::cell::RefCell;
    use tauri::{PhysicalPosition, PhysicalSize};

    /// The main window as Windows lays it out at 125% scaling. Decorations are off, but tao keeps
    /// invisible resize borders around the window, 9 + 9 px across and 9 + 1 px down. The outer
    /// size counts them and the inner size does not.
    struct WindowsMainWindow {
        position: PhysicalPosition<i32>,
        outer: PhysicalSize<u32>,
    }

    impl WindowsMainWindow {
        const BORDERS: PhysicalSize<u32> = PhysicalSize {
            width: 18,
            height: 10,
        };

        /// The window a launch opens. The restore in `main.rs` hands the saved position to
        /// `set_position`, which places the outer frame, and the saved size to `set_size`, which
        /// sets the inner size.
        fn opened_with(position: PhysicalPosition<i32>, size: PhysicalSize<u32>) -> Self {
            Self {
                position,
                outer: PhysicalSize::new(
                    size.width + Self::BORDERS.width,
                    size.height + Self::BORDERS.height,
                ),
            }
        }

        /// The size the user sees, since the borders are invisible.
        fn visible_size(&self) -> PhysicalSize<u32> {
            PhysicalSize::new(
                self.outer.width - Self::BORDERS.width,
                self.outer.height - Self::BORDERS.height,
            )
        }
    }

    impl GeometrySource for WindowsMainWindow {
        fn is_maximized(&self) -> bool {
            false
        }

        fn is_minimized(&self) -> bool {
            false
        }

        fn outer_position(&self) -> Option<PhysicalPosition<i32>> {
            Some(self.position)
        }

        fn inner_size(&self) -> Option<PhysicalSize<u32>> {
            Some(self.visible_size())
        }
    }

    /// A minimized window as Windows reports it: parked at (-32000, -32000) with no client area.
    struct MinimizedWindow;

    impl GeometrySource for MinimizedWindow {
        fn is_maximized(&self) -> bool {
            false
        }

        fn is_minimized(&self) -> bool {
            true
        }

        fn outer_position(&self) -> Option<PhysicalPosition<i32>> {
            Some(PhysicalPosition::new(-32000, -32000))
        }

        fn inner_size(&self) -> Option<PhysicalSize<u32>> {
            Some(PhysicalSize::new(0, 0))
        }
    }

    /// Quit from the tray while the window is minimized must not save the parking spot, or the next
    /// launch opens the window off screen.
    #[test]
    fn a_minimized_window_keeps_the_geometry_saved_before() {
        assert!(window_geometry_to_save(&MinimizedWindow).is_none());
    }

    /// The window grew by its invisible borders on every launch: 960×700, then 978×710, then
    /// 996×720 (Companion-Hub#1932).
    #[test]
    fn the_window_reopens_at_the_size_and_place_it_was_closed_at() {
        let place = PhysicalPosition::new(240, 120);
        let size = PhysicalSize::new(960, 700);
        let mut window = WindowsMainWindow::opened_with(place, size);

        for launch in 1..=3 {
            let saved = window_geometry_to_save(&window).expect("the window is not maximized");
            window = WindowsMainWindow::opened_with(
                saved.position.expect("a position"),
                saved.size.expect("a size"),
            );
            assert_eq!(window.visible_size(), size, "size after launch {launch}");
            assert_eq!(window.position, place, "place after launch {launch}");
        }
    }

    /// With a Compose too old for the stack file, Stop Hub failed and then stopped every app while
    /// the Hub kept running. It said nothing.
    #[test]
    fn a_hub_that_did_not_stop_keeps_its_apps_and_reports_why() {
        let log = RefCell::new(Vec::new());
        let apps_stopped = RefCell::new(false);

        let result = stop_hub_then_apps(
            || Err("Companion Hub needs Docker Compose 2.33 or newer.".to_string()),
            || true,
            || {
                *apps_stopped.borrow_mut() = true;
                Ok(Some("Stopped 8 running app container(s).".to_string()))
            },
            |line| log.borrow_mut().push(line.to_string()),
        );

        assert_eq!(
            result,
            Err("Companion Hub needs Docker Compose 2.33 or newer.".to_string())
        );
        assert!(!*apps_stopped.borrow(), "the apps were stopped");
        assert_eq!(
            *log.borrow(),
            ["Tray stop request failed: Companion Hub needs Docker Compose 2.33 or newer."]
        );
    }

    #[test]
    fn a_hub_that_stopped_takes_its_apps_with_it() {
        let log = RefCell::new(Vec::new());

        let result = stop_hub_then_apps(
            || Ok("Hub stopped".to_string()),
            || panic!("a stop that works doesn't ask whether the Hub is up"),
            || Ok(Some("Stopped 8 running app container(s).".to_string())),
            |line| log.borrow_mut().push(line.to_string()),
        );

        assert_eq!(result, Ok(()));
        assert_eq!(
            *log.borrow(),
            ["Hub stopped", "Stopped 8 running app container(s)."]
        );
    }

    /// `down` removes the containers before the networks, so it can fail on a network an app still
    /// holds after the Hub is gone. The apps go down with the Hub then.
    #[test]
    fn a_failed_stop_that_took_the_hub_down_takes_its_apps_with_it() {
        const DOWN_FAILED: &str =
            "docker compose down failed. network ci-hub_network has active endpoints";
        let log = RefCell::new(Vec::new());

        let result = stop_hub_then_apps(
            || Err(DOWN_FAILED.to_string()),
            || false,
            || Ok(Some("Stopped 2 running app container(s).".to_string())),
            |line| log.borrow_mut().push(line.to_string()),
        );

        assert_eq!(result, Ok(()));
        assert_eq!(
            *log.borrow(),
            [
                format!("Tray stop request failed: {DOWN_FAILED}").as_str(),
                "The Hub is down after the failed stop, so its apps are stopped too.",
                "Stopped 2 running app container(s).",
            ]
        );
    }

    #[test]
    fn confirm_says_clear_tunnel_token_stops_apps_and_removes_only_the_token() {
        assert!(CLEAR_TUNNEL_TOKEN_CONFIRM.contains("stops the Hub and installed apps"));
        assert!(CLEAR_TUNNEL_TOKEN_CONFIRM.contains("removes only the tunnel token"));
    }

    #[test]
    fn clear_tunnel_token_result_says_when_it_finished() {
        let message = clear_tunnel_token_result(&[]);
        assert!(message.contains("Stopped the Hub and installed apps"));
        assert!(message.contains("removed the tunnel token"));
    }

    #[test]
    fn clear_tunnel_token_result_reports_a_partial_stop() {
        let message =
            clear_tunnel_token_result(&["Could not stop the Hub: docker down".to_string()]);
        assert!(message.contains("stopped partway"));
        assert!(message.contains("Could not stop the Hub: docker down"));
    }
}
