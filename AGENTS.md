# AGENTS.md — Companion Hub router

> **Start here.** This file routes you to skills, docs, tools, and workflows. Do not duplicate content from linked files — follow the links.

Doc map, product names, tip scrub policy, and writing style: [`docs/README.md`](docs/README.md) and [`docs/writing-style.md`](docs/writing-style.md).

---

## Quick start

1. Tag **`@docs/agent/AGENT_WORKFLOW.md`** in every coding session.
2. Check **`TODO.md`** for queued work.
3. Read the relevant **`docs/system/*.md`** doc before touching that area.
4. Finish with **`bin/agent-validate-shift`** before marking work done.

---

## Workflow & queue

| Resource                                                     | When to use                                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| [docs/agent/AGENT_WORKFLOW.md](docs/agent/AGENT_WORKFLOW.md) | Standard session flow (research → plan → implement → run → test → review → validate) |
| [docs/agent/END_OF_SHIFT.md](docs/agent/END_OF_SHIFT.md)     | Final checklist before ending a session                                              |
| [TODO.md](TODO.md)                                           | Agent task queue (`## Ready`, `## In Progress`, `## Blocked`)                        |

---

## System docs (self-healing)

Living docs agents **must update** when they change a system. Every doc starts with a **7-line `>` summary block** (greppable via `rg "^>" docs/system/`).

| Doc                                                                                      | System                                                        |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [docs/system/README.md](docs/system/README.md)                                           | Index + header format spec                                    |
| [docs/system/backend.md](docs/system/backend.md)                                         | NestJS API, Drizzle, queues                                   |
| [docs/system/frontend.md](docs/system/frontend.md)                                       | React Router, hub-status, API client                          |
| [docs/system/desktop.md](docs/system/desktop.md)                                         | Tauri, hub_manager, compose lifecycle                         |
| [docs/system/e2e.md](docs/system/e2e.md)                                                 | Playwright lanes, benchmarks, visual tests                    |
| [docs/system/agent-qa.md](docs/system/agent-qa.md)                                       | Marketplace QA flywheel (separate from general workflow)      |
| [docs/system/marketplace-app-portability.md](docs/system/marketplace-app-portability.md) | Third-party agent packaging, proxy trust, and Hub integration |

Deep architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (links to `docs/system/`).

> **Deprecated for agents:** `.github/memory-bank/*` — use `docs/system/` instead.

---

## Testing

| Resource                                                     | Purpose                             |
| ------------------------------------------------------------ | ----------------------------------- |
| [docs/agent/TESTING.md](docs/agent/TESTING.md)               | How to write tests; anti-patterns   |
| [docs/agent/TEST_INVENTORY.md](docs/agent/TEST_INVENTORY.md) | Every spec file and what it asserts |
| [docs/agent/PERFORMANCE.md](docs/agent/PERFORMANCE.md)       | Benchmark and profiling commands    |
| [e2e/README.md](e2e/README.md)                               | Playwright lanes and local commands |

Regenerate inventory: `pnpm run agent:test-inventory`

---

## Review & conventions

| Resource                                                             | Purpose                                             |
| -------------------------------------------------------------------- | --------------------------------------------------- |
| [docs/agent/AGENT_REVIEW.md](docs/agent/AGENT_REVIEW.md)             | Cross-agent review at each phase                    |
| [docs/agent/REVIEW_PERSONAS.md](docs/agent/REVIEW_PERSONAS.md)       | Security, perf, maintainability, AI smells personas |
| [docs/agent/CODING_CONVENTIONS.md](docs/agent/CODING_CONVENTIONS.md) | Conventions Biome does not enforce                  |

Run review: `bin/agent-review --phase impl --persona security`

---

## Session traceability

| Resource                                                                             | Purpose                                   |
| ------------------------------------------------------------------------------------ | ----------------------------------------- |
| [docs/agent/SESSION_WORKSHEET.template.md](docs/agent/SESSION_WORKSHEET.template.md) | Per-session trace (commit with your work) |
| [docs/agent/SESSION_FEEDBACK.template.md](docs/agent/SESSION_FEEDBACK.template.md)   | End-of-session workflow feedback          |
| [docs/agent/WORKFLOW_FEEDBACK.md](docs/agent/WORKFLOW_FEEDBACK.md)                   | Rolling aggregate for periodic review     |
| [docs/agent/sessions/](docs/agent/sessions/)                                         | Committed session worksheets              |

Git tag after merge: `agent-session/<worksheet-slug>`

---

## Skills (Cursor / Claude)

| Skill                    | Path                                        | Use when                        |
| ------------------------ | ------------------------------------------- | ------------------------------- |
| Agent workflow           | `.cursor/skills/agent-workflow/SKILL.md`    | Starting any session            |
| Agent loop / night shift | `.cursor/skills/agent-loop/SKILL.md`        | Autonomous work against TODO.md |
| Agent sweep              | `.cursor/skills/agent-sweep/SKILL.md`       | Scan recent commits for gotchas |
| Test audit               | `.cursor/skills/test-audit/SKILL.md`        | Find false-confidence tests     |
| Visual regression        | `.cursor/skills/visual-regression/SKILL.md` | Screenshot baselines            |

