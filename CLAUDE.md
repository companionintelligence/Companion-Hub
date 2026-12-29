# CLAUDE.md — Companion Hub

Doc map, tip scrub policy, and writing style: [`docs/README.md`](docs/README.md), [`docs/writing-style.md`](docs/writing-style.md).

## Platform role

**Companion Hub** sits in the **Appliance** layer of the Companion Intelligence platform.

Architecture: `CI-Engineering/architecture/architecture.md`
Roadmap: `CI-Engineering/architecture/roadmap.md`
Issues: CI-Engineering (private repo)

## What this repo does

Local app runtime. Installs and supervises marketplace apps as Docker Compose deployments. Includes a Tauri desktop app, React frontend, and NestJS backend.

## Stack

- NestJS + Drizzle ORM + PostgreSQL + RabbitMQ (backend)
- React 19 + React Router 7 + TanStack Query + Tailwind (frontend)
- Tauri 2 / Rust (desktop)
- Docker Compose + Traefik v3 (app runtime)
- pnpm workspaces + Turborepo + Biome

## Key commands

```bash
# Install dependencies
pnpm install

# Start source-based local development
pnpm run local

# Start the dev appliance stack
pnpm run dev

# Run tests
pnpm test

# Build for production
pnpm build
```

## Package manager

**pnpm** — use exclusively; do not mix with npm/yarn/pnpm/bun unless the repo explicitly requires it.

## Cross-repo connections

- Pulls app manifests from CI-Marketplace through the Portal distribution edge
- Routes installed apps through CI-Gateway (Traefik) on *.ci.localhost
- Checks entitlements with Portal before installs: companionintelligence/CI-Hub#722
- Installs Memory alongside marketplace apps

## Desktop app

Tauri 2 in `packages/desktop/`. Run `pnpm run local:desktop` to launch against the local source-dev stack, or `pnpm run dev:desktop` for the `.env.dev` appliance stack. macOS signing identity set in tauri.conf.json — other devs without the cert will see TCC prompts.

## Releases

A Hub release is one Desktop Release run (`.github/workflows/desktop-release.yml`) from `dev` with `environment=production`, `prerelease=false` and `platforms=all`. It runs the full tests on that commit (`ci.yml`, `integration-tests.yml`, `image-boot.yml` and `desktop-tests.yml`) while it builds the installers for six desktop platforms, the `cihub` CLI and, when it needs one, the Android phone app (`phone-android-build`, which calls `mobile-release.yml`). Only when all four have passed does it build and deploy the `ci-hub` image, because Hubs can install that image from then on. The rest waits until the image is proven pullable and every installer is built. Then it creates the GitHub Release with the notes written for it, uploads the installers to dl.ci.computer (which moves the auto-update feed), updates Homebrew and Scoop and sends the phone app to Google Play's internal testing track (`phone-android`, which calls `mobile-play-upload.yml`). Its last job runs `scripts/release-check.mjs` and writes a table to the run page of every place the release should be and what each one has.

Before the run, merge `docs/release-notes/<version>.md`: what changed for someone using the Hub, in plain words, with what was tried on which device ([docs/release-notes/README.md](docs/release-notes/README.md)). The first job stops a production release without it, before anything builds. The release job puts it at the top of the GitHub Release, above the downloads. The Discord post is a copy of it. Check one with `node scripts/release/release-notes.mjs check v<version>`.

The `phone` input is `auto` by default. The run then builds the phone app and sends it to Play only when something it is built from changed since the last phone release, which the run marks with a `mobile-v<version>` tag once Play has the build (`scripts/release/phone-plan.mjs` decides and the first job writes why on the run page). `always` sends it every time and `skip` leaves it out. When the run sends it, merge `packages/mobile/play-notes/<version>.txt` first too: what changed for someone using the Android app, 500 characters at most. Play shows it with the build, which keeps it when you promote it to production. The first job stops the release without it. Check one with `node packages/mobile/scripts/play-notes.mjs <version>`.

Run the same check any time with `node scripts/release-check.mjs`. Add `--version 0.3.14` for another release and `PLAY_KEY_FILE=<key.json>` for the Google Play rows. The download page, the CI-OS pin, the App Store and Play's production track are updated outside Desktop Release, so the table shows them behind until someone does.

`mobile-build.yml` builds the phone apps for testing (a debug APK and an iOS Simulator app) and the signed iOS IPA, which shows as skipped until its signing secrets are in the production Environment. `mobile-release.yml` builds the signed Android AAB, named after the release with a version code from the clock (minutes since 2026-01-01, as Companion-Memory does). `mobile-play-upload.yml` sends the AAB to Play's internal track. Dispatch `mobile-release.yml` with `dry_run` to rehearse: the upload is committed as a Play draft that reaches nobody.

## Packages layout

`packages/backend/` · `packages/frontend/` · `packages/desktop/` · `packages/common/`

## Multi-agent safety

Multiple AI agents work these repos in parallel. Never use `git reset --hard`, `git clean -f`, or any destructive git command without explicit confirmation from the user.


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
