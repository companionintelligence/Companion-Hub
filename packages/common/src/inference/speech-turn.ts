/** A fetch implementation bound to the caller's authenticated Companion Hub. */
export type SpeechPoolFetch = (path: string, init: RequestInit) => Promise<Response>;

const speechModel = 'ci-avatar-selective-35b-a3b';
const endpoint = '/api/inference/pool/v1/chat/completions';

/**
 * Call at speech onset. Only the system instruction is sent before recognition.
 * Consume the returned commit response as ordinary OpenAI streaming chat. Do not
 * retry a claim on another worker or send a partial transcript on cancellation.
 */
export function beginSpeechTurn(send: SpeechPoolFetch, system: string, maxTokens = 100) {
  if (!system.trim() || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 128) {
    throw new Error('Invalid voice turn configuration');
  }
  const session = crypto.randomUUID();
  const controller = new AbortController();
  const prefix = { role: 'system', content: system };
  const common = { model: speechModel, temperature: 0, max_tokens: maxTokens };
  let closed = false;

  function post(payload: Record<string, unknown>, signal: AbortSignal) {
    return send(endpoint, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: { 'Content-Type': 'application/json', 'X-Hub-Pool-Session': session },
      body: JSON.stringify({ ...common, ...payload }),
    });
  }

  async function start(): Promise<string> {
    const response = await post({ messages: [prefix], ci_voice: { action: 'start' } }, AbortSignal.timeout(4000));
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
      () => true,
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
            messages: [prefix, { role: 'user', content: text }],
            ci_voice: { action: 'commit', ticket },
            stream: true,
            stream_options: { include_usage: true },
          },
          AbortSignal.any([controller.signal, AbortSignal.timeout(55000)]),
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
