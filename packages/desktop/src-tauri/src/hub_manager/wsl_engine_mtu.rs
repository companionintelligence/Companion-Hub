//! Full-size Tailscale packets out of the Docker engine inside WSL.
//!
//! ⚠ WSL CAN GIVE ITS `eth0` AN MTU OF 1280, AND WINDOWS DROPS WHAT THAT SPLITS. A full Tailscale
//! packet is 1280 bytes and leaves the `hub-tailscale` container as about 1340. Over an MTU of 1280
//! the distro sends it as two fragments, and in WSL's NAT networking Windows discards both. Small
//! packets pass, so the Hub answers a ping and accepts a connection, and then every HTTPS reply
//! hangs. Seen on Windows on 2026-12-22: two Hubs could not pair, because the approval never
//! arrived. Only a direct Tailscale path is affected; one through a relay runs over TCP.
//!
//! Tailscale does the same for itself when it runs right in a WSL distro (`fixupWSLMTU`: 1280 to
//! 1360). It can't from inside a container, whose own `eth0` is a Docker bridge.
//!
//! WSL sets the MTU again at every boot of the distro, so a systemd service raises it at boot,
//! before Docker starts. A timer runs the same script again, because WSL configures the network
//! itself and nothing says it is done by then. A Hub start and a launch install both and run them.

#[cfg(windows)]
use super::*;

/// What WSL sets, and the only value this changes: any other MTU is someone's choice, or fine.
#[cfg(any(test, windows))]
const WSL_LOW_MTU: u32 = 1280;
/// Enough for a full Tailscale packet with its WireGuard, UDP and IPv6 headers.
#[cfg(any(test, windows))]
const WSL_RAISED_MTU: u32 = 1360;

#[cfg(any(test, windows))]
const WSL_MTU_SCRIPT_PATH: &str = "/usr/local/sbin/companionhub-wsl-mtu";
#[cfg(any(test, windows))]
const WSL_MTU_UNIT: &str = "companionhub-wsl-mtu";

/// The script the service runs in the distro. Prints `raised` when it changed the MTU, else `kept`.
///
/// Only in NAT networking (an older WSL has no `wslinfo`, and only NAT): in mirrored mode `eth0` is
/// one of Windows' own adapters. And only while `eth0` carries the default route, as Tailscale checks.
#[cfg(any(test, windows))]
pub(crate) fn wsl_mtu_script() -> String {
    format!(
        r#"#!/bin/sh
# Written by Companion Hub. Windows drops the fragments an MTU of {low} makes of full-size
# Tailscale packets. To turn this off: systemctl mask {unit}.service {unit}.timer
mode=$(wslinfo --networking-mode 2>/dev/null) || mode=nat
case "$mode" in nat|'') ;; *) echo kept; exit 0 ;; esac
ip -4 route show default 2>/dev/null | grep -q ' dev eth0\( \|$\)' || {{ echo kept; exit 0; }}
mtu=$(ip -o link show dev eth0 2>/dev/null | sed -n 's/.* mtu \([0-9][0-9]*\) .*/\1/p')
[ "$mtu" = {low} ] || {{ echo kept; exit 0; }}
ip link set dev eth0 mtu {raised} || exit 1
echo raised"#,
        low = WSL_LOW_MTU,
        raised = WSL_RAISED_MTU,
        unit = WSL_MTU_UNIT,
    )
}

/// POSIX shell, run as root in the engine's distro, that installs [`wsl_mtu_script`] with its
/// service and timer, then runs it. Its last line on stdout is `mtu-raised`, `mtu-kept`, or
/// `mtu-off` when the person masked the service.
#[cfg(any(test, windows))]
pub(crate) fn wsl_mtu_root_script() -> String {
    format!(
        r#"set -e
if [ "$(systemctl is-enabled {unit}.service 2>/dev/null)" = masked ]; then echo mtu-off; exit 0; fi
changed=0
put() {{
  if [ "$(cat "$1" 2>/dev/null)" != "$2" ]; then
    mkdir -p "$(dirname "$1")"
    printf '%s\n' "$2" > "$1"
    changed=1
  fi
  chmod "$3" "$1"
}}
script=$(cat <<'COMPANIONHUB_EOF'
{script}
COMPANIONHUB_EOF
)
service=$(cat <<'COMPANIONHUB_EOF'
[Unit]
Description=Let full-size Tailscale packets out of WSL (Companion Hub)
Before=docker.service

[Service]
Type=oneshot
ExecStart={path}

[Install]
WantedBy=multi-user.target
COMPANIONHUB_EOF
)
timer=$(cat <<'COMPANIONHUB_EOF'
[Unit]
Description=Check the WSL network's packet size again (Companion Hub)

[Timer]
OnBootSec=1min
OnUnitActiveSec=10min

[Install]
WantedBy=timers.target
COMPANIONHUB_EOF
)
put {path} "$script" 755
put /etc/systemd/system/{unit}.service "$service" 644
put /etc/systemd/system/{unit}.timer "$timer" 644
if [ "$changed" = 1 ]; then systemctl daemon-reload; fi
systemctl enable {unit}.service >/dev/null 2>&1 || true
systemctl enable --now {unit}.timer >/dev/null 2>&1 || true
echo "mtu-$({path})""#,
        script = wsl_mtu_script(),
        path = WSL_MTU_SCRIPT_PATH,
        unit = WSL_MTU_UNIT,
    )
}

