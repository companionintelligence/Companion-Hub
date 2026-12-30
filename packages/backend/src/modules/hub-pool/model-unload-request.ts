/** What an app is told when it asks the proxy to change the models on this Hub. */
export const MODEL_MANAGEMENT_REFUSED =
  'Apps on this Hub can use its AI models but not download, delete, change or unload them. Manage models in Settings > AI on the Hub.';

const SECONDS_PER_UNIT: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 1e-3, us: 1e-6, µs: 1e-6, μs: 1e-6, ns: 1e-9 };

/** Ollama's `keep_alive` in seconds: a number, or a Go duration such as `5m` or `1h30m`. Null for anything else. */
function keepAliveSeconds(value: unknown): number | null {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^[+-]?\d+(\.\d*)?$/.test(text)) return Number(text);
  if (!/^[+-]?((\d+\.?\d*|\.\d+)(h|ms|m|s|us|µs|μs|ns))+$/.test(text)) return null;
  let seconds = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+\.?\d*|\.\d+)(h|ms|m|s|us|µs|μs|ns)/g)) {
    seconds += Number(amount) * (SECONDS_PER_UNIT[unit as string] as number);
  }
  return text.startsWith('-') ? -seconds : seconds;
}

/** The field that holds the work on each of Ollama's own routes that take a `keep_alive`. */
const WORK_FIELD: Record<string, string> = {
  '/api/generate': 'prompt',
  '/api/chat': 'messages',
  '/api/embed': 'input',
  '/api/embeddings': 'prompt',
};

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.every((item) => item === ''));
}

/**
 * Whether a request to one of Ollama's own routes does nothing but unload its model. Ollama has no
 * unload call: a request with no work and a `keep_alive` of 0 is one. With no work and a longer
 * `keep_alive` it loads the model for use, and with work the model answers first; both are use.
 */
export function isModelUnloadRequest(path: string, body: unknown): boolean {
  const field = WORK_FIELD[path];
  if (!field || typeof body !== 'object' || body === null) return false;
  const request = body as Record<string, unknown>;
  const keepAlive = keepAliveSeconds(request.keep_alive);
  return keepAlive !== null && keepAlive >= 0 && keepAlive < 1 && isEmpty(request[field]);
}
