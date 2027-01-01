# Resolve the Hub linter's bundled tokens

2027-01-01 · Codex · @docs/agent/AGENT_WORKFLOW.md

The Hub v0.3.32 release stopped because Knip found a dependency on the private token package in the copied linter. The normal script passes an explicit file. Running the linter directly in a clean checkout exposed the broken fallback.

The vendor script now changes only that fallback and its description. The command-line flag and per-project configuration keep priority. The refreshed file is still covered by the same vendor digest check.

Seven vendor tests passed, including the new standalone invocation. Knip, Biome, workflow hygiene, style canon and the brand file check passed. The release notes also cover the app compatibility and backup changes merged after the first release attempt.
