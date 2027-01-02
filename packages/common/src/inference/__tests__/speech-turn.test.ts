import { describe, expect, it, vi } from 'vitest';
import { beginSpeechTurn, type SpeechPoolFetch } from '../speech-turn.js';

const model = 'ci-avatar-selective-35b-a3b';
const ticket = '9a'.repeat(32);
const system = 'Answer in a single sentence.';
const text = 'Which plant could I grow?';
const prefix = { role: 'system', content: system };
const listening = { model, ci_voice: { status: 'listening', ticket } };

function transport() {
  const send = vi.fn<SpeechPoolFetch>();
  const payload = (i: number) => JSON.parse(String(send.mock.calls[i]?.[1].body));
  const session = (i: number) => new Headers(send.mock.calls[i]?.[1].headers).get('X-Hub-Pool-Session');
  return { send, payload, session };
}

function pendingStart() {
  const mock = transport();
  let acknowledge: () => void;
  mock.send.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      acknowledge = () => resolve(Response.json(listening));
    }),
  );
  return { ...mock, acknowledge: () => acknowledge() };
}

describe('beginSpeechTurn', () => {
  it('starts system-only loading immediately and commits recognized words on the same session', async () => {
    const { send, payload, session, acknowledge } = pendingStart();
    const stream = new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    send.mockResolvedValueOnce(stream);
    const turn = beginSpeechTurn(send, system, 45);
    expect(send).toHaveBeenCalledTimes(1);
    const config = { model, temperature: 0, max_tokens: 45 };
    expect(payload(0)).toEqual({ ...config, messages: [prefix], ci_voice: { action: 'start' } });
    const reply = turn.commit(text);
    expect(send).toHaveBeenCalledTimes(1);
    acknowledge();
    expect(await turn.ready).toBe(true);
    expect(await reply).toBe(stream);
    expect(stream.bodyUsed).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    expect(payload(1)).toEqual({
      ...config,
      messages: [prefix, { role: 'user', content: text }],
      stream: true,
      stream_options: { include_usage: true },
      ci_voice: { action: 'commit', ticket },
    });
    expect(session(0)).toBeTruthy();
    expect(session(1)).toBe(session(0));
    for (const [path, init] of send.mock.calls) {
      expect(path).toBe('/api/inference/pool/v1/chat/completions');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('uses a distinct routing session for each utterance', async () => {
    const { send, session } = transport();
    send.mockImplementation(async () => new Response(null, { status: 503 }));
    await Promise.all([beginSpeechTurn(send, system).ready, beginSpeechTurn(send, system).ready]);
    expect(session(0)).not.toBe(session(1));
  });

  it('rejects invalid configuration before contacting the Hub', () => {
    const { send } = transport();
    expect(() => beginSpeechTurn(send, '  ')).toThrow('Invalid voice turn configuration');
    for (const limit of [0, 129, 2.5, Number.NaN]) {
      expect(() => beginSpeechTurn(send, system, limit)).toThrow('Invalid voice turn configuration');
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { ...listening, model: 'other' },
    { model, ci_voice: { ticket, status: 'busy' } },
    { model, ci_voice: { ticket: 'bad', status: 'listening' } },
    { model, ci_voice: { ticket: 'z'.repeat(64), status: 'listening' } },
    { model },
    null,
  ])('keeps the transcript local on an invalid acknowledgement %#', async (data) => {
    const { send } = transport();
    send.mockResolvedValueOnce(Response.json(data));
    const turn = beginSpeechTurn(send, system);
    expect(await turn.ready).toBe(false);
    await expect(turn.commit(text)).rejects.toThrow('Hub worker did not acknowledge speech onset');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reports a busy worker without retrying on another backend', async () => {
    const { send } = transport();
    send.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const turn = beginSpeechTurn(send, system);
    expect(await turn.ready).toBe(false);
    await expect(turn.commit(text)).rejects.toThrow('Voice start failed (429)');
    await turn.cancel();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending start once its ticket arrives without sending any user text', async () => {
    const { send, payload, session, acknowledge } = pendingStart();
    send.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const turn = beginSpeechTurn(send, system);
    const cancelled = turn.cancel();
    expect(send).toHaveBeenCalledTimes(1);
    acknowledge();
    await cancelled;
    await turn.cancel();
    await expect(turn.commit(text)).rejects.toThrow('Voice turn already closed');
    expect(send).toHaveBeenCalledTimes(2);
    expect(payload(1)).toEqual({
      model,
      temperature: 0,
      max_tokens: 100,
      messages: [],
      ci_voice: { action: 'cancel', ticket },
    });
    expect(session(1)).toBe(session(0));
  });

  it('reports a rejected cancel and keeps the turn closed', async () => {
    const { send, payload } = transport();
    const refusal = new Response('Ticket expired', { status: 410 });
    send.mockResolvedValueOnce(Response.json(listening)).mockResolvedValueOnce(refusal);
    const turn = beginSpeechTurn(send, system);
    await expect(turn.cancel()).rejects.toThrow('Voice cancellation failed (410)');
    expect(refusal.bodyUsed).toBe(true);
    expect(payload(1)).toMatchObject({ messages: [], ci_voice: { action: 'cancel', ticket } });
    await expect(turn.commit(text)).rejects.toThrow('Voice turn already closed');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('releases the slot on a blank final transcript', async () => {
    const { send, payload } = transport();
    send.mockResolvedValueOnce(Response.json(listening)).mockResolvedValueOnce(new Response(null, { status: 204 }));
    const turn = beginSpeechTurn(send, system);
    await expect(turn.commit(' \n ')).rejects.toThrow('Empty transcript');
    expect(payload(1)).toMatchObject({ messages: [], ci_voice: { action: 'cancel', ticket } });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('refuses duplicate commits while waiting for the first acknowledgement', async () => {
    const { send, acknowledge } = pendingStart();
    send.mockResolvedValueOnce(new Response('ok'));
    const turn = beginSpeechTurn(send, system);
    const first = turn.commit(text);
    await expect(turn.commit('duplicate')).rejects.toThrow('Voice turn already closed');
    acknowledge();
    expect((await first).ok).toBe(true);
    await expect(turn.commit('retry')).rejects.toThrow('Voice turn already closed');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('never hands a transcript to the transport if aborted while waiting for a ticket', async () => {
    const { send, acknowledge, payload } = pendingStart();
    send.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const turn = beginSpeechTurn(send, system);
    const first = turn.commit(text);
    const stopped = turn.cancel();
    acknowledge();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await stopped;
    expect(send).toHaveBeenCalledTimes(2);
    expect(payload(1)).toMatchObject({ messages: [], ci_voice: { action: 'cancel', ticket } });
  });

  it('aborts an in-flight request and releases the ticket with a fresh signal', async () => {
    const { send, payload } = transport();
    let started: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    send
      .mockResolvedValueOnce(Response.json(listening))
      .mockImplementationOnce(
        (_path, { signal }) =>
          new Promise<Response>((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            started();
          }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const turn = beginSpeechTurn(send, system);
    const reply = turn.commit(text);
    await pending;
    await turn.cancel();
    await expect(reply).rejects.toMatchObject({ name: 'AbortError' });
    expect(send.mock.calls[1]?.[1].signal?.aborted).toBe(true);
    expect(send.mock.calls[2]?.[1].signal?.aborted).toBe(false);
    expect(payload(2)).toMatchObject({ messages: [], ci_voice: { action: 'cancel', ticket } });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('preserves the original error even when cleanup also fails', async () => {
    const { send, payload } = transport();
    send
      .mockResolvedValueOnce(Response.json(listening))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error('worker gone'));
    const turn = beginSpeechTurn(send, system);
    await expect(turn.commit(text)).rejects.toThrow('Voice commit failed (503)');
    expect(payload(2)).toMatchObject({ messages: [], ci_voice: { action: 'cancel', ticket } });
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe('speech turn admission', () => {
  const busy = () => Response.json({ error: { code: 'voice_slot_busy' } }, { status: 409 });
  const chat = 'ordinary-chat';
  const pair = () => [
    { role: 'user' as const, content: 'Which pot?' },
    { role: 'assistant' as const, content: 'The blue one.' },
  ];

  it('snapshots completed history for both requests and drops unrelated fields', async () => {
    const { send, payload } = transport();
    send.mockResolvedValueOnce(Response.json(listening)).mockResolvedValueOnce(new Response('ok'));
    const history = pair().map((message) => ({ ...message, private: 'metadata' }));
    const turn = beginSpeechTurn(send, system, 128, { history });
    for (const entry of history) entry.content = 'changed';
    history.push(...history);
    await turn.commit(text);
    expect(payload(0).messages).toEqual([prefix, ...pair()]);
    expect(payload(1).messages).toEqual([prefix, ...pair(), { role: 'user', content: text }]);
  });

  it('does not prefill incomplete, reversed, empty or excessive history', () => {
    const { send } = transport();
    for (const history of [
      pair().slice(1),
      pair().reverse(),
      pair().map((message) => ({ ...message, content: ' ' })),
      Array(9).fill(pair()).flat(),
    ]) {
      expect(() => beginSpeechTurn(send, system, 128, { history })).toThrow('Invalid voice history');
    }
    expect(() => beginSpeechTurn(send, system, 128, { busyFallback: { send, model: ' ' } })).toThrow('Invalid voice fallback');
    expect(send).not.toHaveBeenCalled();
  });

  it('uses a new authorized stream only after a voice slot conflict and a final transcript', async () => {
    const slot = transport();
    const alt = transport();
    slot.send.mockResolvedValueOnce(busy());
    const response = new Response('data: [DONE]');
    alt.send.mockResolvedValueOnce(response);
    const busyFallback = { send: alt.send, model: chat };
    const turn = beginSpeechTurn(slot.send, system, 64, { history: pair(), busyFallback });
    busyFallback.model = 'changed';
    expect(await turn.ready).toBe(false);
    expect(alt.send).not.toHaveBeenCalled();
    expect(await turn.commit(text)).toBe(response);
    expect(alt.payload(0)).toEqual({
      messages: [prefix, ...pair(), { role: 'user', content: text }],
      temperature: 0,
      stream: true,
      stream_options: { include_usage: true },
      model: chat,
      max_tokens: 64,
    });
    expect(alt.session(0)).not.toBe(slot.session(0));
    await expect(turn.commit(text)).rejects.toThrow('already closed');
    await turn.cancel();
    expect(alt.send.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    expect(slot.send).toHaveBeenCalledTimes(1);
    expect(alt.send).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404, 408, 429, 500, 502, 503])('never reroutes a %i', async (status) => {
    const { send } = transport();
    const alt = transport();
    send.mockResolvedValueOnce(Response.json({ error: { code: 'voice_slot_busy' } }, { status }));
    const turn = beginSpeechTurn(send, system, 32, { busyFallback: { send: alt.send, model: chat } });
    await expect(turn.commit(text)).rejects.toThrow('Voice start failed');
    expect(send).toHaveBeenCalledTimes(1);
    expect(alt.send).not.toHaveBeenCalled();
  });

  it('refuses ambiguous conflicts, disabled fallback, expired tickets and unrecognized bodies', async () => {
    const { send } = transport();
    const alt = transport();
    const busyFallback = { send: alt.send, model: chat };
    send.mockResolvedValueOnce(busy());
    await expect(beginSpeechTurn(send, system).commit(text)).rejects.toThrow('Voice start failed (409)');
    for (const body of ['not JSON', '{}', '{"error":{"code":"expired"}}', '{"error":{"code":"voice_slot_busy"},"ci_voice":{"ticket":"x"}}']) {
      send.mockResolvedValueOnce(new Response(body, { status: 409 }));
      await expect(beginSpeechTurn(send, system, 64, { busyFallback }).commit(text)).rejects.toThrow('Voice start failed (409)');
    }
    send.mockResolvedValueOnce(Response.json(listening)).mockResolvedValueOnce(busy()).mockResolvedValueOnce(new Response(null));
    await expect(beginSpeechTurn(send, system, 64, { busyFallback }).commit(text)).rejects.toThrow('Voice commit failed (409)');
    expect(alt.send).not.toHaveBeenCalled();
  });

  it('never uses ordinary chat on cancellation or an empty transcript', async () => {
    const { send } = transport();
    const alt = transport();
    const busyFallback = { send: alt.send, model: chat };
    send.mockResolvedValueOnce(busy()).mockResolvedValueOnce(busy()).mockResolvedValueOnce(busy());
    await beginSpeechTurn(send, system, 32, { busyFallback }).cancel();
    await expect(beginSpeechTurn(send, system, 32, { busyFallback }).commit('  ')).rejects.toThrow('Empty transcript');
    const pending = beginSpeechTurn(send, system, 32, { busyFallback });
    const reply = pending.commit(text);
    await pending.cancel();
    await expect(reply).rejects.toMatchObject({ name: 'AbortError' });
    expect(send).toHaveBeenCalledTimes(3);
    expect(alt.send).not.toHaveBeenCalled();
  });
});
