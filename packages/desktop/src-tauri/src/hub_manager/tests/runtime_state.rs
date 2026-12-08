//! Tests for the `runtime_state` module.

#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::hub_manager::*;

/// Through the path, not the process: the Docker host `host_docker_socket_path` reads is process-wide
/// (the engine pin, then the environment), and a test that set `DOCKER_HOST` and cleared the pin lost
/// to any test pinning the machine's own engine in between (Companion-Hub#1833). The environment
/// lookup has its own test in `docker_engine`.
#[test]
fn prefers_docker_host_unix_socket_path() {
    assert_eq!(
        host_docker_socket_path_for(Some("unix:///tmp/ci-hub-docker.sock")),
        PathBuf::from("/tmp/ci-hub-docker.sock")
    );
}

#[test]
fn falls_back_to_a_local_socket_for_a_docker_host_that_is_not_one() {
    for docker_host in [None, Some("tcp://10.0.0.5:2376"), Some("unix://")] {
        let path = host_docker_socket_path_for(docker_host);
        assert!(
            path.to_string_lossy().ends_with("docker.sock"),
            "{docker_host:?} gave {}",
            path.display()
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn reads_current_docker_context_from_config_fixture() {
    let fixture = r#"{ "currentContext": "desktop-linux" }"#;
    let (_tmp_home, docker_dir) = write_docker_config_fixture(fixture);

    assert_eq!(
        current_docker_context_name(Some(&docker_dir)),
        Some("desktop-linux".to_string())
    );
}

#[cfg(target_os = "linux")]
#[test]
fn ignores_default_docker_context_name() {
    let fixture = r#"{ "currentContext": "default" }"#;
    let (_tmp_home, docker_dir) = write_docker_config_fixture(fixture);

    assert_eq!(current_docker_context_name(Some(&docker_dir)), None);
}

#[cfg(not(target_os = "windows"))]
#[test]
fn parses_docker_socket_stat_output() {
    assert_eq!(parse_docker_socket_uid_gid("0:0"), Some((0, 0)));
    assert_eq!(parse_docker_socket_uid_gid("0:998\n"), Some((0, 998)));
    assert_eq!(parse_docker_socket_uid_gid("bad"), None);
}

#[cfg(unix)]
#[test]
fn host_container_uid_gid_matches_current_process_on_unix() {
    let (uid, gid) = host_container_uid_gid();
    assert_eq!(uid, unsafe { libc::getuid() });
    assert_eq!(gid, unsafe { libc::getgid() });
}

#[test]
fn detects_docker_missing_resource_messages() {
    assert!(crate::hub_manager::is_docker_missing_resource_message(
        "Error response from daemon: No such container: traefik"
    ));
    assert!(crate::hub_manager::is_docker_missing_resource_message(
        "Error response from daemon: No such object: traefik"
    ));
    assert!(!crate::hub_manager::is_docker_missing_resource_message(
        "permission denied while trying to connect"
    ));
}

#[cfg(unix)]
fn mode_of(path: &std::path::Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .expect("metadata")
        .permissions()
        .mode()
        & 0o777
}

#[cfg(unix)]
fn state_file_with_mode(dir: &std::path::Path, name: &str, mode: u32) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(name);
    std::fs::write(&path, b"{}").expect("write");
    // set_permissions, not a create mode: that one is masked by the umask, and 0o666 is the point.
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).expect("chmod");
    path
}

#[cfg(unix)]
#[test]
fn seeds_settings_json_owner_only() {
    let dir = tempfile::tempdir().expect("tempdir");
    let settings = dir.path().join("settings.json");

    seed_settings_json(&settings).expect("seed");

    assert_eq!(std::fs::read_to_string(&settings).unwrap(), "{}");
    assert_eq!(mode_of(&settings), 0o600);
}

#[cfg(unix)]
#[test]
fn restricts_world_writable_credential_file_to_owner_only() {
    // core-2's settings.json was 0666 while holding the device keys.
    let dir = tempfile::tempdir().expect("tempdir");
    let settings = state_file_with_mode(dir.path(), "settings.json", 0o666);

    assert_eq!(restrict_private_state_file(&settings), Some(0o666));
    assert_eq!(mode_of(&settings), 0o600);
    // Already private: nothing to do, nothing reported.
    assert_eq!(restrict_private_state_file(&settings), None);
}

#[cfg(unix)]
#[test]
fn restricting_never_adds_a_bit() {
    let dir = tempfile::tempdir().expect("tempdir");
    let read_only = state_file_with_mode(dir.path(), "seed", 0o400);
    let owner_read_world_write = state_file_with_mode(dir.path(), "settings.json", 0o422);

    assert_eq!(restrict_private_state_file(&read_only), None);
    assert_eq!(mode_of(&read_only), 0o400);
    // 0o422 & 0o600 = 0o400: the owner does not gain the write bit it lacked.
    assert_eq!(
        restrict_private_state_file(&owner_read_world_write),
        Some(0o422)
    );
    assert_eq!(mode_of(&owner_read_world_write), 0o400);
}

#[cfg(unix)]
#[test]
fn write_private_file_creates_an_owner_only_file() {
    let dir = tempfile::tempdir().expect("tempdir");
    let env = dir.path().join(".env.dev");

    write_private_file(&env, "JWT_SECRET=x\n").expect("write");

    assert_eq!(std::fs::read_to_string(&env).unwrap(), "JWT_SECRET=x\n");
    assert_eq!(mode_of(&env), 0o600);
}

#[cfg(unix)]
#[test]
fn write_private_file_restricts_an_env_file_left_at_the_umask_mode() {
    // `std::fs::write` keeps a file's mode, so both env files stayed 0o664 with the Hub secrets in them.
    let dir = tempfile::tempdir().expect("tempdir");
    let env = state_file_with_mode(dir.path(), ".env", 0o664);

    write_private_file(&env, "POSTGRES_PASSWORD=y\n").expect("write");

    assert_eq!(
        std::fs::read_to_string(&env).unwrap(),
        "POSTGRES_PASSWORD=y\n"
    );
    assert_eq!(mode_of(&env), 0o600);
}

#[cfg(unix)]
#[test]
fn restricting_a_missing_file_is_a_no_op() {
    let dir = tempfile::tempdir().expect("tempdir");
    assert_eq!(restrict_private_state_file(&dir.path().join("seed")), None);
}

// The exact strings, which `bindMountHealScript`'s tests in
// scripts/__tests__/heal-hub-bind-mounts.test.ts pin too: the two heals must stay the same script.
#[cfg(not(target_os = "windows"))]
#[test]
fn docker_permission_repair_leaves_the_update_listener_token_alone() {
    let script = bind_mount_heal_script(1000, 1000, &["update-listener.token"]);

    let walk = "find /mnt ! -path '/mnt/update-listener.token'";
    assert_eq!(
        script,
        format!(
            "{walk} -exec chown -h 1000:1000 {{}} + 2>/dev/null || true; \
             if [ \"$(stat -c %u /mnt 2>/dev/null)\" = \"1000\" ]; then {walk} ! -type l -exec chmod u+rwX,g+rwX,o-w {{}} + 2>/dev/null || true; \
             else {walk} ! -type l -exec chmod u+rwX,g+rwX,o+rwX {{}} + 2>/dev/null || {walk} ! -type l -exec chmod a+rwX {{}} + 2>/dev/null || true; fi"
        )
    );
    // Nothing recursive that would reach the token.
    assert!(!script.contains(" -R "));
}

#[cfg(not(target_os = "windows"))]
#[test]
fn docker_permission_repair_with_nothing_to_keep_is_the_recursive_one() {
    assert_eq!(
        bind_mount_heal_script(1000, 1000, &[]),
        "chown -R 1000:1000 /mnt 2>/dev/null || true; \
         if [ \"$(stat -c %u /mnt 2>/dev/null)\" = \"1000\" ]; then chmod -R u+rwX,g+rwX,o-w /mnt 2>/dev/null || true; \
         else chmod -R u+rwX,g+rwX,o+rwX /mnt 2>/dev/null || chmod -R a+rwX /mnt 2>/dev/null || true; fi"
    );
}

/// The Hub rewrites both Traefik files on every boot (`AppService.copyAssets`) with LF line endings,
/// and its write adds a newline to a file that already ends with one. A Windows build embeds the
/// seeds with the CRLF line endings of the checkout it was built from. Neither changes what Traefik
/// reads, and counting either as a change recreated Traefik and the whole Hub on every launch
/// (Companion-Hub#1931).
#[test]
fn a_launch_leaves_traefik_files_alone_that_differ_only_in_line_endings() {
    fn with_lf(text: &str) -> String {
        text.replace("\r\n", "\n")
    }
    fn as_the_hub_writes_it(seed: &str) -> String {
        format!("{}\n", with_lf(seed))
    }
    fn as_a_windows_build_writes_it(seed: &str) -> String {
        with_lf(seed).replace('\n', "\r\n")
    }

    let tempdir = tempfile::tempdir().expect("tempdir");
    let data_dir = tempdir.path();
    prepare_traefik_runtime_state(data_dir).expect("first launch");
    let seeds = [
        (TRAEFIK_CONFIG_FILE, seeded_traefik_config_contents()),
        (
            TRAEFIK_DYNAMIC_FILE,
            TRAEFIK_DYNAMIC_CONFIG_SEED.to_string(),
        ),
    ];

    for rewrite in [as_the_hub_writes_it, as_a_windows_build_writes_it] {
        for (file, seed) in &seeds {
            std::fs::write(data_dir.join(file), rewrite(seed)).expect("rewrite");
        }

        let result = prepare_traefik_runtime_state(data_dir).expect("next launch");

        assert!(!result.changed, "no change, so nothing to recreate");
        for (file, seed) in &seeds {
            assert_eq!(
                std::fs::read_to_string(data_dir.join(file)).expect("read"),
                rewrite(seed),
                "{file} is left as it was"
            );
        }
    }
}

/// The Hub's own update moves only its image, so it can run a release whose `dynamic.yml` differs
/// from the one compiled into this build, and it writes its own on every boot. Putting this build's
/// seed back over it recreated Traefik and the whole stack at every launch, and the Hub then wrote
/// its file again (Companion-Hub#1931). The file the Hub wrote is the one Traefik should read.
#[test]
fn a_launch_leaves_a_traefik_file_alone_that_another_hub_release_wrote() {
    let tempdir = tempfile::tempdir().expect("tempdir");
    let data_dir = tempdir.path();
    prepare_traefik_runtime_state(data_dir).expect("first launch");
    let dynamic = data_dir.join(TRAEFIK_DYNAMIC_FILE);
    // Built here rather than from the seed, so it differs from the seed whatever the seed says.
    let from_another_release = "http:\n  middlewares:\n    from-another-release:\n      headers:\n        customResponseHeaders:\n          X-Hub-Release: \"another\"\n";
    assert_ne!(from_another_release, TRAEFIK_DYNAMIC_CONFIG_SEED);
    std::fs::write(&dynamic, &from_another_release).expect("write the Hub's dynamic.yml");

    let result = prepare_traefik_runtime_state(data_dir).expect("next launch");

    assert!(!result.changed, "nothing to recreate");
    assert_eq!(
        std::fs::read_to_string(&dynamic).expect("read"),
        from_another_release
    );
}

#[test]
fn a_launch_still_seeds_a_traefik_file_that_is_empty() {
    let tempdir = tempfile::tempdir().expect("tempdir");
    let data_dir = tempdir.path();
    prepare_traefik_runtime_state(data_dir).expect("first launch");
    let dynamic = data_dir.join(TRAEFIK_DYNAMIC_FILE);
    std::fs::write(&dynamic, "\r\n").expect("empty the dynamic.yml");

    let result = prepare_traefik_runtime_state(data_dir).expect("next launch");

    assert!(result.changed);
    assert_eq!(
        std::fs::read_to_string(&dynamic).expect("read"),
        TRAEFIK_DYNAMIC_CONFIG_SEED
    );
}

/// A Hub data folder in a temp dir, with the files a running Hub holds open. One level down, since
/// the bind-mount setup makes the tunnel folder beside the data folder.
fn data_dir_with_hub_files() -> (tempfile::TempDir, PathBuf) {
    let tempdir = tempfile::tempdir().expect("tempdir");
    let data_dir = tempdir.path().join("companion-hub");
    for (subdir, file) in HUB_STALE_ROOT_OWNED_FILES {
        std::fs::create_dir_all(data_dir.join(subdir)).expect("subdir");
        std::fs::write(data_dir.join(subdir).join(file), "written by the Hub\n").expect("file");
    }
    (tempdir, data_dir)
}

fn hub_files_left(data_dir: &std::path::Path) -> Vec<String> {
    HUB_STALE_ROOT_OWNED_FILES
        .iter()
        .filter(|(subdir, file)| data_dir.join(subdir).join(file).exists())
        .map(|(subdir, file)| format!("{subdir}/{file}"))
        .collect()
}

/// Every launch prepares the bind mounts, usually with the Hub already running. It deleted
/// `logs/app.log` and `logs/error.log`, and the Hub went on writing to the deleted files, so
/// nothing it logged reached the logs folder until it restarted (Companion-Hub#2722).
#[test]
fn a_launch_leaves_the_running_hubs_logs_alone() {
    let (_tempdir, data_dir) = data_dir_with_hub_files();

    prepare_host_bind_mounts(&data_dir).expect("prepare bind mounts");

    assert_eq!(
        hub_files_left(&data_dir),
        ["state/.env.resolved", "logs/app.log", "logs/error.log"]
    );
    assert_eq!(
        std::fs::read_to_string(data_dir.join("logs").join("app.log")).expect("app.log"),
        "written by the Hub\n"
    );
}

/// The files an old root-owned container left, which the Hub running as this user can't write,
/// go on the way to a start. Not while the Hub may be running: then they are its open logs.
#[test]
fn stale_root_owned_files_go_only_while_the_hub_is_down() {
    let (_tempdir, data_dir) = data_dir_with_hub_files();
    let roots = |_: &std::path::Path| true;

    assert!(remove_stale_files(&data_dir, roots, || true).is_empty());
    assert_eq!(hub_files_left(&data_dir).len(), 3, "the Hub may be up");

    assert_eq!(remove_stale_files(&data_dir, roots, || false).len(), 3);
    assert!(hub_files_left(&data_dir).is_empty(), "the Hub is down");
}

/// A file this user can write is the Hub's own, wherever the Hub runs, and Docker isn't asked about
/// the Hub at all. On Windows that is every file: NTFS keeps no Linux owners.
#[test]
fn files_this_user_can_write_are_never_stale() {
    let (_tempdir, data_dir) = data_dir_with_hub_files();

    remove_stale_root_owned_files(&data_dir, || {
        panic!("asked whether the Hub is up with nothing to remove")
    });

    assert_eq!(hub_files_left(&data_dir).len(), 3);
}
