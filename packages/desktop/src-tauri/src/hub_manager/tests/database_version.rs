//! Which PostgreSQL the Hub's database starts on.

use super::*;
use crate::hub_manager::{
    compat_hub_env_path_for, compose_env_file_vars, ensure_runtime_env_state_for_portal,
    hub_env_path_for, parse_env_file, postgres_version_in, read_database_files,
    render_runtime_env_content, DatabaseFiles, DEFAULT_POSTGRES_VERSION, NEW_HUB_POSTGRES_VERSION,
    POSTGRES_VERSION_KEY,
};
use crate::portal_url::resolve_portal_url_at;
use std::cell::RefCell;

/// Looks at a database on a stand-in Docker engine, and returns the docker calls it took. `volume`
/// is the exit status of the reader's script in the database's volume, or `None` for no volume.
fn look(volume: Option<i32>) -> (DatabaseFiles, Vec<String>) {
    let calls = RefCell::new(Vec::new());
    let files = read_database_files(&|args| {
        calls.borrow_mut().push(args.join(" "));
        Ok(match (args[0], volume) {
            ("volume", None) => output(0, "", ""),
            ("volume", Some(_)) => output(0, "ci_hub_pgdata\n", ""),
            (_, status) => output(status.unwrap_or(125), "", ""),
        })
    });
    (files, calls.into_inner())
}

/// `docker run -v` creates a volume it doesn't find, which would be a database's volume without the
/// labels compose gives it.
#[test]
fn a_volume_that_is_not_there_is_not_mounted() {
    let (files, calls) = look(None);
    assert_eq!(files, DatabaseFiles::None);
    assert_eq!(calls, ["volume ls -q --filter name=ci_hub_pgdata"]);
}

/// Docker takes the name filter as a pattern. socktainer, the Docker API in front of Apple container,
/// looks for it as plain text, so an anchored one finds nothing there and a database would pass for a
/// new Hub.
#[test]
fn the_database_is_found_however_the_engine_takes_the_name_filter() {
    let as_pattern = |filter: &str, name: &str| regex::Regex::new(filter).unwrap().is_match(name);
    let as_text = |filter: &str, name: &str| name.contains(filter);
    let engines: [&dyn Fn(&str, &str) -> bool; 2] = [&as_pattern, &as_text];
    for matches in engines {
        let look = |volumes: &[&str]| {
            read_database_files(&|args| {
                if args[0] != "volume" {
                    return Ok(output(14, "", ""));
                }
                let filter = args[args.len() - 1].trim_start_matches("name=");
                let listed = volumes.iter().filter(|name| matches(filter, name));
                let listed: Vec<String> = listed.map(|name| format!("{name}\n")).collect();
                Ok(output(0, &listed.concat(), ""))
            })
        };
        let both = look(&["ci-hub_ci_hub_pgdata", "ci_hub_pgdata"]);
        assert_eq!(both, DatabaseFiles::MadeBy(14));
        // The database of `cihub up local`, which has this name in its own.
        assert_eq!(look(&["ci-hub_ci_hub_pgdata"]), DatabaseFiles::None);
    }
}

/// The WSL engine loses what `docker run` prints, so the exit status alone has to be the answer.
#[test]
fn the_files_say_what_made_them_through_the_exit_status() {
    let (files, calls) = look(Some(14));
    assert_eq!(files, DatabaseFiles::MadeBy(14));
    assert!(
        calls[1].starts_with("run --rm --network none -v ci_hub_pgdata:/pgdata:ro "),
        "{calls:?}"
    );
    assert_eq!(look(Some(17)).0, DatabaseFiles::MadeBy(17));
    // A volume from a start that ended before the database was made.
    assert_eq!(look(Some(3)).0, DatabaseFiles::None);
    // Files that don't say, a shell that failed, and docker's own failures.
    for status in [0, 2, 4, 125, 137] {
        assert_eq!(look(Some(status)).0, DatabaseFiles::Unknown, "{status}");
    }
    let broken = read_database_files(&|_| Ok(output(1, "", "Cannot connect to the Docker daemon")));
    assert_eq!(broken, DatabaseFiles::Unknown);
}

