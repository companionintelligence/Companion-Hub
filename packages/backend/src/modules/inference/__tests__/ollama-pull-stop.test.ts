import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { LoggerService } from '@/core/logger/logger.service';
import { OllamaBackend } from '../backends/ollama.backend';

/** Whichever settles first: `promise`, or `fallback` after `ms`. */
function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([promise, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

/**
 * Ollama's `/api/pull` over a real socket: two progress lines, then the stream stays open the way it
 * does through a download of several GB. Ollama stops a pull when its client hangs up (the request's
 * context is cancelled), so hanging up is what stopping a download has to do.
 */
describe('OllamaBackend.pullModel with a signal', () => {
  let server: Server;
  let hungUp: Promise<'hung up'>;
  const configuredUrl = process.env.OLLAMA_URL;

  beforeEach(async () => {
    let noteHangUp: () => void = () => undefined;
    hungUp = new Promise((resolve) => {
      noteHangUp = () => resolve('hung up');
    });
    server = createServer((req, res) => {
      if (req.url === '/api/version') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ version: '0.40.19' }));
        return;
      }
      if (req.url === '/api/pull') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ status: 'pulling manifest' })}\n`);
        res.write(`${JSON.stringify({ status: 'pulling 7f1a', digest: 'sha256:7f1a', total: 1000, completed: 250 })}\n`);
        // The response never ends, so it closes only when the connection does.
        res.on('close', noteHangUp);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.OLLAMA_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    if (configuredUrl === undefined) delete process.env.OLLAMA_URL;
    else process.env.OLLAMA_URL = configuredUrl;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('hangs up on Ollama and rejects as soon as the signal aborts, so Ollama stops downloading', async () => {
    const backend = new OllamaBackend(mock<LoggerService>());
    const controller = new AbortController();
    const seen: number[] = [];

    const pull = backend.pullModel(
      'gemma3:270m',
      (progress) => {
        seen.push(progress.percent);
        if (progress.percent === 25) controller.abort();
      },
      controller.signal,
    );

    const outcome = await within(
      pull.then(
        () => 'finished',
        (err: Error) => err.message,
      ),
      2000,
      'still downloading',
    );
    expect(outcome).toBe('Stopped downloading gemma3:270m');
    expect(seen).toEqual([0, 25]);
    expect(await within(hungUp, 2000, 'connection still open' as 'hung up')).toBe('hung up');
  });

  it('sends nothing to Ollama when the signal has already aborted', async () => {
    const backend = new OllamaBackend(mock<LoggerService>());
    const controller = new AbortController();
    controller.abort();

    await expect(backend.pullModel('gemma3:270m', undefined, controller.signal)).rejects.toThrow('Stopped downloading gemma3:270m');
    expect(await within(hungUp, 200, 'never asked' as 'hung up')).toBe('never asked');
  });
});
