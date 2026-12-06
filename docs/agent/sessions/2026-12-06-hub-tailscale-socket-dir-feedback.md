# Session Feedback

## Session

| Field | Value |
|-------|-------|
| **Worksheet** | `docs/agent/sessions/2026-12-06-hub-tailscale-socket-dir.md` |
| **Date** | 2026-12-06 |

## What worked

- Running the probe script for real in an Alpine container, with real sockets and a fake sidecar, found that `nc -U` does not exist in BusyBox before any test was written, and gave the tests a script that was already known to behave.
- Breaking each guard on purpose (one change per run) showed which assertions could not fail.
- A second model (Opus 5.5) reviewed the committed change, briefed from the docs `bin/agent-review --phase wrap` assembles, with the diff and the incident but none of my conclusions. It found no critical problem and 14 smaller ones. Two were claims I had written without checking: the worksheet said no other `cihub` host change touches a system unit (`fleet-ollama-bind.ts` and `fleet-port-guard.ts` do), and C3 would have told the operator to restart a Docker Desktop container that cannot see the host's tailscaled. Reading each finding against the code before acting kept the fixes small.
- The local-engine experiment for the restart advice (create a container with a symlinked bind source, delete and recreate the folder, `docker restart`) answered "does a restart bind the new folder?" in one run, instead of arguing it from the compose comment.

## Friction / blockers

- A stranded Hub cannot be reproduced on the dev machine without a bind mount, so the link count of 0 was checked in a privileged container and the unit tests carry it from there.
- The first plan listed a `cihub compose refresh --execute` command in the doctor. Reading the command showed it refuses a checkout, which moved that remedy into B3.
- Docker Desktop for Mac resolves a `-v` host path on the Mac and shares only some paths. The first restart experiment used `/tmp` and tested nothing, because the Mac's `/tmp` is shared and a folder was created there. A second try on `/opt` showed that `docker start` refuses an unshared path while `docker restart` accepts it. `docker create` followed by `docker restart` was the way through. The rootless-engine case itself still has no local reproduction.
- The branch was rebased onto a `dev` that had added a rule against a bare `mkdtempSync` in tests. The rule was found only when the new C3 test failed it. `git log origin/dev -- scripts/__tests__` before writing a test would have shown the `tempDirs()` helper first.
- `docs/agent/TEST_INVENTORY.md` has not been regenerated since 2026-10-05. Regenerating it here added about 280 lines for other work, so the file was restored and the gap is listed in the worksheet.
- zsh does not split `$FILES` into words, so a Biome call with a variable list failed once. Explicit paths work.

## Workflow improvements

- AGENT_WORKFLOW.md could say how to run a review phase when there is no second tool: the three docs `bin/agent-review` assembles work as a brief for a subagent on another model.
- It could also say what to do when the inventory is stale: regenerate it in its own commit, or leave it and say so in the worksheet. This session left it and said so.

## Tooling gaps

- No hermetic way to run a rootless Docker engine on the dev machine, so advice that depends on one (a restart rebinding a recreated folder, `/run` being a private copy) stays unverified until someone runs it on a node.

## One-line summary (for WORKFLOW_FEEDBACK.md)

> 2026-12-06 — hub-tailscale-socket-dir: Report a stale tailscaled socket folder from inside the Hub, from `pool status`, and from a doctor check that asks the container; run the probe for real in an Alpine container before writing tests.
