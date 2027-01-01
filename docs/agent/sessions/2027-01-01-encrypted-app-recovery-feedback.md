# Recovery test feedback

The [disposable recovery drill](2027-01-01-encrypted-app-recovery.md) caught two details a file listing would miss. The replacement machine needs both database ownership and source configuration permissions. The new regression suite also damages a disposable restic pack to prove that a failed recovery leaves the destination empty. Keep restic available when running this integration case and test a new machine with each application's external mounts before promising a recovery time.
