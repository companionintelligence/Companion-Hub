/** A fetch implementation bound to the caller's authenticated Companion Hub. */
export type SpeechPoolFetch = (path: string, init: RequestInit) => Promise<Response>;

export interface SpeechTurnOptions {
  /** Completed pairs, authorized for prefill at speech onset. No current transcript. */
  history?: readonly { role: 'user' | 'assistant'; content: string }[];
  /** Explicitly authorized ordinary chat transport, only on a pre-ticket capacity refusal. */
  busyFallback?: { send: SpeechPoolFetch; model: string };
}

const speechModel = 'ci-avatar-selective-35b-a3b';
const endpoint = '/api/inference/pool/v1/chat/completions';

/**
 * Call at speech onset. Only the system instruction and optional completed history are sent before recognition.
 * Consume the returned commit response as ordinary OpenAI streaming chat. Do not
 * retry a claim on another worker or send a partial transcript on cancellation.
 */
export function beginSpeechTurn(send: SpeechPoolFetch, system: string, maxTokens = 100, options: SpeechTurnOptions = {}) {
  if (!system.trim() || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 128) {
    throw new Error('Invalid voice turn configuration');
  }
  const history = options.history ?? [];
  if (!Array.isArray(history) || history.length > 16 || history.length % 2 !== 0) {
    throw new Error('Invalid voice history');
  }
  const prefix = [{ role: 'system', content: system }];
  for (const [i, message] of history.entries()) {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    const content = message?.content;
    if (message?.role !== role || typeof content !== 'string' || !content.trim()) throw new Error('Invalid voice history');
    prefix.push({ role, content });
  }
  const fallback = options.busyFallback && { ...options.busyFallback };
  if (fallback && (typeof fallback.send !== 'function' || typeof fallback.model !== 'string' || !fallback.model.trim())) {
    throw new Error('Invalid voice fallback');
  }
  const session = crypto.randomUUID();
  const controller = new AbortController();
  const common = { model: speechModel, temperature: 0, max_tokens: maxTokens };
  let closed = false;

  function post(payload: Record<string, unknown>, signal: AbortSignal, alternate = false) {
    const target = alternate ? fallback : undefined;
    return (target?.send ?? send)(endpoint, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: { 'Content-Type': 'application/json', 'X-Hub-Pool-Session': target ? crypto.randomUUID() : session },
      body: JSON.stringify({ ...common, ...payload, model: target?.model ?? speechModel }),
    });
  }

  async function start(): Promise<string | null> {
    const response = await post({ messages: prefix, ci_voice: { action: 'start' } }, AbortSignal.timeout(4000));
    // Never infer capacity from a generic proxy error, rate limit or invalid ticket.
    if (response.status === 409 && fallback) {
      const conflict = (await response.json().catch(() => null)) as { error?: { code?: unknown }; ci_voice?: unknown } | null;
      if (conflict?.error?.code === 'voice_slot_busy' && !('ci_voice' in conflict)) return null;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Voice start failed (${response.status})`);
    }
    const data = (await response.json()) as { model?: unknown; ci_voice?: { ticket?: unknown; status?: unknown } };
    const ticket = data?.ci_voice?.ticket;
    if (data?.model !== speechModel || data?.ci_voice?.status !== 'listening' || typeof ticket !== 'string' || !/^[a-f0-9]{64}$/.test(ticket)) {
      throw new Error('Hub worker did not acknowledge speech onset');
    }
    return ticket;
  }

  const receipt = start();
  // A failed start may arrive while recognition is still in progress.
  async function release() {
    const ticket = await receipt.catch(() => undefined);
    if (ticket) {
      const res = await post({ messages: [], ci_voice: { action: 'cancel', ticket } }, AbortSignal.timeout(2000));
      await res.body?.cancel();
      if (!res.ok) throw new Error(`Voice cancellation failed (${res.status})`);
    }
  }

  return {
    ready: receipt.then(
      (ticket) => ticket !== null,
      () => false,
    ),
    async cancel() {
      controller.abort();
      if (closed) return;
      closed = true;
      await release();
    },
    async commit(text: string): Promise<Response> {
      if (closed) throw new Error('Voice turn already closed');
      closed = true;
      if (!text.trim()) {
        await release();
        throw new Error('Empty transcript');
      }
      const ticket = await receipt;
      try {
        controller.signal.throwIfAborted();
        const response = await post(
          {
            messages: [...prefix, { role: 'user', content: text }],
            ...(ticket ? { ci_voice: { action: 'commit', ticket } } : {}),
            stream: true,
            stream_options: { include_usage: true },
          },
          AbortSignal.any([controller.signal, AbortSignal.timeout(55000)]),
          ticket === null,
        );
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`Voice commit failed (${response.status})`);
        }
        return response;
      } catch (error) {
        await release().catch(() => undefined);
        throw error;
      }
    },
  };
}