/// The env file after a start that found `database`, from the one before it (`None` for a lost one).
/// The Hub's other env file, which is meant to match it, has to end up the same.
fn env_file_after_start(before: Option<&str>, database: DatabaseFiles) -> String {
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("companion-hub");
    std::fs::create_dir_all(&data_dir).expect("data dir");
    let primary = hub_env_path_for(&data_dir);
    let compat = compat_hub_env_path_for(&data_dir);
    if let Some(before) = before {
        std::fs::write(&primary, before).expect("env file");
        std::fs::write(&compat, before).expect("env file");
    }
    let portal = resolve_portal_url_at(None);
    ensure_runtime_env_state_for_portal(&data_dir, &primary, database, &portal).expect("start");
    let env = std::fs::read_to_string(&primary).expect("env file");
    assert_eq!(std::fs::read_to_string(&compat).expect("env file"), env);

    // A start that finds the same database again changes nothing: a change would pull every image
    // and recreate every container. A launch, which can't ask Docker, keeps what the start settled.
    let again = ensure_runtime_env_state_for_portal(&data_dir, &primary, database, &portal);
    assert_eq!(again, Ok(false));
    let launched = render_runtime_env_content(&data_dir, &parse_env_file(&primary));
    assert_eq!(version_line(&launched), version_line(&env));
    env
}

fn version_line(env: &str) -> Option<&str> {
    env.lines()
        .find(|line| line.starts_with(POSTGRES_VERSION_KEY))
}

const HUB_ON_14: &str = "JWT_SECRET=abc\nPOSTGRES_PASSWORD=def\nRABBITMQ_PASSWORD=ghi\n";
const HUB_ON_17: &str =
    "JWT_SECRET=abc\nPOSTGRES_PASSWORD=def\nCI_HUB_POSTGRES_VERSION=17\nRABBITMQ_PASSWORD=ghi\n";

#[test]
fn a_new_database_is_made_with_the_version_for_new_hubs() {
    for before in [None, Some(HUB_ON_14)] {
        let env = env_file_after_start(before, DatabaseFiles::None);
        let named = version_line(&env)
            .and_then(|line| line.split_once('=')?.1.parse().ok())
            .unwrap_or(DEFAULT_POSTGRES_VERSION);
        assert_eq!(named, NEW_HUB_POSTGRES_VERSION);
    }
}

#[test]
fn a_database_starts_on_what_made_it_whatever_the_env_file_says() {
    // The env file was lost over kept data, or an older release wrote it without the line.
    for before in [None, Some(HUB_ON_14), Some(HUB_ON_17)] {
        let env = env_file_after_start(before, DatabaseFiles::MadeBy(17));
        assert_eq!(version_line(&env), Some("CI_HUB_POSTGRES_VERSION=17"));
    }
    // A Hub on what compose falls back to has no line, as before there was one, and a line left over
    // from a database that is gone goes.
    for before in [None, Some(HUB_ON_14), Some(HUB_ON_17)] {
        let env = env_file_after_start(before, DatabaseFiles::MadeBy(14));
        assert_eq!(version_line(&env), None);
    }
}

#[test]
fn without_an_answer_a_hub_starts_on_the_version_it_had() {
    let env = env_file_after_start(Some(HUB_ON_14), DatabaseFiles::Unknown);
    assert_eq!(version_line(&env), None);
    let env = env_file_after_start(Some(HUB_ON_17), DatabaseFiles::Unknown);
    assert_eq!(version_line(&env), Some("CI_HUB_POSTGRES_VERSION=17"));
}

/// Compose lets a variable in the caller's environment win over the env file.
#[test]
fn compose_is_handed_the_version_the_env_file_names() {
    let dir = tempfile::tempdir().expect("tempdir");
    let env_path = dir.path().join(".env");
    for (content, version) in [(HUB_ON_14, "14"), (HUB_ON_17, "17")] {
        std::fs::write(&env_path, content).expect("env file");
        let [.., (key, value)] = compose_env_file_vars(&env_path);
        assert_eq!((key, value.as_str()), (POSTGRES_VERSION_KEY, version));
    }
}

#[test]
fn a_version_that_is_not_one_is_not_taken_from_an_env_file() {
    for value in ["", "latest", "9.6", "17.2", "170", "-17"] {
        let env = [(POSTGRES_VERSION_KEY.to_string(), value.to_string())].into();
        assert_eq!(
            postgres_version_in(&env),
            DEFAULT_POSTGRES_VERSION,
            "{value}"
        );
    }
    let quoted = [(POSTGRES_VERSION_KEY.to_string(), "\"17\"".to_string())].into();
    assert_eq!(postgres_version_in(&quoted), 17);
}