/// Install and run the above for a Hub on the WSL engine. Best effort: without it the Hub works, and
/// only full-size packets on a direct Tailscale path are lost. Callers run it while Docker answers,
/// so it never starts a distro the user stopped.
#[cfg(windows)]
pub(crate) fn ensure_wsl_engine_mtu(data_dir: &Path) {
    // A unit test must never change the WSL distro of the machine running it.
    if cfg!(test) || hub_wsl_engine(data_dir).is_none() {
        return;
    }
    let Some(distro) = wsl_engine_distro() else {
        return;
    };
    let message = match run_wsl_root_script_output(&distro, &wsl_mtu_root_script()) {
        Ok(output) if output.lines().last() == Some("mtu-raised") => format!(
            "Raised the MTU of WSL distro {distro} from {WSL_LOW_MTU} to {WSL_RAISED_MTU}, so full-size Tailscale packets get out."
        ),
        Ok(_) => return,
        Err(why) => format!("Couldn't check the MTU of WSL distro {distro}. {why}"),
    };
    let _ = append_desktop_log_for(data_dir, "wsl.engine", &message);
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::process::Command;

    const DEFAULT_ROUTE: &str = "default via 172.19.96.1 dev eth0 proto kernel ";

    fn stub(dir: &Path, name: &str, body: &str) {
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// Runs the service's script against a fake `ip` and `wslinfo`. Returns what it printed and the
    /// `ip link set` it ran, if any.
    fn run(mtu: u32, route: &str, wslinfo: &str) -> (String, Option<String>) {
        let dir = tempfile::tempdir().unwrap();
        let set = dir.path().join("set");
        stub(
            dir.path(),
            "ip",
            &format!(
                "case \"$*\" in\n  *route*) echo '{route}' ;;\n  *'link show'*) echo '2: eth0: <BROADCAST,MULTICAST,UP> mtu {mtu} qdisc mq state UP mode DEFAULT' ;;\n  *'link set'*) echo \"$*\" > '{}' ;;\nesac",
                set.display()
            ),
        );
        stub(dir.path(), "wslinfo", wslinfo);
        let output = Command::new("sh")
            .args(["-c", &wsl_mtu_script()])
            .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
            .output()
            .expect("sh runs");
        assert!(output.status.success());
        (
            String::from_utf8_lossy(&output.stdout).trim().to_string(),
            std::fs::read_to_string(&set)
                .ok()
                .map(|args| args.trim().to_string()),
        )
    }

    #[test]
    fn raises_the_mtu_wsl_sets() {
        let raised = (
            "raised".to_string(),
            Some("link set dev eth0 mtu 1360".to_string()),
        );
        assert_eq!(run(1280, DEFAULT_ROUTE, "echo nat"), raised);
        // An older WSL has no wslinfo, or one that doesn't know the option. It only has NAT.
        assert_eq!(run(1280, DEFAULT_ROUTE, "exit 1"), raised);
    }

    #[test]
    fn leaves_every_other_network_alone() {
        let kept = ("kept".to_string(), None);
        for mtu in [1200, 1360, 1400, 1500] {
            assert_eq!(run(mtu, DEFAULT_ROUTE, "echo nat"), kept, "mtu {mtu}");
        }
        // Mirrored mode: eth0 is one of Windows' own adapters, perhaps Tailscale's, which is 1280.
        assert_eq!(run(1280, DEFAULT_ROUTE, "echo mirrored"), kept);
        assert_eq!(
            run(1280, "default via 10.0.0.1 dev eth1 ", "echo nat"),
            kept
        );
        assert_eq!(run(1280, "", "echo nat"), kept);
    }

    /// The installer script against fake paths and a fake `systemctl`, twice.
    #[test]
    fn installs_the_service_once_and_respects_a_mask() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let calls = root.path().join("calls");
        let at = |path: &str| format!("{}{path}", root.path().display());
        let script = wsl_mtu_root_script()
            .replace(WSL_MTU_SCRIPT_PATH, &at(WSL_MTU_SCRIPT_PATH))
            .replace("/etc/systemd", &at("/etc/systemd"));
        stub(&bin, "ip", "case \"$*\" in *route*) echo 'default via 1.1.1.1 dev eth0 ' ;; *show*) echo '2: eth0: <UP> mtu 1280 qdisc mq' ;; esac");
        stub(&bin, "wslinfo", "echo nat");
        let install = |enabled: &str| {
            let _ = std::fs::remove_file(&calls);
            stub(
                &bin,
                "systemctl",
                &format!(
                    "echo \"$*\" >> '{}'\ncase \"$1\" in is-enabled) echo {enabled} ;; esac",
                    calls.display()
                ),
            );
            let output = Command::new("sh")
                .args(["-c", &script])
                .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                .output()
                .expect("sh runs");
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            (
                String::from_utf8_lossy(&output.stdout).trim().to_string(),
                std::fs::read_to_string(&calls).unwrap(),
            )
        };

        let (marker, systemctl) = install("masked");
        assert_eq!(marker, "mtu-off");
        assert!(!systemctl.contains("enable --now"));
        assert!(!Path::new(&at(WSL_MTU_SCRIPT_PATH)).exists());

        let (marker, systemctl) = install("disabled");
        assert_eq!(marker, "mtu-raised");
        assert!(systemctl.contains("daemon-reload"));
        assert!(systemctl.contains("enable companionhub-wsl-mtu.service"));
        assert!(systemctl.contains("enable --now companionhub-wsl-mtu.timer"));
        // What the service runs is the script, byte for byte.
        assert_eq!(
            std::fs::read_to_string(at(WSL_MTU_SCRIPT_PATH)).unwrap(),
            format!("{}\n", wsl_mtu_script())
        );
        let unit = std::fs::read_to_string(at("/etc/systemd/system/companionhub-wsl-mtu.service"))
            .unwrap();
        assert!(unit.contains("Before=docker.service"));

        let (_, systemctl) = install("enabled");
        assert!(!systemctl.contains("daemon-reload"));
    }
}
