# Connected Compose rollback session

| Field | Value |
| --- | --- |
| Date | 2026-12-26 |
| Agent | Codex |
| Task | Verify Marketplace install and rollback through Hub Compose |

The connected fixture exercises the production builder, Compose command runner,
container health probe and snapshot restore. It installs a disposable listing,
refuses a privileged update, and checks that a valid update exits with code 42
after changing its bind-mounted fixture data. The test compares the restored YAML
byte for byte, inspects the running v1 container and reads the original data.

The eight focused store-data regression tests passed locally. Companion Portal
runs the connected fixture against local Worker state and the isolated rootless
container socket. [Portal rollout](https://github.com/companionintelligence/CI-Portal/pull/1221)

The cross-agent review identified a Compose context override and cleanup that
could obscure a primary failure. The fixture now rejects the override and
retains the primary error if cleanup also fails.
