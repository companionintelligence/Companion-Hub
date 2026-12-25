//! Which PostgreSQL the Hub's database starts on.
//!
//! PostgreSQL starts only on files its own major version made. So what is in the database's volume
//! decides, not the env file: that can be lost, written anew, or left over from a Hub that was
//! reset. A Hub without a database yet gets [`NEW_HUB_POSTGRES_VERSION`]. The answer goes into the
//! env file, where every compose call reads it. `cihub` decides the same way, in
//! `scripts/lib/postgres-version.ts`.

use super::quiet_watch::{run_until_quiet, WatchedRun};
use super::*;
use crate::docker_engine::HUB_IDENTITY_VOLUME;
use std::collections::HashMap;
use std::process::Output;

pub(crate) const POSTGRES_VERSION_KEY: &str = "CI_HUB_POSTGRES_VERSION";
/// What a database that doesn't exist yet is made with. 18 would need more than a new number here:
/// its image keeps the data in another folder than the one compose mounts the volume at.
pub(crate) const NEW_HUB_POSTGRES_VERSION: i32 = 17;
/// What `docker-compose.prod.yml` falls back to. It made every database from before the variable,
/// so an env file says nothing about this version.
pub(crate) const DEFAULT_POSTGRES_VERSION: i32 = 14;

/// Reads the volume. Any image with a shell would do. This one runs in every Hub whatever its
/// database's version, so a Hub that has run before needs no download for it.
const READER_IMAGE: &str = "rabbitmq:4-alpine";
/// How long the reader may say nothing. It takes a second, unless its image has to be downloaded.
const READER_QUIET_LIMIT: Duration = Duration::from_secs(3 * 60);
/// Answers with its exit status, which the WSL engine keeps while it loses what `docker run` prints:
/// the major version in `PG_VERSION`, 3 for a folder with nothing in it, anything else for no answer.
const READ_VERSION_SCRIPT: &str = r#"[ -s "$1/PG_VERSION" ] && exit "$(cat "$1/PG_VERSION")"; files=$(ls -A "$1") || exit 4; [ -n "$files" ] && exit 4; exit 3"#;
const NOTHING_IN_FOLDER: i32 = 3;

/// What made the files the Hub's database runs on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DatabaseFiles {
    /// There is no database yet.
    None,
    /// The major version of the PostgreSQL that made them.
    MadeBy(i32),
    /// Docker didn't answer, or the files don't say.
    Unknown,
}

/// The versions that number themselves with one number, as PostgreSQL has done since 10. Docker's
/// own exit statuses are outside this range.
fn is_major_version(version: &i32) -> bool {
    (10..=99).contains(version)
}

/// The docker CLI for [`read_database_files`], stopped once it has said nothing for the limit.
pub(crate) fn run_docker_cli_until_quiet(args: &[&str]) -> std::io::Result<Output> {
    let mut command = docker_command();
    command.args(args);
    match run_until_quiet(command, READER_QUIET_LIMIT)? {
        WatchedRun::Finished {
            status,
            stdout,
            stderr,
        } => Ok(Output {
            status,
            stdout: stdout.into_bytes(),
            stderr: stderr.into_bytes(),
        }),
        WatchedRun::WentQuiet { .. } => Err(std::io::ErrorKind::TimedOut.into()),
    }
}

/// Looks at the database's volume, without making one: `docker run -v` creates a volume it doesn't
/// find, so the volume is looked up first. The filter only keeps that list short: engines differ in
/// whether it is a pattern or plain text, so the whole name is compared here.
pub(crate) fn read_database_files(docker: DockerCli) -> DatabaseFiles {
    let filter = format!("name={HUB_IDENTITY_VOLUME}");
    match docker(&["volume", "ls", "-q", "--filter", &filter]) {
        Ok(listed) if listed.status.success() => {
            let names = String::from_utf8_lossy(&listed.stdout);
            if !names.lines().any(|name| name.trim() == HUB_IDENTITY_VOLUME) {
                return DatabaseFiles::None;
            }
        }
        _ => return DatabaseFiles::Unknown,
    }
    let mount = format!("{HUB_IDENTITY_VOLUME}:/pgdata:ro");
    let read = docker(&[
        "run",
        "--rm",
        "--network",
        "none",
        "-v",
        &mount,
        READER_IMAGE,
        "sh",
        "-c",
        READ_VERSION_SCRIPT,
        "sh",
        "/pgdata",
    ]);
    match read.ok().and_then(|output| output.status.code()) {
        Some(NOTHING_IN_FOLDER) => DatabaseFiles::None,
        Some(version) if is_major_version(&version) => DatabaseFiles::MadeBy(version),
        _ => DatabaseFiles::Unknown,
    }
}

/// The version an env file names, or the one compose falls back to.
pub(crate) fn postgres_version_in(env: &HashMap<String, String>) -> i32 {
    get_non_empty_env_value(env, POSTGRES_VERSION_KEY)
        .and_then(|value| unquote_env_value(&value).parse().ok())
        .filter(is_major_version)
        .unwrap_or(DEFAULT_POSTGRES_VERSION)
}

/// The env file's line for the version it names, or nothing for the one compose falls back to.
pub(crate) fn postgres_version_line(env: &HashMap<String, String>) -> String {
    match postgres_version_in(env) {
        DEFAULT_POSTGRES_VERSION => String::new(),
        version => format!("{POSTGRES_VERSION_KEY}={version}\n"),
    }
}

/// Puts the version the database has to start on into `env`. Without an answer, the version `env`
/// names stays: a Hub that runs today must not stop because its Docker can't be asked.
pub(crate) fn settle_postgres_version(
    env: &mut HashMap<String, String>,
    files: DatabaseFiles,
    data_dir: &Path,
) {
    let named = postgres_version_in(env);
    let (version, note) = match files {
        DatabaseFiles::None => (
            NEW_HUB_POSTGRES_VERSION,
            Some(format!(
                "There is no database yet. It is made with PostgreSQL {NEW_HUB_POSTGRES_VERSION}."
            )),
        ),
        DatabaseFiles::MadeBy(version) => (
            version,
            (version != named).then(|| {
                format!(
                    "PostgreSQL {version} made the Hub's database, so it starts on that and not on {named}."
                )
            }),
        ),
        DatabaseFiles::Unknown => (
            named,
            Some(format!(
                "Could not see which PostgreSQL made the Hub's database, so it starts on {named} as before."
            )),
        ),
    };
    env.insert(POSTGRES_VERSION_KEY.to_string(), version.to_string());
    if let Some(note) = note {
        let _ = append_desktop_log_for(data_dir, "hub.start", &note);
    }
}
