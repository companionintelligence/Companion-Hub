#!/usr/bin/env tsx
import { runCli } from './lib/cli-dispatch.js';
import { addDesktopDockerToPath } from './lib/docker-cli-path.js';

// Before any command runs docker: on Windows the desktop app's docker.exe may not be on PATH.
addDesktopDockerToPath();

runCli(process.argv.slice(2)).catch((error) => {
  console.error('ci-hub cli failed', error);
  process.exit(1);
});