Claude mirrors live under `.claude/skills/` (same content as `.cursor/skills/` where present). Multi-node fleet QA (dashboard, SSH orchestrators, `fleet.json`) lives in private **CI-Engineering** `tools/fleet-qa/` — see CI-Engineering#211. This tip keeps single-node `scripts/qa-stream.ts` only.

---

## Bin scripts & tools

| Script                              | Purpose                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- |
| `bin/agent-review`                  | Cross-agent review CLI                                                                            |
| `bin/agent-validate-shift`          | End-of-shift validation gate                                                                      |
| `bin/agent-sweep`                   | Recent-commit gotcha scan                                                                         |
| `bin/cihub.cjs`                     | Published Hub CLI                                                                                 |
| `scripts/check-workflow-hygiene.ts` | Workflow guard: triggers, secret hand-overs, permissions, key blocks (`pnpm run check:workflows`) |
| `scripts/release-check.mjs`         | Where a release has landed on each platform and store (`node scripts/release-check.mjs`)          |

Authoring guide: [docs/agent/SCRIPT_AUTHORING.md](docs/agent/SCRIPT_AUTHORING.md)

Package.json shortcuts: `pnpm run agent:validate`, `agent:review`, `agent:sweep`, `test:visual`, `benchmark:gate`

---

## Marketplace QA flywheel (specialized)

For **ci-marketplace app exploration and auto-fix PRs** only — not general feature development:

- [docs/FLYWHEEL.md](docs/FLYWHEEL.md)
- `agent/` dev tooling (separate npm lockfile; not in pnpm workspace or CI)

---

## Run the app (mandatory)

Agents **must run the Hub** and verify changes before finishing:

```bash
pnpm install
pnpm run local          # source-based stack (frontend :5004, backend :5002)
pnpm run local:desktop  # Tauri desktop against local stack
pnpm run dev            # appliance stack (.env.dev)
```

Scoped checks: see [`.cursor/rules/ci-checks.mdc`](.cursor/rules/ci-checks.mdc)

**No graphical session** (SSH box, server, CI)? The desktop UI cannot start, but the Hub does not need it: use `companion-hub --detached` to start the stack headless, or the `cihub` CLI (`/usr/bin/cihub` from the .deb, or `npm i -g ci-hub`) for lifecycle, status, logs, pairing, models, and app management. See [docs/CLI.md](docs/CLI.md) → "Headless".

---

## Git discipline

- Never `git reset --hard` or `git clean -f` without user confirmation.
- Commit messages: imperative mood, ≤ 72 chars.
- Reference CI-Engineering issues in PRs (e.g. `Closes CI-Engineering#32`).
- Multiple agents may work simultaneously — never use destructive git operations.

## Packages layout

`packages/backend/` · `packages/frontend/` · `packages/desktop/` · `packages/common/`

<!-- agent-sync:specs:begin -->
<!-- Managed by CI Agent Sync from .agent-configs/specs.toml. Edit the registry, then run `agentctl spec block --apply`. -->
## Specifications and verification

This repository keeps its formal and executable specifications in `.agent-configs/specs.toml`. Each entry names its tool, its artefacts, the code it covers and its `check` command.

1. Before you change behaviour that a registry entry covers, read the entry and its artefacts.
2. If the change alters a rule, change the spec first and make its check pass. A counterexample becomes a regression test before the fix.
3. Before you push, run each entry's check, or `agentctl spec check --repo .` where CI Agent Sync is installed. A skipped check is not a pass, and neither is a check that cannot find its toolchain: it fails a required entry and warns for any other.
4. A doc claim about behaviour cites a spec id, a claim id or a test. Do not type product facts by hand.
5. Do not weaken a spec without the owner's review: no assume, axiom, havoc, {:verify false}, deleted invariant, lowered bound or gate downgrade.
6. The PR body carries a verification block: which entries ran, on which commit, with which seed, bound or depth.

| Entry | Tool | Status | Gate |
| --- | --- | --- | --- |
| `app-lifecycle` | other | checked | advisory |
| `pool-fail-closed` | other | checked | advisory |

Planned: `error-report-consent` (property), `backup-restore` (quint), `sign-in-handoff` (quint), `app-sandbox` (property), `exposure-choice` (property), `desktop-update-signature` (dafny), `app-update-rollback` (quint), `hub-reset-teardown` (property), `untrusted-text-rendering` (property), `agent-tool-gate` (property), `store-catalog-integrity` (property), `memory-connect-consent` (quint), `app-network-isolation` (property), `app-data-paths` (property), `hub-stack-update` (quint), `hub-stack-start` (quint), `app-status-truth` (quint), `deep-link-actions` (bombadil), `data-migrations` (property), `consequential-actions-ui` (bombadil), `sign-in-ui` (bombadil), `port-subnet-allocation` (property), `app-listing-contract` (effect-schema), `keri-module-frozen` (property).

The registry format, the verification policy and the toolchain recipes are in CI-Agent-Sync's [integrations/verification/](https://github.com/companionintelligence/CI-Agent-Sync/tree/main/integrations/verification). Its skills are in [skills/](https://github.com/companionintelligence/CI-Agent-Sync/tree/main/skills): `npx skills add companionintelligence/CI-Agent-Sync`.
<!-- agent-sync:specs:end -->
