# Local Ollama catalog review

On 2027-01-01 Codex compared [Ollama’s local search](https://ollama.com/search?c=local&o=newest) with Hub dev at `95f477bbf`. The request was to add missing local models.

## Decisions and checks

- Scanned 264 families across 14 search pages. The comparison used the official library family and size so alternate names for a build did not become separate models. Older families still need individual review. Embeddings, decision classifiers, speech-only and platform-specific builds require different routing or storage decisions.
- Added 36 builds from 22 families to the Ollama table, including additional sizes for Gemma 3n and Nemotron 3.5 Bolt. Captured registry file types using a trailing optional column. See [the registry guide](../../MODEL_REGISTRY.md) and [catalog tests](../../../packages/backend/src/modules/inference/__tests__/curated-models.test.ts).
- Checked manifest sizes, config blobs, parser support and GGUF headers. Generated memory geometry with `scripts/catalog/gen-kv-geometry.ts --only`. Each new file size includes ancillary layers. No model weights were installed or evaluated.
- The 36-row registry check found 28 passes and eight warnings for versions above 0.40.19. [Version filter tests](../../../packages/backend/src/modules/inference/__tests__/ollama-version-filter.test.ts) cover the cutoffs. No fleet pin changed.
- The full registry check reported 239 passes, 38 warnings, 42 skipped Lemonade rows and two existing failures. Hugging Face refused the sharded GGUF pulls for `glm-5-2` and `inkling`. The new Inkling 2 Mini tag is a separate official Ollama build.
- Verified that the two-bit Bonsai and Bolt builds use the existing sub-Q4 fallback rule when intelligence scores tie. The new ordering tests failed before extending the quantization table. See [model registry tests](../../../packages/backend/src/modules/inference/__tests__/model-registry.service.test.ts).
- The recommendation sweep covered 251 profiles. First choices were unchanged. The other top-five entries changed on 48 profiles.
- Six AMD tests failed on unmodified dev on Apple Silicon. The Ryzen test fixture inherited ARM budgeting. Pinning its simulated CPU to x64 preserved the expected model IDs, download, fit and pin assertions. All 2,117 inference tests and 126 catalog checker tests passed.

## Reproduction

From the repository root, compare the Ollama table with the base commit and run the registry and recommendation checks.

```sh
ids=$(git diff 95f477bbf -- packages/backend/src/modules/inference/catalog/curated-models.ts | awk -F'|' '/^\+  [a-z0-9-]+\|/ { print substr($1, 4) }' | paste -sd, -)
pnpm exec tsx scripts/catalog/check-rows.ts --only "$ids"
(cd packages/backend && pnpm exec tsx ../../scripts/catalog/recommendation-sweep.ts "$ids")
```

The stack updater’s shell fixture expects GNU sed. On macOS, put the existing GNU sed directory first in the test process’s PATH. Live inference, benchmarks and deployment remain outside these catalog checks.
