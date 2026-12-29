//! Tests for which switch lines of the env file a launch reads and keeps.
//! Kept apart from `runtime_env.rs`, which is already past the module size budget.

use super::runtime_env::{
    both_env_paths, launch_twice_with, portal_test_data_dir, portal_test_env_lines,
};
use crate::hub_manager::{ensure_runtime_env_state_for_portal, DatabaseFiles};
use crate::portal_url::resolve_portal_url_at;

/// Each switch a launch keeps, with the value it writes back.
const KEPT_SWITCHES: [(&str, &str); 17] = [
    ("TAILSCALE_SERVE_USER_DISABLED", "true"),
    ("MCP_ENABLED", "false"),
    ("HUB_ORG_ACCESS", "off"),
    ("HUB_POOL_USER_DISABLED", "true"),
    ("HUB_POOL_OUTBOUND_DISABLED", "true"),
    ("HUB_POOL_INBOUND_DISABLED", "true"),
    ("HUB_POOL_THROUGHPUT_PLACEMENT", "off"),
    ("HUB_POOL_CONTENTION_PLACEMENT", "off"),
    ("CI_HUB_INFERENCE_SUPERVISION_DISABLED", "true"),
    ("AGENT_WEBHOOK_ENABLED", "false"),
    ("CI_LOCAL_ONLY", "true"),
    ("CI_TELEMETRY", "off"),
    ("SENTRY_ENABLE_METRICS", "false"),
    ("SENTRY_ENABLE_LOGS", "false"),
    ("SENTRY_TRACES_SAMPLE_RATE", "0"),
    ("DEMO_MODE", "true"),
    ("DISABLE_PASSWORD_RESET", "true"),
];

fn lines_naming<'a>(env: &'a str, key: &str) -> Vec<&'a str> {
    env.lines()
        .filter(|line| {
            line.strip_prefix(key)
                .is_some_and(|rest| rest.starts_with('='))
        })
        .collect()
}

#[test]
fn parse_env_file_reads_an_exported_line_as_compose_does() {
    let tempdir = tempfile::tempdir().expect("tempdir");
    let path = tempdir.path().join(".env");
    std::fs::write(
        &path,
        "export KEY1=one\nexport   KEY2=\"two\"  # note\n\texport KEY3 = three\r\n  export KEY4=four  \n# export KEY5=five\nexport KEY6\nexportKEY7=seven\nexport=eight\nexport export=nine\n",
    )
    .expect("write env");

    let env = crate::hub_manager::parse_env_file(&path);

    assert_eq!(env.get("KEY1").map(String::as_str), Some("one"));
    assert_eq!(env.get("KEY2").map(String::as_str), Some("\"two\"  # note"));
    assert_eq!(env.get("KEY3").map(String::as_str), Some("three"));
    assert_eq!(env.get("KEY4").map(String::as_str), Some("four"));
    assert!(!env.contains_key("KEY5") && !env.contains_key("KEY6"));
    assert_eq!(env.get("exportKEY7").map(String::as_str), Some("seven"));
    assert_eq!(env.get("export").map(String::as_str), Some("nine"));
    assert!(env.keys().all(|key| !key.starts_with("export ")), "{env:?}");
}

#[test]
fn a_launch_keeps_every_switch_written_with_export() {
    // Compose and dotenv accept `export KEY=value`; a launch that read the key as `export KEY` dropped
    // the line and the switch came back on.
    for (key, off) in KEPT_SWITCHES {
        for setting in [
            format!("export {key}={off}"),
            format!("export   {key}={off}      # note"),
            format!("export {key}=\"{off}\""),
            format!("export {key} = {off}"),
        ] {
            let (_tempdir, first, relaunched) = launch_twice_with(&format!("{setting}\n"));
            for content in [&first, &relaunched] {
                assert_eq!(
                    lines_naming(content, key),
                    [format!("{key}={off}")],
                    "{setting}: {content}"
                );
                assert!(!content.contains("export"), "{setting}: {content}");
            }
        }
    }
}

#[test]
fn a_launch_still_drops_an_exported_switch_that_turns_something_on() {
    for (key, on) in [
        ("HUB_POOL_USER_DISABLED", "false"),
        ("CI_TELEMETRY", "on"),
        ("SENTRY_TRACES_SAMPLE_RATE", "0.5"),
        ("DEMO_MODE", "false"),
    ] {
        let (_tempdir, _first, relaunched) = launch_twice_with(&format!("export {key}={on}\n"));
        assert!(
            lines_naming(&relaunched, key).is_empty(),
            "{key}={on}: {relaunched}"
        );
    }
}

