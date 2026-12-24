//! Keeps the app's working folder out of its install folder on Windows.
//!
//! The Start menu shortcut starts the app in its install folder, and every program the app starts
//! works in the app's folder unless told otherwise. Windows doesn't delete a folder a running
//! program works in. The WSL keepalive (`hub_manager/wsl.rs`) outlives the app, and so can Docker
//! Desktop, the update listener and the model runners, so uninstalling left
//! `%LOCALAPPDATA%\Companion Hub` behind, empty.

use std::path::Path;

/// Moves to the user's home folder when the app works in its install folder or below. Started
/// anywhere else, a terminal above all, it stays there. Call it before anything starts a program.
#[cfg(windows)]
pub fn leave_install_folder() {
    let exe = std::env::current_exe().ok();
    if let (Some(install), Some(home)) = (exe.as_deref().and_then(Path::parent), dirs::home_dir()) {
        leave_folder(install, &home);
    }
}

/// Best effort: a folder that can't be read or entered leaves the working folder as it was.
fn leave_folder(folder: &Path, destination: &Path) {
    // Canonical, so that case, short names and links don't hide that it's the same folder.
    let (Ok(current), Ok(folder)) = (
        std::env::current_dir().and_then(std::fs::canonicalize),
        std::fs::canonicalize(folder),
    ) else {
        return;
    };
    if current.starts_with(folder) {
        let _ = std::env::set_current_dir(destination);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;

    const FOLDER: &str = "CI_HUB_TEST_LEAVE_FOLDER";
    const DESTINATION: &str = "CI_HUB_TEST_LEAVE_DESTINATION";

    /// Not a check of its own: `folder_after` runs it in a process of its own, because the working
    /// folder belongs to the whole process and the other tests run beside this one.
    #[test]
    fn child_leaves_the_folder() {
        let (Some(folder), Some(destination)) =
            (std::env::var_os(FOLDER), std::env::var_os(DESTINATION))
        else {
            return;
        };
        leave_folder(Path::new(&folder), Path::new(&destination));
        println!("cwd={}", std::env::current_dir().unwrap().display());
    }

    /// Where a process started in `start` works after leaving `folder` for `destination`.
    fn folder_after(start: &Path, folder: &Path, destination: &Path) -> PathBuf {
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "working_dir::tests::child_leaves_the_folder",
                "--nocapture",
            ])
            .env(FOLDER, folder)
            .env(DESTINATION, destination)
            .current_dir(start)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let after = stdout
            .lines()
            .find_map(|line| line.split_once("cwd=").map(|(_, path)| path))
            .unwrap_or_else(|| panic!("the child printed no folder: {stdout}"));
        std::fs::canonicalize(after.trim_end()).unwrap()
    }

    #[test]
    fn leaves_the_install_folder_and_folders_inside_it_and_stays_anywhere_else() {
        let root = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(root.path()).unwrap();
        let install = root.join("Companion Hub");
        let home = root.join("home");
        // Its name starts with the install folder's.
        let beside = root.join("Companion Hub 2");
        for folder in [&install.join("bin"), &home, &beside] {
            std::fs::create_dir_all(folder).unwrap();
        }

        assert_eq!(folder_after(&install, &install, &home), home);
        assert_eq!(folder_after(&install.join("bin"), &install, &home), home);
        assert_eq!(folder_after(&beside, &install, &home), beside);
        assert_eq!(folder_after(&root, &install, &home), root);
        // Nowhere to go: it stays rather than fails.
        assert_eq!(
            folder_after(&install, &install, &root.join("missing")),
            install
        );
    }

    #[test]
    fn the_app_leaves_its_install_folder_before_it_starts_anything() {
        let main = include_str!("main.rs");
        let body = &main[main.find("\nfn main() {").unwrap()..];
        let leave = body.find("working_dir::leave_install_folder();").unwrap();
        for later in [
            "updater::run_update_cli(",
            "updater::run_update_listener();",
            "run_detached_mode()",
            "\n    run();",
        ] {
            assert!(leave < body.find(later).unwrap(), "{later} comes first");
        }
    }
}
