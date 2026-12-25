/** The Ollama that runs as a service on this machine. An installed Hub uses it: no shipped compose file starts one. */

import { runCapture } from './cli-proc.js';
import { OLLAMA_RESOLVE_HOST_SH } from './fleet-ollama-version.js';

/**
 * The `OLLAMA_HOST` that reaches this machine's Ollama. Its CLI dials loopback unless told otherwise.
 * A service bound to its tailnet address answers nothing there, so the CLI reads "could not connect"
 * on a node that is serving fine. An `OLLAMA_HOST` the operator set stays in charge.
 */
export function hostOllamaEnv(): Record<string, string> {
  if (process.env.OLLAMA_HOST || process.platform === 'win32') return {};
  const { stdout, ok } = runCapture('sh', ['-c', [...OLLAMA_RESOLVE_HOST_SH, 'printf %s "$host"'].join('\n')]);
  return ok && stdout ? { OLLAMA_HOST: stdout } : {};
}
