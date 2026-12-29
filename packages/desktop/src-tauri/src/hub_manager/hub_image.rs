//! Downloading the Hub image, so that a release tag gives the image Companion Intelligence signed.
//!
//! A tag on GHCR can be moved by whoever can push there. A release's signed manifest names its image
//! by digest (docs/adr/006-signed-catalog-and-install.md), so for a release Docker pulls that digest
//! and the image gets the release's tag on this computer only. Compose never fetches the tag itself.
//! `:dev` and `:staging` move with every deploy, which signs nothing; compose pulls those as before.
//! `cihub` does the same in `scripts/lib/hub-image.ts`.

use super::lifecycle::run_compose_pull;
use super::*;
use crate::hub_env::{
    is_version_image_tag, normalize_version_tag, unquote_env_value, HUB_STACK_IMAGE_REPO,
};

/// Which release a Hub image reference names: a version, or the newest one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HubRelease {
    Version(String),
    Newest,
}

/// The release that `image` names. `None` for a channel (`:dev`), a digest, or another repository.
pub(crate) fn hub_release_of(image: &str) -> Option<HubRelease> {
    let tag = image
        .strip_prefix(HUB_STACK_IMAGE_REPO)?
        .strip_prefix(':')?;
    if tag == "latest" {
        return Some(HubRelease::Newest);
    }
    is_version_image_tag(tag).then(|| HubRelease::Version(normalize_version_tag(tag).to_string()))
}

/// What the steps below need from outside, so that tests can stand in for Docker and the network.
pub(crate) struct HubImageSteps<'a> {
    pub(crate) is_here: &'a dyn Fn() -> bool,
    /// The digest that was signed for the release.
    pub(crate) signed_digest: &'a dyn Fn(&HubRelease) -> Result<String, String>,
    /// Pulls `repository@digest`.
    pub(crate) pull: &'a dyn Fn(&str) -> Result<(), String>,
    /// Gives `repository@digest` the tag compose looks for.
    pub(crate) tag: &'a dyn Fn(&str) -> Result<(), String>,
}

/// Has a release's image here before compose looks for it. Without `refresh`, one that is here stays.
///
/// Returns what to log. When the image can't be checked or downloaded, a copy that is here still
/// starts; without one this is an error, because compose would pull the tag unchecked.
pub(crate) fn ensure_release_image(
    release: &HubRelease,
    refresh: bool,
    steps: &HubImageSteps<'_>,
) -> Result<Option<String>, String> {
    if !refresh && (steps.is_here)() {
        return Ok(None);
    }
    let download = || -> Result<String, String> {
        let pinned = format!("{HUB_STACK_IMAGE_REPO}@{}", (steps.signed_digest)(release)?);
        (steps.pull)(&pinned)?;
        (steps.tag)(&pinned)?;
        Ok(pinned)
    };
    match download() {
        Ok(pinned) => Ok(Some(format!("The Hub image is the signed one: {pinned}"))),
        Err(reason) if (steps.is_here)() => Ok(Some(format!(
            "Could not renew the Hub image, starting the copy that is here: {reason}"
        ))),
        Err(reason) => Err(format!("Couldn't download the Hub: {reason}")),
    }
}

/// [`ensure_release_image`] with Docker and the download server, for the image in the env file.
/// Does nothing for an image that isn't a release.
pub(crate) fn ensure_hub_release_image(
    compose_path: &Path,
    env_path: &Path,
    data_dir: &Path,
    refresh: bool,
) -> Result<(), String> {
    let image = hub_image_in(env_path);
    let Some(release) = hub_release_of(&image) else {
        return Ok(());
    };
    let docker = |args: &[&str]| -> Result<(), String> {
        let output = run_docker_cli_until_quiet(args)
            .map_err(|error| format!("Failed to run docker {}: {error}", args[0]))?;
        if output.status.success() {
            return Ok(());
        }
        Err(format_command_output(
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        ))
    };
    let steps = HubImageSteps {
        is_here: &|| docker(&["image", "inspect", "--format", "{{.Id}}", &image]).is_ok(),
        signed_digest: &crate::updater::signed_hub_image_digest,
        // Through compose, which reports a layer's progress. `docker pull` says nothing while one
        // downloads, so a slow connection would pass for a hung one.
        pull: &|pinned| {
            run_compose_pull(
                compose_path,
                env_path,
                data_dir,
                &[HUB_CONTAINER],
                Some(pinned),
            )
            .map_err(|error| match error {
                StackPullError::Failed(reason) => reason,
                StackPullError::Hung => hung_pull_message(std::slice::from_ref(&image)),
            })
        },
        tag: &|pinned| docker(&["tag", pinned, &image]),
    };
    let result = ensure_release_image(&release, refresh, &steps);
    if let Ok(Some(message)) | Err(message) = &result {
        let _ = append_desktop_log_for(data_dir, "hub.start", message);
    }
    result.map(|_| ()).map_err(with_view_logs_hint)
}

/// The Hub image compose starts, as the env file names it.
pub(crate) fn hub_image_in(env_path: &Path) -> String {
    parse_env_file(env_path)
        .get("CI_HUB_IMAGE")
        .map(|image| unquote_env_value(image).to_string())
        .unwrap_or_else(default_hub_image)
}
