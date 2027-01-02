# Workflow Feedback

Rolling notes on the CI-Hub agent workflow. See [session worksheets](sessions/README.md) for context.

> 2026-12-31 — [Avatar window](sessions/2026-12-31-avatar-window-feedback.md) · Test popup isolation in a browser alongside the app action tests. Keep both English locale files in sync.

> 2026-12-27 — app-login-upgrade — Test the first restart after a Marketplace update with the original saved form. It lacks any newly added password field.

> 2026-12-23 — pool-reach-lights: When a page combines two polls, test them with different read times and let the newer one win; replaying the page's own cadence over many requests found wrong sentences that every single-moment test passed, and a jsdom test that expects something not to be drawn needs a mocked width, or it cannot fail.

> 2026-12-16 — g2-bridge-urn-sync: Added installed app URN to the Portal tunnel sync as a gateway provenance prerequisite; isolated local run and global spec check remain blocked.

> 2026-12-15 — glasses-bridge-owner: Pair the bridge subject with a verified owner link, and check both Hub edge cookies and packaged phone origin allowlists before claiming a reachable sign-in.

> 2026-12-06 — hub-tailscale-socket-dir: Report a stale tailscaled socket folder from inside the Hub, from `pool status`, and from a doctor check that asks the container; run the probe for real in an Alpine container before writing tests.

> 2026-11-16 — private-vpn-app-probe: A fix for a false negative should only be able to turn a failure into a success, so the Hub asks the app behind a Private VPN Serve entry only after a refusal and changes the verdict only on an answer; the live path was proved read-only by bundling the branch's helpers with esbuild and piping them to `node -` inside `ci-hub`, and a cold review found two problems the tests could not.

> 2026-11-15 — curated-models-gap-pass: Take `reason`/`vision`/`tools` from what the build offers through Ollama and not from library badges, test a chat-template claim on a running Ollama before listing the model, pick a GGUF by its exact quant name and compare its size with the registry's model layer, and replay the old and new selection over every registry entry before replacing it.

> 2026-11-15 — catalog-row-checker: Probe the live registries with plain GETs before writing a registry reader, run the finished reader over the whole catalog before writing its tests, and keep recorded answers behind a replay `fetch` that refuses unknown URLs.

> 2026-11-15 — omlx-model-id-matching: oMLX lists a model by its directory name or `<org>--<name>` from the Hugging Face cache, not the catalog's `<org>/<name>`; the backend now matches by name and organization and hands out the listed name, found by running a throwaway oMLX over one cached model in each layout, then hardened by an independent review and one-at-a-time mutations.

> 2026-11-15 — curated-models-refresh: Read registry manifests and GGUF headers instead of page summaries, ask Hugging Face's registry the way Ollama does before listing an `hf.co/` row, sweep recommendations with and without new rows, and plant defects in the new tests one at a time.

> 2026-11-11 — mobile-widgets-implementation: Added and emulator-checked fixed Hub quick actions; recorded Tauri build and generated Xcode path pitfalls.

> 2026-11-01 — qa-procfs-fast-readiness: Require IPv4 published reachability and an IPv4 wildcard/container listener on known protocol ports, preserve HTTP probes elsewhere, and keep unverified IPv6-only binds unknown.

> 2026-11-01 — qa-procfs-probe: Read Linux container sockets through trusted host procfs, constrain SQL Server image evidence, and test unsupported-platform uncertainty.

> 2026-11-01 — qa-password-policy: Generate policy-compliant password values for app QA and add coverage for bounds, character classes, and freshness.

> 2026-10-30 — agent-store-portability: Compared the agent packaging of store A and store B, documented Hub trust boundaries, and recorded the OpenClaw wrapper quarantine and cross-repo bootstrap sync.
> 2026-10-30 — hub-workflow-hygiene: Run workflow rules from the test suite because every workflow is dispatch-only, and plant each defect in a guard one at a time to find the assertions that cannot fail.
> 2026-10-30 — hub-keri-freeze: Compare lint and test results against the base as sets when the gate is red there, and run the real collaborator behind a controller test when a mock would only echo the expected value.

> 2026-12-17 — app-lifecycle-evidence. Run the existing deadline and app operation registry suites together and record the separate baseline consent-spec errors.

> 2026-10-28 — headless-http-app-qa: Added HTTP/TCP checks for supported no-GUI apps and synced Hub API artifacts; the active fleet campaign uses the earlier runner, so harness-versioned targeted retesting remains necessary.

> 2026-12-15 — atlas-history-forward-auth: Add Atlas history to Hub's appliance-addressed Memory bearer path; preserve the existing host, membership and identity restrictions.

> 2026-10-28 — imageboot-registry-fallback: Retry Docker Hub and fall back to public ECR for image-boot dependencies, with registry errors visible.

> 2026-10-28 — hub-release-gate-fixes: Build common packages before tests, preserve separate custom-domain transfer/conflict coverage, and generate OOBI schemas with the API client.

> 2026-10-28 — fleetqa-browser-capture-reliability: Isolated worktrees kept the long fleet app campaign running while focused Playwright checks exercised async rendering and open SSE; pnpm's dependency guard refused to replace the shared `node_modules` symlink, so add a documented no-install validation path for temporary worktrees.

> 2026-10-27 — qa-start-timeout-cleanup: Bound process deadlines independently of inherited pipes, verify all run-scoped Docker resources before retry, and test the child-process lifecycle with a real subprocess.

- 2026-12-26 — Connected Compose rollback exercises the production builder and checks restored YAML, container and mounted data.

- 2026-12-31 — [Shared Hub controls](sessions/2026-12-31-hub-shared-ui-feedback.md) checks named Tailwind utilities with caller overrides and compares the alignment of paired fields in Chromium.

- 2026-12-31 — [Native icon targets](sessions/2026-12-31-native-icon-targets-feedback.md) verifies focus and fixed-height controls against shared sizing.

- 2027-01-01 — [App versions and backups](sessions/2027-01-01-app-versions-and-backups-feedback.md) checks the running version after a refusal and restores files after removing the original test data.

- 2027-01-01 — [Hub token lookup](sessions/2027-01-01-hub-token-lookup-feedback.md) verifies the standalone linter reads the bundled file.

- 2027-01-01 — [Voice admission](sessions/2027-01-01-speech-admission-feedback.md) checks occupied slots through the real pool proxy.
