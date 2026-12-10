import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const file = process.argv[2];
const steps = process.argv[3] ?? "8";
const quint = process.env.QUINT ?? "quint";
if (!file) {
  console.error("usage: node check.mjs <model.qnt> [max-steps]");
  process.exit(2);
}
const model = join(dir, file);
for (const args of [
  ["run", "--max-samples", "200", "--max-steps", steps, "--seed", "1", model],
  ["verify", "--max-steps", steps, model],
]) {
  const result = spawnSync(quint, args, { stdio: "inherit" });
  if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1);
}
