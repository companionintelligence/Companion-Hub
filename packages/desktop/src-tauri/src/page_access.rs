//! Which page may use the desktop app's own commands and its keychain.
//!
//! The capabilities list what each kind of page may call: `capabilities/bootstrap.json` for the
//! bundled startup page, `capabilities/hub-pages.json` for the Hub's pages on loopback. What a
//! capability cannot say is which port the Hub is on, because that is picked when the Hub starts and
//! written to the env file. Every other loopback port may be an installed app. So each call from a
//! page that is not bundled is checked here once more, against the port in use now.

use tauri::ipc::Invoke;
use tauri::plugin::Plugin;
use tauri::utils::acl::ExecutionContext;
use tauri::webview::PageLoadPayload;
use tauri::{AppHandle, Manager, RunEvent, Runtime, Url, Webview, Window};

use crate::desktop_sign_in_wait::shows_this_machines_hub;
use crate::{hub_manager, port_manager};

/// What a page gets back when it is not this computer's Hub.
const NOT_THIS_HUB: &str = "Only this computer's own Hub page can use the desktop app's commands.";

/// Under `tauri dev`, `build.devUrl` (Vite, or the stack's own Hub under `dev:desktop`) counts as a
/// local page, which `hub-pages.json` leaves out. A bundled app never adds this.
pub(crate) fn allow_dev_server_page<R: Runtime>(manager: &impl Manager<R>) -> tauri::Result<()> {
    manager.add_capability(dev_server_capability())
}

/// `hub-pages.json` for a local page instead of a remote one.
fn dev_server_capability() -> String {
    let mut capability: serde_json::Value =
        serde_json::from_str(include_str!("../capabilities/hub-pages.json"))
            .expect("capabilities/hub-pages.json is JSON");
    capability["identifier"] = "hub-pages-dev-server".into();
    capability["local"] = true.into();
    if let Some(fields) = capability.as_object_mut() {
        fields.remove("remote");
    }
    capability.to_string()
}

/// The port this computer's Hub answers on now. A stack-dev Hub keeps its env file elsewhere, which
/// the state knows once setup has run.
pub(crate) fn hub_api_port<R: Runtime>(manager: &impl Manager<R>) -> u16 {
    match manager.try_state::<hub_manager::HubPaths>() {
        Some(paths) => port_manager::read_api_port(&paths.env_path),
        None => port_manager::read_api_port(&hub_manager::hub_env_path()),
    }
}

/// Whether the page that sent this call may have it: a bundled page, or this computer's Hub.
fn is_from_our_page<R: Runtime>(invoke: &Invoke<R>) -> bool {
    // Tauri has matched the page's address to the capabilities already. A match on "local" is the
    // startup page, or the dev server under `tauri dev`.
    let bundled_page = invoke.acl.as_ref().is_some_and(|commands| {
        commands
            .iter()
            .any(|command| matches!(command.context, ExecutionContext::Local))
    });
    if bundled_page {
        return true;
    }

    let webview = invoke.message.webview_ref();
    let api_port = hub_api_port(webview);
    // The window's page, and also the frame the call came from when the browser engine names it:
    // WebView2 gives embedded frames the same scripts as the page around them.
    let sender = invoke.message.headers().get("Origin").map(|origin| {
        origin
            .to_str()
            .ok()
            .and_then(|origin| Url::parse(origin).ok())
    });
    webview
        .url()
        .is_ok_and(|page| shows_this_machines_hub(&page, api_port))
        && sender.is_none_or(|sender| {
            sender.is_some_and(|sender| shows_this_machines_hub(&sender, api_port))
        })
}

/// The app's command handler, behind the check above.
pub(crate) fn only_our_pages<R: Runtime>(
    handler: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if is_from_our_page(&invoke) {
            return handler(invoke);
        }
        invoke.resolver.reject(NOT_THIS_HUB);
        true
    }
}

/// A plugin whose commands are behind the same check. Used for ci-auth, which hands out the session
/// and the Portal refresh token from the keychain. Everything else is passed on as it is.
pub(crate) struct OnlyOurPages<P>(pub(crate) P);

