//! Decide which top-level navigations may replace the Hub window.
//!
//! The desktop shell is one webview. A click, a redirect, or `location.replace`
//! onto an installed app (FreeCut at `http://127.0.0.1:8400`, `freecut.ci.lan`,
//! `freecut-….ci.computer`) used to load that app in the Hub window, with no
//! way back. The window shows two things only: the bundled startup page, and
//! this computer's Hub at `http://127.0.0.1:<API_PORT>`. Those are the pages the
//! capabilities name. Every other http(s) URL, the Hub's own public and LAN
//! addresses included, is handed to the system browser and the webview
//! navigation is cancelled. A page that stayed here without the capabilities
//! would have no working title bar on Windows and Linux.

use tauri::{plugin::TauriPlugin, Runtime, Url};
use tauri_plugin_opener::OpenerExt;

use crate::desktop_sign_in_wait::shows_this_machines_hub;

/// Vite dev server from `tauri.conf.json` `build.devUrl`, which `tauri dev` loads
/// the UI from. A bundled app has no such page, and there port 5005 may belong to
/// an installed app.
const DEV_FRONTEND_PORT: Option<u16> = if tauri::is_dev() { Some(5005) } else { None };

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("hub-webview-navigation")
        .on_navigation(|webview, url| {
            let current = webview.url().ok();
            let hub_api_port = crate::page_access::hub_api_port(webview);
            if stays_in_hub_webview(url, current.as_ref(), hub_api_port, DEV_FRONTEND_PORT) {
                return true;
            }

            let where_ = url.host_str().unwrap_or("unknown-host");
            log::info!("opening {where_} in the system browser instead of the Hub window");
            if let Err(err) = webview.opener().open_url(url.as_str(), None::<&str>) {
                log::warn!("the system browser refused {where_}: {err}");
            }
            false
        })
        .build()
}

/// `true` when this navigation is the Hub UI and must stay in the window.
/// `false` when it is some other http(s) page and belongs in the system browser.
fn stays_in_hub_webview(
    target: &Url,
    current: Option<&Url>,
    hub_api_port: u16,
    dev_frontend_port: Option<u16>,
) -> bool {
    let scheme = target.scheme();
    if scheme != "http" && scheme != "https" {
        return true;
    }

    if current.is_some_and(|current| origins_match(target, current)) {
        return true;
    }

    is_shell_internal(target)
        || shows_this_machines_hub(target, hub_api_port)
        || dev_frontend_port.is_some_and(|port| shows_this_machines_hub(target, port))
}

fn origins_match(target: &Url, current: &Url) -> bool {
    target.scheme() == current.scheme()
        && target.host() == current.host()
        && target.port_or_known_default() == current.port_or_known_default()
}

/// Hosts the webview itself uses for IPC, the bundled page and the asset protocol,
/// not an app. They never carry a port. `*.localhost` is loopback, so with a port
/// the same name reaches whatever listens there.
fn is_shell_internal(target: &Url) -> bool {
    target.port().is_none()
        && matches!(
            target.host_str(),
            Some("ipc.localhost" | "tauri.localhost" | "asset.localhost")
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    const API_PORT: u16 = 5002;

    fn url(raw: &str) -> Url {
        Url::parse(raw).unwrap_or_else(|err| panic!("parse {raw}: {err}"))
    }

    /// As in a bundled app.
    fn stays(raw: &str) -> bool {
        stays_in_hub_webview(&url(raw), None, API_PORT, None)
    }

    #[test]
    fn the_hub_window_keeps_its_own_pages() {
        assert!(stays("tauri://localhost/"));
        assert!(stays("http://tauri.localhost/"));
        assert!(stays("http://ipc.localhost/invoke"));
        assert!(stays("http://127.0.0.1:5002/"));
        assert!(stays("http://127.0.0.1:5002/home"));
        assert!(stays("http://localhost:5002/apps"));
    }

    #[test]
    fn an_installed_app_is_not_the_hub() {
        for app in [
            "http://127.0.0.1:8400/",
            "http://localhost:8400/",
            "http://freecut.ci.localhost/",
            "http://freecut.ci.lan/",
            "https://freecut-laptop-acme.ci.computer/",
            "https://freecut-hub-laptop-acme.ci.computer/",
            "http://192.168.1.9:8400/",
            "https://github.com/walterlow/freecut",
            // A name the shell uses for itself, with an app's port.
            "http://tauri.localhost:8400/",
            "http://ipc.localhost:8400/",
        ] {
            assert!(!stays(app), "{app}");
        }
    }

    #[test]
    fn the_hub_at_another_address_opens_in_the_browser() {
        for elsewhere in [
            "http://hub.ci.lan/home",
            "http://hub.ci.localhost/",
            "http://hub.localhost:5002/",
            "https://hub-laptop-acme.ci.computer/home",
            "https://hub.companionintelligence.com/",
            "http://192.168.1.9:5002/",
            "https://127.0.0.1:5002/",
            "https://hub.attacker.example/",
        ] {
            assert!(!stays(elsewhere), "{elsewhere}");
        }
    }

    #[test]
    fn the_vite_port_is_the_hub_only_under_tauri_dev() {
        let vite = url("http://localhost:5005/");
        assert!(!stays_in_hub_webview(&vite, None, API_PORT, None));
        assert!(stays_in_hub_webview(&vite, None, API_PORT, Some(5005)));
        // `cargo test` builds as `tauri dev` does. `--features tauri/custom-protocol` tests the
        // bundled half.
        assert_eq!(
            DEV_FRONTEND_PORT.is_some(),
            tauri::is_dev(),
            "a bundled app must not name the Vite port"
        );
    }

    #[test]
    fn a_page_the_hub_is_already_showing_may_move_within_itself() {
        // The Hub's port moved while its page was open.
        let current = url("http://127.0.0.1:5003/home");
        let stays = |raw: &str| stays_in_hub_webview(&url(raw), Some(&current), API_PORT, None);
        assert!(stays("http://127.0.0.1:5003/apps/freecut"));
        assert!(!stays("http://127.0.0.1:8400/"));
    }
}
