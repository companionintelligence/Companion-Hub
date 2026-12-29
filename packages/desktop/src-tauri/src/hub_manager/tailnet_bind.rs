//! The optional second Hub API bind belongs to this host's Tailscale interface.
//! Never reuse an address from a previous launch or the caller's environment.

use std::net::Ipv4Addr;

pub(super) fn api_bind() -> Ipv4Addr {
    #[cfg(all(target_os = "linux", not(test)))]
    if let Some(address) = local_tailnet_ip() {
        return address;
    }
    Ipv4Addr::LOCALHOST
}

#[cfg(all(target_os = "linux", not(test)))]
fn local_tailnet_ip() -> Option<Ipv4Addr> {
    use crate::docker_engine::{pinned_engine, DockerEngineKind};

    // The engine is selected before start. A VM or remote daemon can't bind
    // this machine's interface. Resolve symlinks away from Desktop sockets.
    let engine = pinned_engine()?;
    if !matches!(
        engine.kind,
        DockerEngineKind::System | DockerEngineKind::Rootless | DockerEngineKind::Other
    ) {
        return None;
    }
    let socket = std::fs::canonicalize(engine.docker_host.strip_prefix("unix://")?).ok()?;
    if !native_socket(socket.to_str()?) {
        return None;
    }
    let ip = ["/usr/sbin/ip", "/usr/bin/ip", "/sbin/ip", "/bin/ip"]
        .into_iter()
        .find(|path| std::path::Path::new(path).is_file())?;
    let result = std::process::Command::new(ip)
        .args(["-o", "-4", "addr", "show", "dev", "tailscale0", "up"])
        .output()
        .ok()?;
    if !result.status.success() {
        return None;
    }
    let address = tailscale_address(std::str::from_utf8(&result.stdout).ok()?)?;
    // A forwarded Unix socket can still belong to another host or a VM.
    let host = std::fs::read_to_string("/proc/sys/kernel/hostname").ok()?;
    let info = super::docker_command()
        .args(["info", "--format", "{{.Name}}"])
        .output()
        .ok()?;
    let daemon = std::str::from_utf8(&info.stdout).ok()?.trim();
    (info.status.success() && !daemon.is_empty() && daemon == host.trim()).then_some(address)
}

#[cfg(any(target_os = "linux", test))]
fn native_socket(path: &str) -> bool {
    matches!(path, "/run/docker.sock" | "/var/run/docker.sock")
        || path
            .strip_prefix("/run/user/")
            .and_then(|rest| rest.strip_suffix("/docker.sock"))
            .is_some_and(|uid| !uid.is_empty() && uid.bytes().all(|ch| ch.is_ascii_digit()))
}

#[cfg(any(target_os = "linux", test))]
fn tailscale_address(output: &str) -> Option<Ipv4Addr> {
    output.lines().find_map(|line| {
        let mut fields = line.split_ascii_whitespace().skip(1);
        if fields.next()? != "tailscale0" || fields.next()? != "inet" {
            return None;
        }
        let address = fields
            .next()?
            .strip_suffix("/32")?
            .parse::<Ipv4Addr>()
            .ok()?;
        matches!(address.octets(), [100, 64..=127, _, _]).then_some(address)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_native_docker_sockets() {
        for path in [
            "/run/docker.sock",
            "/var/run/docker.sock",
            "/run/user/1000/docker.sock",
        ] {
            assert!(native_socket(path), "{path}");
        }
        for path in [
            "ssh://server",
            "tcp://127.0.0.1:2375",
            "/home/user/.docker/desktop/docker.sock",
            "/run/user/1000/podman/docker.sock",
            "/run/user//docker.sock",
        ] {
            assert!(!native_socket(path), "{path}");
        }
    }

    #[test]
    fn requires_tailscale_interface_and_a_single_host_in_the_shared_range() {
        for ip in ["100.64.0.1", "100.127.255.254"] {
            let line = format!("5: tailscale0    inet {ip}/32 scope global tailscale0");
            assert_eq!(tailscale_address(&line), ip.parse::<Ipv4Addr>().ok());
        }
        for line in [
            "",
            "5: eth0 inet 100.71.0.1/32",
            "5: tailscale0 inet 0.0.0.0/32",
            "5: tailscale0 inet 192.168.0.1/32",
            "5: tailscale0 inet 100.63.255.255/32",
            "5: tailscale0 inet 100.128.0.1/32",
            "5: tailscale0 inet 100.95.0.1/24",
            "5: tailscale0 inet6 ::1/128",
        ] {
            assert_eq!(tailscale_address(line), None, "{line}");
        }
        assert_eq!(api_bind(), Ipv4Addr::LOCALHOST);
    }
}