#[test]
fn a_launch_keeps_an_explicit_no_for_the_password_reset_block() {
    // The Hub reads an unset DISABLE_PASSWORD_RESET as true, so unlike the other switches the value
    // that is not the restriction is the one that has to be written back to take effect.
    for (setting, kept) in [
        ("DISABLE_PASSWORD_RESET=false", "false"),
        ("DISABLE_PASSWORD_RESET=False", "false"),
        ("DISABLE_PASSWORD_RESET=0", "false"),
        (
            "DISABLE_PASSWORD_RESET=\"false\"  # let people reset their password",
            "false",
        ),
        ("export DISABLE_PASSWORD_RESET=false", "false"),
        ("DISABLE_PASSWORD_RESET=TRUE", "true"),
    ] {
        let (_tempdir, first, relaunched) = launch_twice_with(&format!("{setting}\n"));
        for content in [&first, &relaunched] {
            assert_eq!(
                lines_naming(content, "DISABLE_PASSWORD_RESET"),
                [format!("DISABLE_PASSWORD_RESET={kept}")],
                "{setting}: {content}"
            );
        }
    }
}

#[test]
fn a_launch_writes_no_password_reset_line_when_the_operator_gave_no_answer() {
    for setting in [
        "DISABLE_PASSWORD_RESET=",
        "DISABLE_PASSWORD_RESET=maybe",
        "# DISABLE_PASSWORD_RESET=false",
    ] {
        let (_tempdir, _first, relaunched) = launch_twice_with(&format!("{setting}\n"));
        assert!(
            lines_naming(&relaunched, "DISABLE_PASSWORD_RESET").is_empty(),
            "{setting}: {relaunched}"
        );
    }
}

#[test]
fn when_the_two_env_files_disagree_the_primary_one_decides() {
    // The desktop keeps a primary env file (the one Compose reads) and a copy. A switch in only one
    // of them is written to both; when both name it, the primary's value counts.
    let switch = "HUB_POOL_USER_DISABLED=true";
    for (primary, compat, kept) in [
        ("", "HUB_POOL_USER_DISABLED=true\n", true),
        ("HUB_POOL_USER_DISABLED=true\n", "", true),
        (
            "HUB_POOL_USER_DISABLED=true      # leave the pool entirely\n",
            "HUB_POOL_USER_DISABLED=false\n",
            true,
        ),
        (
            "HUB_POOL_USER_DISABLED=false\n",
            "HUB_POOL_USER_DISABLED=true      # leave the pool entirely\n",
            false,
        ),
    ] {
        let (_tempdir, data_dir) = portal_test_data_dir();
        let [primary_path, compat_path] = both_env_paths(&data_dir);
        std::fs::write(
            &primary_path,
            format!("{}{primary}", portal_test_env_lines()),
        )
        .expect("write primary env");
        std::fs::write(&compat_path, compat).expect("write compat env");

        ensure_runtime_env_state_for_portal(
            &data_dir,
            &primary_path,
            DatabaseFiles::MadeBy(14),
            &resolve_portal_url_at(None),
        )
        .expect("launch");

        let written = std::fs::read_to_string(&primary_path).expect("read primary env");
        assert_eq!(
            std::fs::read_to_string(&compat_path).expect("read compat env"),
            written,
            "both env files must carry the same lines"
        );
        assert_eq!(
            lines_naming(&written, "HUB_POOL_USER_DISABLED"),
            if kept { vec![switch] } else { vec![] },
            "primary {primary:?}, copy {compat:?}: {written}"
        );
    }
}

#[test]
fn launch_and_upgrade_replace_stale_tailnet_binds_with_loopback_without_a_local_interface() {
    for ip in ["0.0.0.0", "192.168.0.1", "100.77.0.1"] {
        let (_dir, first, second) = launch_twice_with(&format!("HUB_TAILNET_IP={ip}\n"));
        for env in [first, second] {
            assert_eq!(
                lines_naming(&env, "HUB_TAILNET_IP"),
                ["HUB_TAILNET_IP=127.0.0.1"]
            );
        }
    }
}
