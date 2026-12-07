# Hub survives tailscaled recreating its socket folder

## Meta

| Field | Value |
|-------|-------|
| **Slug** | `hub-tailscale-socket-dir` |
| **Date** | 2026-12-06 |
| **Agent** | Claude |
| **Model** | Sonnet 5.5 (implementation), Opus 5.5 (wrap review) |
| **Task** | A Tailscale package upgrade left the Hub container holding a deleted `/var/run/tailscale`, so `cihub pool status` read `Tailscale ✗ not connected` and every pool peer answered 401. Choose the smallest safe fix. |

## Goal

Stop a tailscaled restart from stranding the Hub without a plain explanation. The Hub, `cihub pool status`, and `cihub pool doctor` have to say what happened and name the command that fixes it, instead of surfacing 401s.

## Steps taken

1. Checked what dev already has. The compose file binds the parent of tailscaled's folder at `/host/run` (non-recursive, read-only) and the Hub tries both sockets, so a rootful engine recovers by itself on a current compose file. Nothing in the container mounts needed changing.
2. Reproduced the stale folder in a throwaway privileged Alpine container: a bind of a deleted folder reads link count 0, is empty, and cannot be written; the parent bind sees the new folder.
3. Added the reason to the Hub: `TailscaleService.getStatus()` carries `socketProblem` (`socket-folder-replaced` or `socket-not-found`) when it holds the host CLI and reaches no tailscaled, and `getPoolStatus` passes it on as `localNode.tailscaleProblem`. `cihub pool status` prints it after "not connected".
4. Added doctor check C3 (`scripts/lib/hub-tailscale-view.ts`): a read-only `docker exec` probe of the Hub container compared with the host's running tailscaled. Probe verified in Alpine against four mount situations, a real socket, and a fake sidecar.
5. Extended B3: with no checkout, the installed compose is compared with the compose built into the CLI, and a missing mount is a warning with `cihub compose refresh`.
6. Documented the optional `RuntimeDirectoryPreserve=yes` host setting in `docs/private-vpn.md`, and updated `docs/CLI.md`, `docs/hub-pool.md`, `docs/hub-pool-fleet-testing.md`, and `docs/system/backend.md`.
7. Had a second model (Opus 5.5) review the commit. It found no critical problem and 14 smaller ones; every one was checked against the code. Fixed: C3 skips a Docker engine on another machine; B3 no longer warns about the `/var/run/tailscale` bind alone; `cihub pool status` wraps the reason and names the container the Hub reports; a socket that exists but cannot be used gets no reason; C3 sends a Hub with no folder mount to `cihub compose refresh`; the drop-in docs no longer claim a name order that does not hold.
8. Checked on a local engine that `docker restart` binds a recreated folder again when the bind source is a symlink (the shape of a rootless engine's `/run`). Not checked on a rootless engine itself.

## Decisions

| Decision | Rationale |
|----------|-----------|
| Leave the container mounts alone (option b). | The parent bind is already on dev and in v0.3.18. It is non-recursive and read-only, so the mounts nested under `/run` (user sessions, credentials, network namespaces) stay out of the Hub. A recursive bind would bring them in, and the non-recursive view already carries the socket the Hub needs. The Hub holds `docker.sock` already, so that socket is not the cost. |
| Do not have `cihub` write the systemd drop-in (option a). | `cihub fleet` commands already write drop-ins and units (`fleet-ollama-bind.ts`, `fleet-port-guard.ts`), so the pattern exists. This change leaves it out: it needs its own dry run, a file name that outranks others, and a smoke case, and the compose fix already covers a rootful engine. Documented with an undo and a check instead; an opt-in command can follow. |
| Report the stale folder from outside the Hub as well (C3). | The Hub image on a stranded node may predate the `socketProblem` field, and a stranded Hub cannot be trusted to describe itself. |
| C3 skips a Hub whose own sidecar answers, non-Linux hosts, and an engine on another machine. | The Hub falls back to its sidecar, a different tailnet node. Docker Desktop's VM and a remote `DOCKER_HOST` cannot see this host's tailscaled either, and a restart would not help. The engine is compared with this host by the name `docker info` gives it. |
| C3 points at B3 for the compose remedy and lists only `docker restart`, except for a Hub with no `/var/run/tailscale` folder at all. | B3 already knows whether the node is an appliance or a checkout, and `compose refresh` refuses a checkout. A restart cannot bind a folder the compose file never mounted, so that Hub gets `cihub compose refresh`. |
| The compose remedy printed is the dry run, `cihub compose refresh`. | The command replaces a file an operator may have edited. |
| B3 does not warn when the only missing mount is `/var/run/tailscale` and the installed file has `/host/run`. | The v0.3.18 and v0.3.19 composes lack the bind, and only a rootless engine needs it. A warning would sit on every rootful node installed from them until someone refreshed it. C3 fails for a rootless Hub that cannot see tailscaled. |
| `cihub pool status` words the restart as conditional and takes the container name from the Hub. | The Hub reads the same while tailscaled is stopped, and a Hub that mounts `/host/run` recovers by itself then. The legacy compose runs the Hub as `ci-os-hub`. |
| Leave the check-in to Portal as it is. | It sends `tailscaleConnected` only for an installed Tailscale, by design. Sending false for a stranded Hub changes what Portal shows for every Hub with a CLI and no daemon: a decision for the Portal owners. |

## Files touched

- `packages/backend/src/modules/tailscale/tailscale.service.ts`, `tailscale.dto.ts`, and its test
- `packages/backend/src/modules/hub-pool/hub-pool.types.ts`, `hub-pool-peer.service.ts`, and its test
- `packages/backend/src/swagger.json`, `packages/frontend/src/api-client/types.gen.ts` (generated: `socketProblem` only)
- `scripts/hub-pool-cli.ts`, `scripts/pool-diagnostics-cli.ts`, `scripts/lib/hub-tailscale-view.ts`
- `scripts/__tests__/hub-pool-cli.test.ts`, `pool-diagnostics-cli.test.ts`, `hub-tailscale-view.test.ts`
- `docs/CLI.md`, `docs/private-vpn.md`, `docs/hub-pool.md`, `docs/hub-pool-fleet-testing.md`, `docs/system/backend.md`
- `docs/agent/sessions/2026-12-06-hub-tailscale-socket-dir.md`, `docs/agent/sessions/2026-12-06-hub-tailscale-socket-dir-feedback.md`, `docs/agent/WORKFLOW_FEEDBACK.md`

## Tests run

- [x] `pnpm run lint:ci`
- [x] `pnpm run tsc`
- [x] `pnpm test`: backend 14476 passed (3 skipped), frontend 4528 (1 skipped), common 726 (2 skipped), openclaw-plugin 44, scripts 4034 (7 skipped), entrypoint 17. Turbo replayed the frontend, common, and openclaw-plugin results from its cache (same inputs as an earlier green run here); the backend ran fresh.
- [ ] App run (`pnpm run local` / `local:desktop`): not run; see open items
- [x] `bin/agent-validate-shift`: its steps ran one by one (`lint:ci`, `tsc`, `test`, `check:openapi`, `benchmark:gate`), plus `knip:ci` and `check:workflows`, all green. `test:visual` was not run: the change has no UI, and `e2e/screenshots/baselines` holds only `.gitkeep`. `benchmark:gate` had no results to compare and passed.

## Open items / handoff

- The nodes that were stranded are inferred, not observed, to have run an installed compose with no `/host/run` mount. No fleet node was touched. `docker inspect ci-hub --format '{{range .Mounts}}{{.Destination}}{{"\n"}}{{end}}'` on a node shows whether the container has `/host/run`.
- The Settings → Hub Pool card still says only that Tailscale is offline; it does not show `tailscaleProblem` yet.
- A rootless engine cannot use `/host/run`. The documented host setting is its only way to avoid a restart after each tailscaled restart.
- `docker-compose.prod.yml` says a rootless engine reaches the socket "only once ci-hub is recreated". The advice here is `docker restart`, because a restart binds the source again (checked on a local engine through a symlinked source). Nobody has run it on a rootless engine, so the compose comment may be right.
- The container keeps the old `tailscale` CLI after a package upgrade, because the compose file mounts it as a single file. Nothing observed has gone wrong with it, so it is not checked.
- The Hub's check-in leaves `tailscaleConnected` out for a stranded Hub, so Portal does not show it as disconnected. `cihub doctor` reads the host's tailscale only. Neither is changed here.
- C3 sees whether a socket file exists in the container, as root. The Hub opens it as its own user and also runs `tailscale version`, so a socket the Hub cannot use passes C3.
- `docs/agent/TEST_INVENTORY.md` was not regenerated. Its last update is 2026-10-05, and a regeneration adds about 280 lines for other work.

## Reviews run

| Phase | Persona | Model | Notes |
|-------|---------|-------|-------|
| wrap | code-quality + security | Opus 5.5 | A read-only subagent, briefed from the docs `bin/agent-review --phase wrap` assembles (`AGENT_REVIEW.md`, `REVIEW_PERSONAS.md`, `CODING_CONVENTIONS.md`), with the diff and the incident but none of my conclusions. No critical finding; 14 smaller ones, each checked against the code. Fixed 11, documented 3 (the rootless restart that is unverified, the Portal check-in, the TEST_INVENTORY). See step 7. |