impl<R: Runtime, P: Plugin<R>> Plugin<R> for OnlyOurPages<P> {
    fn name(&self) -> &'static str {
        self.0.name()
    }

    fn initialize(
        &mut self,
        app: &AppHandle<R>,
        config: serde_json::Value,
    ) -> Result<(), Box<dyn std::error::Error>> {
        self.0.initialize(app, config)
    }

    fn initialization_script(&self) -> Option<String> {
        self.0.initialization_script()
    }

    fn window_created(&mut self, window: Window<R>) {
        self.0.window_created(window);
    }

    fn webview_created(&mut self, webview: Webview<R>) {
        self.0.webview_created(webview);
    }

    fn on_navigation(&mut self, webview: &Webview<R>, url: &Url) -> bool {
        self.0.on_navigation(webview, url)
    }

    fn on_page_load(&mut self, webview: &Webview<R>, payload: &PageLoadPayload<'_>) {
        self.0.on_page_load(webview, payload);
    }

    fn on_event(&mut self, app: &AppHandle<R>, event: &RunEvent) {
        self.0.on_event(app, event);
    }

    fn extend_api(&mut self, invoke: Invoke<R>) -> bool {
        if is_from_our_page(&invoke) {
            return self.0.extend_api(invoke);
        }
        invoke.resolver.reject(NOT_THIS_HUB);
        true
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::WebviewWindow;

    use super::*;

    const HUB: &str = "http://127.0.0.1:5012/home";
    const OTHER_APP: &str = "http://127.0.0.1:8400/";
    const STARTUP_PAGE: &str = if cfg!(windows) {
        "http://tauri.localhost/index.html"
    } else {
        "tauri://localhost/index.html"
    };

    /// The app's window with this build's real capabilities, its commands replaced by "ran".
    /// The Hub is on port 5012. `bundled` leaves out what only `tauri dev` adds.
    struct Shell {
        window: WebviewWindow<MockRuntime>,
        _app: tauri::App<MockRuntime>,
        _dir: tempfile::TempDir,
    }

    impl Shell {
        fn new(bundled: bool) -> Self {
            let dir = tempfile::tempdir().expect("tempdir");
            let env_path = dir.path().join(".env");
            std::fs::write(&env_path, "API_PORT=5012\n").expect("write env");

            let ci_auth = tauri::plugin::Builder::<MockRuntime>::new("ci-auth")
                .invoke_handler(|invoke| {
                    invoke.resolver.resolve("ran");
                    true
                })
                .build();
            let mut context = tauri::generate_context!();
            context.config_mut().app.windows.clear();
            context.config_mut().plugins.0.clear();
            if bundled {
                // `cargo test` builds as `tauri dev` does, where `build.devUrl` counts as local.
                context.config_mut().build.dev_url = None;
            }
            let app = mock_builder()
                .plugin(OnlyOurPages(ci_auth))
                .invoke_handler(only_our_pages(|invoke: Invoke<MockRuntime>| {
                    invoke.resolver.resolve("ran");
                    true
                }))
                .build(context)
                .expect("app");
            app.manage(hub_manager::HubPaths {
                data_dir: dir.path().to_path_buf(),
                compose_path: dir.path().join("docker-compose.yml"),
                env_path,
            });
            if !bundled {
                allow_dev_server_page(&app).expect("dev capability");
            }
            let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
                .build()
                .expect("window");
            Self {
                window,
                _app: app,
                _dir: dir,
            }
        }

        /// Call `cmd` from `page`. `frame` is the address the engine gives as the call's origin.
        fn call(&self, page: &str, frame: &str, cmd: &str) -> Result<serde_json::Value, String> {
            self.window
                .navigate(Url::parse(page).expect("page"))
                .expect("navigate");
            let origin = Url::parse(frame).expect("frame");
            let mut headers = tauri::http::HeaderMap::new();
            headers.insert(
                "Origin",
                format!(
                    "{}://{}",
                    origin.scheme(),
                    origin
                        .port()
                        .map(|port| format!("{}:{port}", origin.host_str().unwrap_or_default()))
                        .unwrap_or_else(|| origin.host_str().unwrap_or_default().to_string())
                )
                .parse()
                .expect("header"),
            );
            get_ipc_response(
                &self.window,
                InvokeRequest {
                    cmd: cmd.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: origin,
                    body: InvokeBody::default(),
                    headers,
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|body| body.deserialize().expect("JSON"))
            .map_err(|error| error.as_str().unwrap_or_default().to_string())
        }

        fn may(&self, page: &str, cmd: &str) -> bool {
            self.call(page, page, cmd) == Ok("ran".into())
        }
    }

    /// The commands a permission file lists.
    fn listed(file: &str) -> Vec<String> {
        let text = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("permissions")
                .join(file),
        )
        .expect("permission file");
        text.lines()
            .skip_while(|line| !line.starts_with("commands.allow"))
            .filter_map(|line| line.trim().trim_end_matches(',').strip_prefix('"'))
            .filter_map(|line| line.strip_suffix('"'))
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn the_hubs_page_may_call_what_it_needs() {
        let shell = Shell::new(true);
        let commands = listed("allow-hub-page-commands.toml");
        assert!(commands.len() > 30, "{commands:?}");
        for command in commands.iter().map(String::as_str).chain([
            "portal_token_request_command",
            "plugin:ci-auth|secure_get",
            "plugin:ci-auth|secure_set",
            "plugin:ci-auth|secure_remove",
            "plugin:ci-auth|begin_loopback",
            "plugin:ci-auth|await_loopback",
            "plugin:ci-auth|cancel_loopback",
        ]) {
            assert!(shell.may(HUB, command), "{command}");
            assert!(
                shell.may("http://localhost:5012/", command),
                "localhost: {command}"
            );
        }
    }

    #[test]
    fn the_startup_page_may_call_its_own_list_and_not_the_hubs() {
        let shell = Shell::new(true);
        let commands = listed("allow-bootstrap-commands.toml");
        assert!(commands.len() > 5, "{commands:?}");
        for command in &commands {
            assert!(shell.may(STARTUP_PAGE, command), "{command}");
        }
        for command in [
            "plugin:ci-auth|secure_get",
            "portal_token_request_command",
            "open_path_command",
            "perform_desktop_update_command",
        ] {
            assert!(!shell.may(STARTUP_PAGE, command), "{command}");
        }
    }

    #[test]
    fn no_other_page_may_call_anything() {
        let shell = Shell::new(true);
        for page in [
            OTHER_APP,
            // The Vite port, which an installed app may hold on a bundled app's computer.
            "http://localhost:5005/",
            "http://hub.ci.lan/home",
            "http://freecut.ci.lan/",
            "http://hub.ci.localhost/",
            "https://hub-laptop-acme.ci.computer/home",
            "https://hub.companionintelligence.com/",
            "https://127.0.0.1:5012/",
            "http://192.168.1.9:5012/",
        ] {
            for command in [
                "start_hub_command",
                "install_docker_command",
                "hub_setup_code",
                "portal_token_request_command",
                "plugin:ci-auth|secure_get",
            ] {
                assert!(!shell.may(page, command), "{page} {command}");
            }
        }
    }

    #[test]
    fn a_frame_inside_the_hubs_page_is_not_the_hub() {
        let shell = Shell::new(true);
        for command in ["start_hub_command", "plugin:ci-auth|secure_get"] {
            assert_eq!(
                shell.call(HUB, OTHER_APP, command),
                Err(NOT_THIS_HUB.to_string()),
                "{command}"
            );
        }
    }

    #[test]
    fn no_page_may_use_the_store_or_open_a_path_through_the_plugins() {
        let shell = Shell::new(true);
        for page in [HUB, STARTUP_PAGE] {
            for command in [
                "plugin:store|load",
                "plugin:store|set",
                "plugin:store|save",
                "plugin:opener|open_path",
                "plugin:opener|reveal_item_in_dir",
                "plugin:event|emit",
                "plugin:window|set_position",
            ] {
                let error = shell
                    .call(page, page, command)
                    .expect_err("must be refused");
                assert!(is_acl_refusal(&error), "{page} {command}: {error}");
            }
        }
    }

    #[test]
    fn both_pages_keep_the_title_bar_and_links() {
        let shell = Shell::new(true);
        let both = [
            "plugin:window|start_dragging",
            "plugin:window|internal_toggle_maximize",
            "plugin:window|minimize",
            "plugin:window|toggle_maximize",
            "plugin:window|is_maximized",
            "plugin:window|close",
            "plugin:opener|open_url",
            "plugin:notification|is_permission_granted",
        ];
        let hub_only = [
            "plugin:event|listen",
            "plugin:event|unlisten",
            "plugin:window|set_background_color",
        ];
        for (page, command) in both
            .iter()
            .flat_map(|command| [(HUB, command), (STARTUP_PAGE, command)])
            .chain(hub_only.iter().map(|command| (HUB, command)))
        {
            // The mock app has no opener or notification plugin and the call has no arguments, so
            // only a refusal by the capabilities counts here.
            if let Err(error) = shell.call(page, page, command) {
                assert!(!is_acl_refusal(&error), "{page} {command}: {error}");
            }
        }
    }

    #[test]
    fn the_dev_server_page_has_the_hub_pages_list_only_under_tauri_dev() {
        if !tauri::is_dev() {
            // Run with `--features tauri/custom-protocol`: a bundled app has no dev server.
            return;
        }
        let vite = "http://localhost:5005/";
        let dev = Shell::new(false);
        for command in ["get_hub_status_command", "plugin:ci-auth|secure_get"] {
            assert!(dev.may(vite, command), "{command}");
            assert!(!dev.may(OTHER_APP, command), "{command}");
            assert!(!Shell::new(true).may(vite, command), "{command}");
        }
    }

    /// Debug builds explain a refusal, and the wording depends on what was asked for.
    fn is_acl_refusal(error: &str) -> bool {
        error.contains("not allowed") || error.contains("Permissions associated with this command")
    }
}
