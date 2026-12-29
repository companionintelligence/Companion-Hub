//! Tests for the `hub_image` module.

use std::cell::RefCell;

use crate::hub_env::HUB_STACK_IMAGE_REPO;
use crate::hub_manager::{ensure_release_image, hub_release_of, services_besides_hub};
use crate::hub_manager::{HubImageSteps, HubRelease};

#[test]
fn a_release_is_a_version_tag_or_latest_of_our_own_repository() {
    let of = |tag: &str| hub_release_of(&format!("{HUB_STACK_IMAGE_REPO}{tag}"));
    let version = |version: &str| Some(HubRelease::Version(version.to_string()));
    assert_eq!(of(":0.3.30"), version("0.3.30"));
    assert_eq!(of(":v0.3.30"), version("0.3.30"));
    assert_eq!(of(":0.3.30-rc.1"), version("0.3.30-rc.1"));
    assert_eq!(of(":latest"), Some(HubRelease::Newest));
    for other in [
        ":dev",
        ":staging",
        "-fork:0.3.30",
        "@sha256:dd",
        ":0.3.30@sha256:dd",
    ] {
        assert_eq!(of(other), None, "{other}");
    }
    assert_eq!(hub_release_of("ghcr.io/somebody/ci-hub:0.3.30"), None);
}

#[test]
fn compose_pulls_every_service_but_the_hub() {
    assert_eq!(
        services_besides_hub("ci-hub-db\nci-hub\nci-hub-queue\n"),
        ["ci-hub-db", "ci-hub-queue"]
    );
}

/// Runs the download with the given step failing, and returns the result with what Docker was asked.
fn download(
    refresh: bool,
    here: bool,
    failing: &str,
) -> (Result<Option<String>, String>, Vec<String>) {
    let calls = RefCell::new(Vec::new());
    let step = |name: &str, pinned: &str| {
        calls.borrow_mut().push(format!("{name} {pinned}"));
        if name == failing {
            Err(format!("{name} failed"))
        } else {
            Ok(())
        }
    };
    let result = ensure_release_image(
        &HubRelease::Version("0.3.30".to_string()),
        refresh,
        &HubImageSteps {
            is_here: &|| here,
            signed_digest: &|_| match failing {
                "check" => Err("check failed".to_string()),
                _ => Ok("sha256:dd".to_string()),
            },
            pull: &|pinned| step("pull", pinned),
            tag: &|pinned| step("tag", pinned),
        },
    );
    (result, calls.into_inner())
}

#[test]
fn a_release_is_pulled_by_its_signed_digest_and_then_tagged() {
    let pinned = format!("{HUB_STACK_IMAGE_REPO}@sha256:dd");
    let expected = vec![format!("pull {pinned}"), format!("tag {pinned}")];
    // Refreshed even when the tag is here, and fetched when it isn't.
    for (refresh, here) in [(true, true), (true, false), (false, false)] {
        let (result, calls) = download(refresh, here, "");
        assert!(result
            .expect("downloaded")
            .expect("logged")
            .contains(&pinned));
        assert_eq!(calls, expected, "refresh={refresh} here={here}");
    }
    assert_eq!(download(false, true, ""), (Ok(None), vec![]));
}

#[test]
fn without_a_signed_image_only_a_copy_that_is_here_starts() {
    for failing in ["check", "pull", "tag"] {
        let (result, _) = download(true, true, failing);
        let message = result
            .expect("the copy that is here starts")
            .expect("logged");
        assert!(message.contains(&format!("{failing} failed")), "{message}");

        let (result, _) = download(true, false, failing);
        let message = result.expect_err("compose would pull the tag unchecked");
        assert!(message.contains(&format!("{failing} failed")), "{message}");
    }
    assert_eq!(download(true, false, "check").1, Vec::<String>::new());
}
