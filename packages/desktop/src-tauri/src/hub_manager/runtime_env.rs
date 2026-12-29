//! Runtime .env rendering, compose profiles, VPN toggles and host device id.

use super::*;
use crate::error_reporting::{FALSEY, TRUTHY};
use crate::hub_env::strip_export_keyword;

/// Parse a .env file into a HashMap of key-value pairs.
pub(crate) fn parse_env_file(path: &Path) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    if let Ok(content) = std::fs::read_to_string(path) {
        for line in content.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((key, value)) = strip_export_keyword(line).split_once('=') {
                map.insert(key.trim().to_string(), value.trim().to_string());
            }
        }
    }
    map
}

pub(crate) fn has_tailscale_auth_key(env: &std::collections::HashMap<String, String>) -> bool {
    ["TAILSCALE_AUTHKEY", "HEADSCALE_PREAUTH_KEY"]
        .iter()
        .any(|key| {
            env.get(*key)
                .map(|value| !value.trim().is_empty())
                .unwrap_or(false)
        })
}

/// True when the Tailscale state volume already has a login (browser/auth-key connect).
fn has_tailscale_persisted_state() -> bool {
    // Unit tests run on developer machines, often beside an installed Hub. Probing its real volume
    // would make every rendered env file depend on that machine, and would mount the volume from a
    // test run, so under test the host has no saved login.
    if cfg!(test) {
        return false;
    }
    docker_command()
        .args([
            "run",
            "--rm",
            "-v",
            "hub_tailscale_state:/state:ro",
            "alpine:3.21",
            "sh",
            "-c",
            "test -s /state/tailscaled.state",
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// Pure decision for whether the Private VPN compose profile should be enabled.
pub(crate) fn private_vpn_should_run(has_auth_key: bool, has_state: bool) -> bool {
    has_auth_key || has_state
}

/// Returns `true` when the Tailscale sidecar (`hub-tailscale`) should run.
///
/// Enabled when there is either a non-empty auth key or persisted Tailscale state. Starting
/// without credentials causes `containerboot` to NeedsLogin → kill → restart loop. Legacy
/// `PRIVATE_VPN_ENABLED` in old `.env` files is ignored.
///
/// `PRIVATE_VPN_USER_DISABLED` is ignored too. The desktop has no setting that writes it: every
/// value on a desktop install is one an earlier render wrote by itself whenever this returned
/// false, and the next launch read it back as the user's opt-out, so it never cleared. From 0.2.73
/// the backend also took it as "leave Tailscale Serve alone", so those installs never published a
/// Private VPN app (CI-Hub#1757). The render drops it.
pub(crate) fn private_vpn_enabled_from_map(
    env: &std::collections::HashMap<String, String>,
) -> bool {
    let has_auth_key = has_tailscale_auth_key(env);
    // The state probe starts a container, so it only runs when there is no key to decide.
    private_vpn_should_run(
        has_auth_key,
        !has_auth_key && has_tailscale_persisted_state(),
    )
}

/// Cached by hub `.env` file mtime so frequent [`get_hub_status`] polls do not re-read and parse the file.
pub(crate) fn is_private_vpn_enabled() -> bool {
    let path = hub_env_path();
    let mtime = std::fs::metadata(&path)
        .ok()
        .and_then(|m| m.modified().ok());
    let mut guard = lock_recovering(&PRIVATE_VPN_ENV_CACHE);
    if let Some((cached_mtime, cached_val)) = guard.as_ref() {
        if *cached_mtime == mtime {
            return *cached_val;
        }
    }
    let val = private_vpn_enabled_from_map(&parse_env_file(&path));
    *guard = Some((mtime, val));
    val
}

/// Deduplicate comma-separated profile names while preserving first-seen order (stable across repeated merges).
fn dedupe_compose_profile_tokens(tokens: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::<String>::new();
    let mut out = Vec::new();
    for t in tokens {
        if seen.insert(t.clone()) {
            out.push(t);
        }
    }
    out
}

/// Whether the `cloudflare` profile (the `cloudflared` connector) belongs in this launch.
///
/// Requires a registered Hub: the token and the backend's `registration.json` marker in the
/// same tunnel dir (canonical sibling `../tunnel`, else legacy `<root>/tunnel`). A token alone
/// survives uninstall and reset, and starting on it connects a fresh install to the previous
/// Hub's tunnel before it pairs. Must match `hasRegisteredCloudflareTunnel` in
/// `scripts/lib/cli-compose-env.ts`.
///
/// A registered Hub whose backend has not written the marker yet still gets its tunnel: the
/// backend starts `cloudflared` itself at boot with `--profile cloudflare`.
fn cloudflare_tunnel_registered(existing: &std::collections::HashMap<String, String>) -> bool {
    let Some(root) = get_non_empty_env_value(existing, "ROOT_FOLDER_HOST") else {
        return false;
    };
    registered_tunnel_present_for_data_dir(&host_path_from_docker_path(&root))
}

/// Ensures `private-vpn` and `cloudflare` compose profiles when enabled, without dropping other profiles.
pub(crate) fn merge_compose_profiles(
    existing: &std::collections::HashMap<String, String>,
    vpn_on: bool,
) -> String {
    let raw = existing
        .get("COMPOSE_PROFILES")
        .map(|s| s.as_str())
        .unwrap_or("")
        .trim();
    let tokens: Vec<String> = raw
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let mut parts = dedupe_compose_profile_tokens(tokens);

    if vpn_on {
        if !parts.iter().any(|p| p == "private-vpn") {
            parts.push("private-vpn".into());
        }
    } else {
        parts.retain(|p| p != "private-vpn");
    }

    if cloudflare_tunnel_registered(existing) {
        if !parts.iter().any(|p| p == "cloudflare") {
            parts.push("cloudflare".into());
        }
    } else {
        parts.retain(|p| p != "cloudflare");
    }

    parts.join(",")
}

pub(crate) fn get_non_empty_env_value(
    existing: &std::collections::HashMap<String, String>,
    key: &str,
) -> Option<String> {
    existing
        .get(key)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string())
}

pub fn host_data_dir_from_env_path(env_path: &Path) -> Option<PathBuf> {
    let values = parse_env_file(env_path);
    get_non_empty_env_value(&values, "ROOT_FOLDER_HOST")
        .map(|value| host_path_from_docker_path(&value))
}

const INVALID_HOST_DEVICE_IDS: &[&str] = &[
    "not specified",
    "to be filled by o.e.m.",
    "default string",
    "system serial number",
    "chassis serial number",
    "none",
    "na",
    "n/a",
    "0",
];

pub(crate) fn is_usable_host_device_id(id: &str) -> bool {
    // All F: what firmware reports when it never set a UUID.
    is_usable_device_id(id)
        && !id
            .trim()
            .eq_ignore_ascii_case("ffffffff-ffff-ffff-ffff-ffffffffffff")
}

/// Whether `id` can name a device at all. It lets an all-F UUID through, unlike
/// [`is_usable_host_device_id`]: earlier builds read one through `wmic` and wrote it as
/// `DEVICE_ID`, so a Hub may have registered under it.
fn is_usable_device_id(id: &str) -> bool {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if INVALID_HOST_DEVICE_IDS.contains(&lower.as_str()) {
        return false;
    }
    lower != "00000000-0000-0000-0000-000000000000"
}

pub(crate) fn extract_ioreg_platform_uuid(output: &str) -> Option<String> {
    for line in output.lines() {
        if !line.contains("IOPlatformUUID") {
            continue;
        }
        let Some(idx) = line.find("IOPlatformUUID") else {
            continue;
        };
        let rest = &line[idx + "IOPlatformUUID".len()..];
        let Some(eq_idx) = rest.find('=') else {
            continue;
        };
        let after_eq = rest[eq_idx + 1..].trim();
        let Some(after_quote) = after_eq.strip_prefix('"') else {
            continue;
        };
        let Some(end) = after_quote.find('"') else {
            continue;
        };
        let uuid = after_quote[..end].trim();
        if is_usable_host_device_id(uuid) {
            return Some(uuid.to_string());
        }
    }
    None
}

pub(crate) fn extract_system_profiler_serial(output: &str) -> Option<String> {
    for line in output.lines() {
        let rest = line
            .split("Serial Number (system):")
            .nth(1)
            .or_else(|| line.split("Serial Number:").nth(1));
        if let Some(rest) = rest {
            let serial = rest.trim();
            if is_usable_host_device_id(serial) {
                return Some(serial.to_string());
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn read_host_device_id_impl() -> Option<String> {
    if let Ok(output) = Command::new("ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .output()
    {
        if output.status.success() {
            if let Some(uuid) =
                extract_ioreg_platform_uuid(&String::from_utf8_lossy(&output.stdout))
            {
                return Some(uuid);
            }
        }
    }

    if let Ok(output) = Command::new("system_profiler")
        .args(["SPHardwareDataType"])
        .output()
    {
        if output.status.success() {
            return extract_system_profiler_serial(&String::from_utf8_lossy(&output.stdout));
        }
    }

    None
}

#[cfg(target_os = "linux")]
fn read_host_device_id_impl() -> Option<String> {
    std::fs::read_to_string("/etc/machine-id")
        .ok()
        .and_then(|id| {
            let id = id.trim().to_string();
            if is_usable_host_device_id(&id) {
                Some(id)
            } else {
                None
            }
        })
}

/// The Windows host's device ID, from the output of the commands `run` starts: `None` when one
/// could not run. Split out so a test can stand in for a PC.
///
/// The SMBIOS UUID comes first, read through CIM. It is what `wmic csproduct get uuid` printed, and
/// Windows Hubs paired under it, but current Windows 11 builds no longer ship `wmic` and the
/// `MachineGuid` it fell back to is a different ID (Companion-Hub#1953).
#[cfg(any(test, target_os = "windows"))]
pub(crate) fn windows_host_device_id(
    run: impl Fn(&str, &[&str]) -> Option<String>,
) -> Option<String> {
    let smbios_uuid = run(
        "powershell.exe",
        &[
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "(Get-CimInstance Win32_ComputerSystemProduct).UUID",
        ],
    )
    .as_deref()
    .and_then(parse_smbios_uuid);
    if smbios_uuid.is_some() {
        return smbios_uuid;
    }

    run(
        "reg",
        &[
            "query",
            r"HKLM\SOFTWARE\Microsoft\Cryptography",
            "/v",
            "MachineGuid",
        ],
    )
    .as_deref()
    .and_then(parse_machine_guid)
}

/// The UUID in the output of `(Get-CimInstance Win32_ComputerSystemProduct).UUID`. Windows
/// PowerShell writes warnings to standard output too, so only a line shaped like a UUID counts.
#[cfg(any(test, target_os = "windows"))]
fn parse_smbios_uuid(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .find(|line| is_uuid_shaped(line) && is_usable_host_device_id(line))
        .map(str::to_string)
}

/// Hex digits in groups of 8, 4, 4, 4 and 12, the way CIM prints a UUID.
#[cfg(any(test, target_os = "windows"))]
fn is_uuid_shaped(value: &str) -> bool {
    let groups: Vec<&str> = value.split('-').collect();
    groups.len() == 5
        && groups
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(group, len)| group.len() == len && group.chars().all(|c| c.is_ascii_hexdigit()))
}

/// `MachineGuid` from `reg query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid`.
#[cfg(any(test, target_os = "windows"))]
fn parse_machine_guid(output: &str) -> Option<String> {
    output
        .lines()
        .filter(|line| line.contains("MachineGuid"))
        .filter_map(|line| line.split_whitespace().last())
        .map(str::trim)
        .find(|guid| is_usable_host_device_id(guid))
        .map(str::to_string)
}

#[cfg(target_os = "windows")]
fn read_host_device_id_impl() -> Option<String> {
    windows_host_device_id(|program, args| {
        Command::new(program)
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
    })
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn read_host_device_id_impl() -> Option<String> {
    None
}

/// Where the backend records the device ID the Hub registered with Portal under. It writes the
/// file when the Hub pairs and removes it when the Hub is set up fresh (`registeredDeviceIdPath`
/// in the backend's `device-id.resolver.ts`).
const REGISTERED_DEVICE_ID_FILE: &str = "state/registered-device-id";

/// The Hub container writes the file, and a launch copies the ID into the env file Compose starts
/// the stack with. So the ID counts only as one plain token: a line break in it would add a
/// variable, a quote makes Compose read on past the line, `$` interpolates, and `#` starts a
/// comment. An all-F UUID is kept here, because Portal knows a Hub that registered under one by it.
fn registered_device_id(data_dir: &Path) -> Option<String> {
    std::fs::read_to_string(data_dir.join(REGISTERED_DEVICE_ID_FILE))
        .ok()
        .map(|id| id.trim().to_string())
        .filter(|id| {
            is_usable_device_id(id)
                && id.chars().all(|c| {
                    c.is_ascii_graphic() && !matches!(c, '"' | '\'' | '`' | '$' | '#' | '\\')
                })
        })
}

/// The env file's `DEVICE_ID`. An all-F UUID counts, like a registered one: a Hub that paired
/// before the backend kept a registration record has only this copy of its ID.
fn env_device_id(existing: &std::collections::HashMap<String, String>) -> Option<String> {
    get_non_empty_env_value(existing, "DEVICE_ID")
        .map(|id| unquote_env_value(&id).trim().to_string())
        .filter(|id| is_usable_device_id(id))
}

/// The end of a device ID, enough to tell two apart in a `desktop.log` that people share.
fn masked_device_id(id: &str) -> String {
    let chars: Vec<char> = id.chars().collect();
    let shown = (chars.len() / 3).min(6);
    format!(
        "…{}",
        chars[chars.len() - shown..].iter().collect::<String>()
    )
}

/// What [`read_host_device_id`] returns under `cargo test`.
pub(crate) const TEST_HOST_DEVICE_ID: &str = "test-host-device-id";

fn read_host_device_id() -> Option<String> {
    // Unit tests run on developer machines and CI runners. The machine's own ID would make every
    // rendered env file depend on the machine, and on Windows reading it starts PowerShell.
    if cfg!(test) {
        return Some(TEST_HOST_DEVICE_ID.to_string());
    }
    read_host_device_id_impl()
}

/// Domains a Portal never provisions: the backend's unprovisioned placeholder and the local/E2E
/// domain (`UNPROVISIONED_DOMAIN` and `LOCAL_DEV_DOMAIN` in `common/helpers/hub-origin.ts`).
const NON_PORTAL_ZONES: [&str; 2] = ["example.com", "ci.localhost"];

/// The zone a previous launch or a pairing wrote into the stack env, if it is one to keep.
///
/// Unquoted for the same reason [`resolve_runtime_hub_image`] unquotes its pin: `parse_env_file`
/// only trims, so a hand-edited `DOMAIN="zone.example"` would otherwise be carried forward with
/// the quote characters in it. The sentinels are rejected rather than preserved — pinning an
/// install to one would leave it with no public origin and nothing able to clear it, where the
/// unconditional render used to heal it on the next start.
fn learned_public_domain(existing: &std::collections::HashMap<String, String>) -> Option<String> {
    let zone = get_non_empty_env_value(existing, "DOMAIN")
        .map(|value| unquote_env_value(&value).trim().to_string())?;

    if zone.is_empty()
        || NON_PORTAL_ZONES
            .iter()
            .any(|sentinel| zone.eq_ignore_ascii_case(sentinel))
    {
        return None;
    }

    Some(zone)
}

/// Key, the value a launch writes back, and whether the Hub reads a value that way.
type OffSwitch = (&'static str, &'static str, fn(&str) -> bool);

/// The operator's switches that turn something off or restrict the Hub. A value that turns something
/// on is never written back, except where leaving the line out already means the restriction (see
/// `DISABLE_PASSWORD_RESET` below).
///
/// The env file is rendered from scratch, so a switch missing here is gone after one launch. Left
/// out on purpose: `GUEST_DASHBOARD`, which the settings screen saves and a kept line would override
/// for good, and `PRIVATE_VPN_USER_DISABLED`, which earlier renders wrote by themselves (see
/// [`private_vpn_enabled_from_map`]).
const OPERATOR_OFF_SWITCHES: &[OffSwitch] = &[
    // Never write Tailscale Serve config (`private-vpn.ts`).
    ("TAILSCALE_SERVE_USER_DISABLED", "true", |v| v == "true"),
    // `cihub mcp shutdown` writes this; unset means on.
    ("MCP_ENABLED", "false", |v| v == "false"),
    // Issue no pool keys; unset means on.
    ("HUB_ORG_ACCESS", "off", reads_as_off),
    ("HUB_POOL_USER_DISABLED", "true", |v| v == "true"),
    ("HUB_POOL_OUTBOUND_DISABLED", "true", |v| v == "true"),
    ("HUB_POOL_INBOUND_DISABLED", "true", |v| v == "true"),
    ("HUB_POOL_THROUGHPUT_PLACEMENT", "off", reads_as_off),
    ("HUB_POOL_CONTENTION_PLACEMENT", "off", reads_as_off),
    ("CI_HUB_INFERENCE_SUPERVISION_DISABLED", "true", |v| {
        v == "true"
    }),
    ("AGENT_WEBHOOK_ENABLED", "false", |v| v == "false"),
    ("CI_LOCAL_ONLY", "true", |v| {
        TRUTHY.contains(&v.to_ascii_lowercase().as_str())
    }),
    ("CI_TELEMETRY", "off", |v| {
        FALSEY.contains(&v.to_ascii_lowercase().as_str())
    }),
    ("SENTRY_ENABLE_METRICS", "false", |v| v == "false"),
    ("SENTRY_ENABLE_LOGS", "false", |v| v == "false"),
    // No traces. Any other rate is tuning, not a switch.
    ("SENTRY_TRACES_SAMPLE_RATE", "0", |v| {
        v.parse() == Ok(0.0_f64)
    }),
    ("DEMO_MODE", "true", |v| v.eq_ignore_ascii_case("true")),
    ("DISABLE_PASSWORD_RESET", "true", |v| {
        v.eq_ignore_ascii_case("true")
    }),
    // Unset reads as true here, so a `false` is the operator's own choice and a launch that dropped
    // it would put the restriction back.
    ("DISABLE_PASSWORD_RESET", "false", |v| {
        FALSEY.contains(&v.to_ascii_lowercase().as_str())
    }),
];

fn reads_as_off(value: &str) -> bool {
    ["off", "0", "false"]
        .iter()
        .any(|off| value.eq_ignore_ascii_case(off))
}

pub(crate) fn render_runtime_env_content(
    data_dir: &Path,
    existing: &std::collections::HashMap<String, String>,
) -> String {
    render_runtime_env_content_for_portal(data_dir, existing, &launch_portal_url())
}

/// [`render_runtime_env_content`] with the Portal decided by the caller, so tests can supply an
/// override file without reading the one on the developer's machine.
pub(crate) fn render_runtime_env_content_for_portal(
    data_dir: &Path,
    existing: &std::collections::HashMap<String, String>,
    portal: &PortalUrlResolution,
) -> String {
    let root_folder_host = get_non_empty_env_value(existing, "ROOT_FOLDER_HOST")
        .map(|value| normalize_docker_host_path(&value))
        .unwrap_or_else(|| docker_bind_mount_path(data_dir));
    let jwt_secret =
        get_non_empty_env_value(existing, "JWT_SECRET").unwrap_or_else(|| generate_hex(64));
    let postgres_password =
        get_non_empty_env_value(existing, "POSTGRES_PASSWORD").unwrap_or_else(|| generate_hex(32));
    let rabbitmq_password = get_non_empty_env_value(existing, "RABBITMQ_PASSWORD")
        .filter(|value| value != "admin")
        .unwrap_or_else(|| generate_hex(32));
    // Carried forward here, because a launch can't ask Docker. A start settles it.
    let postgres_version_line = postgres_version_line(existing);
    // Tailscale sidecar: enable only with auth key or persisted state (see private_vpn_should_run).
    // No `PRIVATE_VPN_USER_DISABLED` line is written, and one an earlier launch wrote is dropped:
    // the profile below already keeps a sidecar without credentials from starting.
    let vpn_on = private_vpn_enabled_from_map(existing);
    // Preserved like the secrets above: `hub-tailscale` reads its key from this file, and dropping
    // it on every start undid the documented auth-key setup before it could take effect.
    let tailscale_auth_key_lines: String = ["TAILSCALE_AUTHKEY", "HEADSCALE_PREAUTH_KEY"]
        .iter()
        .filter_map(|key| {
            get_non_empty_env_value(existing, key).map(|value| format!("{key}={value}\n"))
        })
        .collect();
    // Nothing here sets these, so they are only ever carried forward (see OPERATOR_OFF_SWITCHES).
    let operator_switch_lines: String = OPERATOR_OFF_SWITCHES
        .iter()
        .filter(|(key, _, applies)| {
            existing
                .get(*key)
                .is_some_and(|value| applies(&env_switch_value(value)))
        })
        .map(|(key, off_value, _)| format!("{key}={off_value}\n"))
        .collect();
    // The operator's "keep this machine-ID-shaped DEVICE_ID from another machine" switch (see
    // `device-id-host-check.ts` in the backend). A launch keeps such an ID now, so it keeps this too.
    let allow_foreign_device_id_line = if existing
        .get("HUB_ALLOW_FOREIGN_DEVICE_ID")
        .is_some_and(|value| unquote_env_value(value).eq_ignore_ascii_case("true"))
    {
        "HUB_ALLOW_FOREIGN_DEVICE_ID=true\n"
    } else {
        ""
    };
    let compose_profiles = merge_compose_profiles(existing, vpn_on);
    // Omit when empty: Compose treats unset COMPOSE_PROFILES like "", but a bare `COMPOSE_PROFILES=`
    // line is noisy and can unintentionally override a user-defined shell value with emptiness.
    let compose_profiles_line = if compose_profiles.is_empty() {
        String::new()
    } else {
        format!("COMPOSE_PROFILES={compose_profiles}\n")
    };

    // Kept once the Hub has one: Portal knows the Hub by this ID, and the Hub's device key works only
    // with it. What the Hub registered as comes first, so a launch also puts back an ID an older
    // build wrote over it, then the ID already in the env file. Deriving it again on every launch
    // changed it when Windows removed `wmic` (Companion-Hub#1953).
    let registered_id = registered_device_id(data_dir);
    let env_id = env_device_id(existing);
    // The Hub's identity changes here, so desktop.log says so: Portal refuses check-ins under the
    // ID the env file had.
    if let (Some(registered), Some(env)) = (&registered_id, &env_id) {
        if registered != env {
            let _ = append_desktop_log_for(
                data_dir,
                "hub.start",
                &format!(
                    "Restoring the device ID this Hub registered as ({}); the env file had {}.",
                    masked_device_id(registered),
                    masked_device_id(env)
                ),
            );
        }
    }
    let device_id_line = registered_id
        .or(env_id)
        .or_else(read_host_device_id)
        .map(|id| format!("DEVICE_ID={id}\n"))
        .unwrap_or_default();

    // Preserved, not derived: the zone is decided at pairing — `PairDevice` returns it and
    // `ConfigurationService.setDomain` writes it into this same file — so a re-render must carry
    // it forward, or the Hub rebuilds its own public origin on a zone the Portal never
    // provisioned. The build-time value is only the guess made before this machine had ever
    // spoken to a Portal.
    let compiled_domain = compiled_public_domain();
    let domain = learned_public_domain(existing).unwrap_or_else(|| compiled_domain.to_string());
    // Say so when a stored zone wins, because it now wins on every later start too: without a
    // line here, the difference between "this Hub is published in another zone" and "this build
    // is wrong" is invisible in desktop.log.
    if domain != compiled_domain {
        let _ = append_desktop_log_for(
            data_dir,
            "hub.start",
            &format!(
                "Keeping the zone this Hub learned from its Portal: DOMAIN={domain} (this build's default is {compiled_domain})."
            ),
        );
    }
    log_portal_url_resolution(data_dir, portal);
    let cloud_url = portal.url.as_str();
    let hub_image = resolve_runtime_hub_image(existing);
    // Make pin supersession observable in desktop.log. Most starts resolve to the same
    // reference already on disk and log nothing; a line here means a pin was dropped —
    // notably the stale, unpullable `ci-os-hub` references left by pre-#920 builds, which
    // are migrated to the public `ci-hub` repo on the next start.
    if let Some(previous_image) = existing.get("CI_HUB_IMAGE") {
        if previous_image != &hub_image {
            // Name which of the two outcomes happened, because they mean opposite things
            // when reading back a failed start: falling back to the build default means
            // the pin was rejected as unusable (foreign repo, stale ci-os-hub, or a tag
            // that is not a full version), whereas a normalized pin means the update was
            // honoured and only its spelling changed. Labelling both as the default sends
            // whoever is debugging looking for a discarded pin that never existed.
            let reason = if hub_image == default_hub_image() {
                "desktop build default"
            } else {
                "normalized pin"
            };
            let _ = append_desktop_log_for(
                data_dir,
                "hub.start",
                &format!(
                    "Superseding pinned stack image {previous_image} with {hub_image} ({reason})."
                ),
            );
        }
    }
    let hub_version = runtime_hub_version_for_image(&hub_image);
    let compose_file_host = docker_bind_mount_path(&data_dir.join(HUB_COMPOSE_FILENAME));
    let (docker_platform, target_arch) = if cfg!(target_arch = "aarch64") {
        ("linux/arm64", "arm64")
    } else {
        ("linux/amd64", "amd64")
    };
    let (container_uid, container_gid, docker_gid) = resolve_hub_container_identity();
    let docker_gid_line = format!("DOCKER_GID={docker_gid}\n");
    let sentry_dsn_line = get_non_empty_env_value(existing, "SENTRY_DSN")
        .map(|dsn| format!("SENTRY_DSN={dsn}\n"))
        .unwrap_or_default();
    let sentry_desktop_dsn_line = get_non_empty_env_value(existing, "SENTRY_DESKTOP_DSN")
        .or_else(|| option_env!("SENTRY_DESKTOP_DSN").map(|dsn| dsn.to_string()))
        .filter(|dsn| !dsn.trim().is_empty())
        .map(|dsn| format!("SENTRY_DESKTOP_DSN={dsn}\n"))
        .unwrap_or_default();
    let docker_socket_path = host_docker_socket_path();
    let tailnet_ip = super::tailnet_bind::api_bind();
    let docker_socket_path_line = format!(
        "DOCKER_SOCKET_PATH={}\n",
        normalize_docker_host_path(&docker_socket_path.to_string_lossy())
    );

    format!(
        "# Preserved (kept once set, survive upgrades)\n\
         ROOT_FOLDER_HOST={root_folder_host}\n\
         JWT_SECRET={jwt_secret}\n\
         POSTGRES_PASSWORD={postgres_password}\n\
         {postgres_version_line}\
         RABBITMQ_PASSWORD={rabbitmq_password}\n\
         DOMAIN={domain}\n\
         {device_id_line}\
         {allow_foreign_device_id_line}\
         {tailscale_auth_key_lines}\
         {operator_switch_lines}\
         \n\
         # Derived (recomputed every launch from the current binary)\n\
         HUB_TAILNET_IP={tailnet_ip}\n\
         INTERNAL_IP=0.0.0.0\n\
         CI_CLOUD_URL={cloud_url}\n\
         CI_HUB_VERSION={hub_version}\n\
         CI_HUB_IMAGE={hub_image}\n\
         COMPOSE_FILE_HOST={compose_file_host}\n\
         DOCKER_PLATFORM={docker_platform}\n\
         TARGETARCH={target_arch}\n\
         {docker_socket_path_line}\
         {docker_gid_line}\
         CI_HUB_CONTAINER_UID={container_uid}\n\
         CI_HUB_CONTAINER_GID={container_gid}\n\
         {compose_profiles_line}\
         {sentry_desktop_dsn_line}\
         {sentry_dsn_line}",
        root_folder_host = root_folder_host,
        jwt_secret = jwt_secret,
        postgres_password = postgres_password,
        postgres_version_line = postgres_version_line,
        domain = domain,
        tailscale_auth_key_lines = tailscale_auth_key_lines,
        allow_foreign_device_id_line = allow_foreign_device_id_line,
        operator_switch_lines = operator_switch_lines,
        cloud_url = cloud_url,
        hub_version = hub_version,
        hub_image = hub_image,
        compose_file_host = compose_file_host,
        docker_socket_path_line = docker_socket_path_line,
        docker_platform = docker_platform,
        docker_gid_line = docker_gid_line,
        container_uid = container_uid,
        container_gid = container_gid,
        compose_profiles_line = compose_profiles_line,
        device_id_line = device_id_line,
        sentry_desktop_dsn_line = sentry_desktop_dsn_line,
        sentry_dsn_line = sentry_dsn_line,
    )
}

/// The Portal the stack using `env_path` was started with: its `CI_CLOUD_URL`, or this build's
/// Portal before a launch has written one. Only http(s) URLs are returned, because the tray
/// hands the value to the system opener.
pub(crate) fn portal_url_from_env_file(env_path: &Path) -> String {
    get_non_empty_env_value(&parse_env_file(env_path), "CI_CLOUD_URL")
        .map(|value| crate::hub_env::unquote_env_value(&value).to_string())
        .filter(|value| {
            reqwest::Url::parse(value).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
        })
        .unwrap_or_else(|| compiled_ci_cloud_url().to_string())
}

/// Record the override in desktop.log: the Portal it selects, or why it was refused. A launch
/// without an override file logs nothing, as launches did before overrides existed.
fn log_portal_url_resolution(data_dir: &Path, portal: &PortalUrlResolution) {
    let Some(source) = portal.source.as_deref() else {
        return;
    };
    let compiled = compiled_ci_cloud_url();
    let message = match portal.rejected.as_deref() {
        Some(reason) => format!(
            "Ignoring the Portal URL override in {}: {reason}. Using this build's Portal {compiled}.",
            source.display()
        ),
        None => format!(
            "Portal URL override active: CI_CLOUD_URL={} from {} (this build's Portal is {compiled}).",
            portal.url,
            source.display()
        ),
    };
    let _ = append_desktop_log_for(data_dir, "hub.portal", &message);
}

/// Writes the env file a start uses. `database` is what [`read_database_files`] found just now.
pub(crate) fn ensure_runtime_env_state(
    data_dir: &Path,
    env_path: &Path,
    database: DatabaseFiles,
) -> Result<bool, String> {
    ensure_runtime_env_state_for_portal(data_dir, env_path, database, &launch_portal_url())
}

/// [`ensure_runtime_env_state`] with the Portal decided by the caller (see
/// [`render_runtime_env_content_for_portal`]).
pub(crate) fn ensure_runtime_env_state_for_portal(
    data_dir: &Path,
    env_path: &Path,
    database: DatabaseFiles,
    portal: &PortalUrlResolution,
) -> Result<bool, String> {
    let mut existing = load_runtime_env_values(data_dir, env_path);
    settle_postgres_version(&mut existing, database, data_dir);
    let env_content = render_runtime_env_content_for_portal(data_dir, &existing, portal);
    let previous_content = std::fs::read_to_string(env_path).unwrap_or_default();
    let changed = strip_port_vars(&previous_content) != env_content;

    if changed {
        write_private_file(env_path, &env_content).map_err(|e| {
            format!(
                "Failed to write runtime env file at {}: {}",
                env_path.display(),
                e
            )
        })?;
    } else {
        // Unchanged files are not rewritten, so one an older build left at 0o664 is restricted here.
        let _ = restrict_private_state_file(env_path);
    }

    let compat_env_path = compat_hub_env_path_for(data_dir);
    if compat_env_path != env_path {
        let _ = write_private_file(&compat_env_path, &env_content);
    }

    Ok(changed)
}

/// Generate a random hex string of the given byte length.
fn generate_hex(bytes: usize) -> String {
    (0..bytes)
        .map(|_| format!("{:02x}", rand::random::<u8>()))
        .collect()
}
