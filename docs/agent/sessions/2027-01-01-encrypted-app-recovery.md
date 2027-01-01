# Scheduled encrypted app copies

January 1, 2027 · Codex · [Operator guide](../../CLI.md#scheduled-encrypted-copies)

The Backups card now shows how to set up `cihub recovery` with the current app's ID. The Mac or Linux host runs the schedule and reads a dedicated restic repository on existing storage. Only the host requests a fresh backup. Restoring a verified archive works offline and does not write to a running app.

## Regression checks

- Ran the recovery suite with restic 0.20.0 installed. All 15 cases passed, including a damaged pack, failed downloads, retention, wrong keys, stale results, delayed queue visibility, redirects, custom app IDs and schedules that miss a slot.
- All 38 Backups card cases passed, including discovery before the first local backup. Frontend and shared package type checks passed. The new recovery modules and tests also passed strict TypeScript checks with unchecked indexed access enabled.
- Biome and the 17 entrypoint checks passed.

## Recovery drill

Used a disposable loopback API fixture, the real CLI under Bun, an encrypted restic repository, two PostgreSQL 14 containers with networking disabled, and separate fresh Docker volumes. The fixture stopped its source database and packaged a Hub-shaped archive with the database volume, a 1 MiB WAV file, app directory and source configuration. After one additional row was committed, the fixture was shut down. Recovery used a new home and a new database volume on the same host. The source and destination volumes were removed afterwards.

| Measurement | Observed |
| --- | --- |
| Compressed archive | 6,347,393 bytes |
| From simulated failure through a successful SQL assertion | 4.412 seconds |
| Last captured commit to simulated failure | 13.031 seconds |
| Rows recovered | 1,000 with ID sum 500,500 |
| Changes lost | The one row committed after the copy |
| Media and source settings | Exact bytes with modes 0640 and 0600 |
| Database owner and permissions | UID and GID 999 with directory mode 0700 and file mode 0600 |

This small drill exercised the CLI and a real database restart. It used a fixture for Hub's HTTP endpoints and manual archive import into a blank volume. A physical replacement host, the dashboard import flow, off-site hardware and production-scale recovery remain untested. A longer backup interval can lose substantially more data.
