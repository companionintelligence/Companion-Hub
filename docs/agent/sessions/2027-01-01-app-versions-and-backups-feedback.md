# App versions and backups

The [lifecycle and backup checks](2027-01-01-app-versions-and-backups.md) caught two gaps a
single happy-path install would miss. Keep a stale installed version in the update fixture and
remove the source folder before restoring the archive. Run Marketplace parity against a current
development checkout. An older local checkout led to unrelated device-rule differences.
