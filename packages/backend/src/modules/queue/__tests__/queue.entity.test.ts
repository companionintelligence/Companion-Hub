import { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AMQPError, type Connection, type RPCClient } from 'rabbitmq-client';
import { z } from 'zod';
import { appEventResultSchema } from '../entities/app-events';
import { EventPublisher } from '../event.publisher';
import { QUEUE_UNAVAILABLE_CODE } from '../queue.constants';
import { deriveQueueSigningKey, signQueueMessage } from '../message-signing';
import { Queue } from '../queue.entity';

describe('Queue', () => {
  it('preserves optional result fields (e.g. warningCode) with the real app-events result schema', async () => {
    const logger = mock<LoggerService>();
    const rabbit = mock<Connection>();
    const rpcClient = mock<RPCClient>();
    const publisher = mock<EventPublisher>();
    // Regression: publish() validates the RPC reply with resultSchema.safeParse and
    // zod strips unknown keys — a runtime schema narrower than appEventResultSchema
    // silently drops fields like warningCode before the publisher-side handler runs.
    const queue = new Queue(rabbit, rpcClient, publisher, 'app-events-queue', 1, z.object({ requestId: z.string() }), appEventResultSchema, logger);

    rpcClient.send.mockResolvedValue({
      body: { success: true, message: 'partial', warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT', errorCode: 'x', cancelled: false },
    } as never);

    const result = await queue.publish({ requestId: 'req-1' });

    expect(result).toMatchObject({ success: true, warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT', errorCode: 'x', cancelled: false });
  });
  it('fails fast when RabbitMQ is degraded', async () => {
    const logger = mock<LoggerService>();
    const rabbit = mock<Connection>();
    const rpcClient = mock<RPCClient>();
    const publisher = mock<EventPublisher>();
    const queue = new Queue(
      rabbit,
      rpcClient,
      publisher,
      'app-events-queue',
      1,
      z.object({ requestId: z.string() }),
      z.object({ success: z.boolean(), message: z.string() }),
      logger,
      () => false,
      () => ({ status: 'degraded', ready: false, attempts: 2, lastError: 'socket closed' }),
    );

    const result = await queue.publish({ requestId: 'req-1' });

    expect(result).toEqual({
      success: false,
      message: "Queue 'app-events-queue' is unavailable while RabbitMQ is degraded. Last error: socket closed",
      errorCode: QUEUE_UNAVAILABLE_CODE,
    });
    expect(rpcClient.send).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith("Queue 'app-events-queue' is unavailable while RabbitMQ is degraded. Last error: socket closed");
  });

  it('names why a publish would be refused, so a caller can refuse before recording anything', () => {
    const logger = mock<LoggerService>();
    let ready = false;
    const queue = new Queue(
      mock<Connection>(),
      mock<RPCClient>(),
      mock<EventPublisher>(),
      'app-events-queue',
      1,
      z.object({ requestId: z.string() }),
      z.object({ success: z.boolean(), message: z.string() }),
      logger,
      () => ready,
      () => ({ status: 'degraded', ready, attempts: 3, lastError: 'getaddrinfo EAI_AGAIN ci-os-hub-queue' }),
    );

    expect(queue.unavailableReason()).toBe(
      "Queue 'app-events-queue' is unavailable while RabbitMQ is degraded. Last error: getaddrinfo EAI_AGAIN ci-os-hub-queue",
    );

    ready = true;
    expect(queue.unavailableReason()).toBeUndefined();
  });

  // core-14 (2026-09-17): the factory reported ready while its connection was
  // closing, so the gate let the publish through and every channel open failed.
  // No frame was written, so the caller must be able to tell nothing ran.
  it('marks a publish that could not open a channel as never dispatched', async () => {
    const logger = mock<LoggerService>();
    const rpcClient = mock<RPCClient>();
    const queue = new Queue(
      mock<Connection>(),
      rpcClient,
      mock<EventPublisher>(),
      'app-events-queue',
      1,
      z.object({ requestId: z.string() }),
      z.object({ success: z.boolean(), message: z.string() }),
      logger,
    );

    rpcClient.send.mockRejectedValue(new Error('channel creation failed; connection is closing') as never);

    const result = await queue.publish({ requestId: 'req-1' });

    expect(result).toEqual({ success: false, message: 'channel creation failed; connection is closing', errorCode: QUEUE_UNAVAILABLE_CODE });
  });

  it('does not mark an RPC timeout as never dispatched, because the command may still be running', async () => {
    const logger = mock<LoggerService>();
    const rpcClient = mock<RPCClient>();
    const queue = new Queue(
      mock<Connection>(),
      rpcClient,
      mock<EventPublisher>(),
      'app-events-queue',
      1,
      z.object({ requestId: z.string() }),
      z.object({ success: z.boolean(), message: z.string() }),
      logger,
    );
    // The library marks this constructor internal; it is the error RPCClient.send raises.
    const RealAMQPError = AMQPError as unknown as new (code: string, message: string) => AMQPError;
    const timeout = new RealAMQPError('RPC_TIMEOUT', 'RPC response timed out');

    rpcClient.send.mockRejectedValue(timeout as never);

    const result = await queue.publish({ requestId: 'req-1' });

    expect(result).toEqual({ success: false, message: 'RPC response timed out' });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('The queue timed out'));
  });

  it('publishes through RPC when the queue connection is ready', async () => {
    const logger = mock<LoggerService>();
    const rabbit = mock<Connection>();
    const rpcClient = mock<RPCClient>();
    const publisher = mock<EventPublisher>();
    const queue = new Queue(
      rabbit,
      rpcClient,
      publisher,
      'app-events-queue',
      1,
      z.object({ requestId: z.string() }),
      z.object({ success: z.boolean(), message: z.string() }),
      logger,
    );

    rpcClient.send.mockResolvedValue({ body: { success: true, message: 'ok' } } as never);

    const result = await queue.publish({ requestId: 'req-1' });

    expect(result).toEqual({ success: true, message: 'ok' });
    expect(rpcClient.send).toHaveBeenCalledWith('app-events-queue', { requestId: 'req-1' });
  });

  it('retries once when the queue is briefly closing channels during reconnect', async () => {
    const logger = mock<LoggerService>();
    const rabbit = mock<Connection>();
    const rpcClient = mock<RPCClient>();
    const publisher = mock<EventPublisher>();
    const queue = new Queue(
      rabbit,
      rpcClient,
      publisher,
      'app-events-queue',
      1,
      z.object({ requestId: z.string() }),
      z.object({ success: z.boolean(), message: z.string() }),
      logger,
    );

    rpcClient.send
      .mockRejectedValueOnce(new Error('channel creation failed; connection is closing') as never)
      .mockResolvedValueOnce({ body: { success: true, message: 'ok-after-retry' } } as never);

    const result = await queue.publish({ requestId: 'req-1' });

    expect(result).toEqual({ success: true, message: 'ok-after-retry' });
    expect(rpcClient.send).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Transient queue error for app-events-queue; retrying once'));
  });

  it('skips cron execution when the queue connection is not ready', async () => {
    vi.useFakeTimers();

    const logger = mock<LoggerService>();
    const rabbit = mock<Connection>();
    const rpcClient = mock<RPCClient>();
    const publisher = mock<EventPublisher>();
    const queue = new Queue(
      rabbit,
      rpcClient,
      publisher,
      'cron-queue',
      1,
      z.object({ requestId: z.string() }),
      z.object({ success: z.boolean(), message: z.string() }),
      logger,
      () => false,
      () => ({ status: 'degraded', ready: false, attempts: 1, lastError: 'connection lost' }),
    );

    queue.publishRepeatable({ requestId: 'cron-1' }, '* * * * * *');

    // Advance past cron tick
    await vi.advanceTimersByTimeAsync(1500);

    expect(rpcClient.send).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping cron job for queue cron-queue'));

    queue.stopAllCronTasks();
    vi.useRealTimers();
  });

  it('refreshes RPC client when rebound on the same connection instance', async () => {
    const logger = mock<LoggerService>();
    const rabbit = mock<Connection>();
    const staleRpcClient = mock<RPCClient>();
    const stalePublisher = mock<EventPublisher>();
    staleRpcClient.close.mockResolvedValue(undefined);
    stalePublisher.close.mockResolvedValue(undefined);

    const queue = new Queue(
      rabbit,
      staleRpcClient,
      stalePublisher,
      'app-events-queue',
      1,
      z.object({ requestId: z.string() }),
      z.object({ success: z.boolean(), message: z.string() }),
      logger,
    );

    const freshRpcClient = mock<RPCClient>();
    const freshPublisher = mock<EventPublisher>();
    freshRpcClient.send.mockResolvedValue({ body: { success: true, message: 'fresh client' } } as never);

    queue.rebindConnection(rabbit, freshRpcClient, freshPublisher);

    const result = await queue.publish({ requestId: 'req-same-conn' });

    expect(result).toEqual({ success: true, message: 'fresh client' });
    expect(freshRpcClient.send).toHaveBeenCalledWith('app-events-queue', { requestId: 'req-same-conn' });
    expect(staleRpcClient.send).not.toHaveBeenCalled();
    expect(staleRpcClient.close).toHaveBeenCalled();
  });

  it('uses new RPC client and publisher after rebindConnection', async () => {
    const logger = mock<LoggerService>();
    const rabbit = mock<Connection>();
    const rpcClient = mock<RPCClient>();
    const publisher = mock<EventPublisher>();
    rpcClient.close.mockResolvedValue(undefined);
    publisher.close.mockResolvedValue(undefined);
    const queue = new Queue(
      rabbit,
      rpcClient,
      publisher,
      'app-events-queue',
      1,
      z.object({ requestId: z.string() }),
      z.object({ success: z.boolean(), message: z.string() }),
      logger,
    );

    // Rebind to a new connection with new RPC client
    const newRabbit = mock<Connection>();
    const newRpcClient = mock<RPCClient>();
    const newPublisher = mock<EventPublisher>();
    newRpcClient.send.mockResolvedValue({ body: { success: true, message: 'rebound' } } as never);

    queue.rebindConnection(newRabbit, newRpcClient, newPublisher);

    const result = await queue.publish({ requestId: 'req-2' });

    expect(result).toEqual({ success: true, message: 'rebound' });
    expect(newRpcClient.send).toHaveBeenCalledWith('app-events-queue', { requestId: 'req-2' });
    expect(rpcClient.send).not.toHaveBeenCalled();
  });

  it('registers a consumer error handler so setup failures do not crash the process', () => {
    const logger = mock<LoggerService>();
    const consumer = { on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
    const rabbit = mock<Connection>();
    rabbit.createConsumer.mockReturnValue(consumer as never);
    const rpcClient = mock<RPCClient>();
    const publisher = mock<EventPublisher>();
    const queue = new Queue(
      rabbit,
      rpcClient,
      publisher,
      'app-events-queue',
      1,
      z.object({ requestId: z.string() }),
      z.object({ success: z.boolean(), message: z.string() }),
      logger,
    );

    queue.onEvent(async () => {
      /* no-op */
    });

    expect(rabbit.createConsumer).toHaveBeenCalled();
    expect(consumer.on).toHaveBeenCalledWith('error', expect.any(Function));
  });
});

describe('Queue — per-message authentication', () => {
  const KEY = deriveQueueSigningKey('hub-jwt-secret');
  const schema = z.object({ requestId: z.string(), command: z.string().optional() });
  const result = z.object({ success: z.boolean(), message: z.string() });

  function signedQueue() {
    const logger = mock<LoggerService>();
    const consumer = { on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
    const rabbit = mock<Connection>();
    let handler: ((req: { body: unknown }, reply: (r: unknown) => Promise<void>) => Promise<void>) | undefined;
    rabbit.createConsumer.mockImplementation(((_opts: unknown, cb: typeof handler) => {
      handler = cb;
      return consumer;
    }) as never);
    const rpcClient = mock<RPCClient>();
    const publisher = mock<EventPublisher>();
    publisher.publish.mockResolvedValue(undefined);
    const queue = new Queue(rabbit, rpcClient, publisher, 'app-events-queue', 1, schema, result, logger, () => true, undefined, KEY);
    const callback = vi.fn().mockResolvedValue(undefined);
    queue.onEvent(callback);
    if (!handler) throw new Error('consumer handler was not registered');
    return { queue, rpcClient, publisher, logger, callback, deliver: handler };
  }

  it('signs what it publishes, and the signed body still carries the validated payload', async () => {
    const { queue, rpcClient } = signedQueue();
    rpcClient.send.mockResolvedValue({ body: { success: true, message: 'ok' } } as never);

    await queue.publish({ requestId: 'req-1', command: 'restart' });

    const [, body] = rpcClient.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(body).toMatchObject({ requestId: 'req-1', command: 'restart' });
    expect(body.__hub).toMatchObject({ v: 1, sig: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('dispatches a validly signed message with the envelope stripped, and says when it was signed', async () => {
    const { deliver, callback } = signedQueue();
    const reply = vi.fn().mockResolvedValue(undefined);
    const wire = signQueueMessage(KEY, 'app-events-queue', { requestId: 'req-2', command: 'restart' });

    await deliver({ body: wire }, reply);

    expect(callback).toHaveBeenCalledWith({ requestId: 'req-2', command: 'restart' }, reply, { sentAt: wire.__hub.ts });
  });

  it('SECURITY: refuses an unsigned command — the shape anyone holding the broker password can send', async () => {
    const { deliver, callback, publisher, logger } = signedQueue();
    const reply = vi.fn().mockResolvedValue(undefined);

    await deliver({ body: { requestId: 'req-3', command: 'uninstall' } }, reply);

    expect(callback).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith({ success: false, message: expect.stringMatching(/unauthenticated.*missing_envelope/) });
    expect(publisher.publish).toHaveBeenCalledWith(
      'rpc.rejected.app-events-queue',
      expect.objectContaining({ reason: 'missing_envelope', requestId: 'req-3' }),
    );
    expect(logger.error).toHaveBeenCalled();
  });

  it('SECURITY: refuses a tampered or replayed command', async () => {
    const { deliver, callback } = signedQueue();
    const reply = vi.fn().mockResolvedValue(undefined);
    const wire = signQueueMessage(KEY, 'app-events-queue', { requestId: 'req-4', command: 'restart' });

    await deliver({ body: { ...wire, command: 'uninstall' } }, reply);
    expect(callback).not.toHaveBeenCalled();

    await deliver({ body: wire }, reply);
    expect(callback).toHaveBeenCalledTimes(1);

    await deliver({ body: wire }, reply);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenLastCalledWith({ success: false, message: expect.stringMatching(/replayed/) });
  });

  it('signs cron-scheduled publishes at fire time', async () => {
    vi.useFakeTimers();
    try {
      const { queue, rpcClient } = signedQueue();
      rpcClient.send.mockResolvedValue({ body: { success: true, message: 'ok' } } as never);

      queue.publishRepeatable({ requestId: 'cron-1' }, '* * * * *');
      await vi.advanceTimersByTimeAsync(61_000);

      const [, body] = rpcClient.send.mock.calls[0] as [string, Record<string, unknown>];
      expect(body).toMatchObject({ requestId: 'cron-1' });
      expect(body.__hub).toMatchObject({ v: 1 });
      queue.stopAllCronTasks();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so, loudly, when constructed without a key (test-only mode)', () => {
    const logger = mock<LoggerService>();
    new Queue(mock<Connection>(), mock<RPCClient>(), mock<EventPublisher>(), 'app-events-queue', 1, schema, result, logger);

    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/no message signing key/));
  });
});

describe('Queue — commands waiting for a worker (#2731)', () => {
  const KEY = deriveQueueSigningKey('hub-jwt-secret');
  const schema = z.object({ requestId: z.string(), command: z.string().optional() });
  const result = z.object({ success: z.boolean(), message: z.string() });
  const minutes = (n: number) => n * 60_000;
  const wait = (ms: number) => new Promise<void>((resolve) => globalThis.setTimeout(resolve, ms));
  // The library marks this constructor internal; it is the error RPCClient.send raises.
  const RealAMQPError = AMQPError as unknown as new (code: string, message: string) => AMQPError;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A queue on a broker that behaves as RabbitMQ does for the Hub: its consumer takes at most `workers` messages at a
   * time, in the order they were sent, and a message waits in the broker until a worker is free. A send waits for
   * its reply, for at most `replyTimeoutMs`. A worker that is still busy at that point keeps going. The reply to a
   * request `loseReplyOf` names never reaches the publisher.
   */
  function onBroker(
    workers: number,
    run: (data: { requestId: string; command?: string }) => Promise<void>,
    replyTimeoutMs = minutes(45),
    loseReplyOf: (requestId: string) => boolean = () => false,
  ) {
    const logger = mock<LoggerService>();
    const rabbit = mock<Connection>();
    let handler: ((req: { body: unknown }, reply: (r: unknown) => Promise<void>) => Promise<void>) | undefined;
    rabbit.createConsumer.mockImplementation(((_opts: unknown, cb: typeof handler) => {
      handler = cb;
      return { on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
    }) as never);
    const inBroker: Array<{ body: unknown; settle: (reply: unknown) => void }> = [];
    let busy = 0;
    let outAtOnce = 0;
    let out = 0;
    const deliver = () => {
      while (busy < workers && inBroker.length > 0) {
        const message = inBroker.shift();
        if (!message || !handler) return;
        busy++;
        void handler({ body: message.body }, async (reply) => message.settle(reply)).finally(() => {
          busy--;
          deliver();
        });
      }
    };
    const rpcClient = mock<RPCClient>();
    rpcClient.send.mockImplementation(((_queue: string, body: unknown) => {
      out++;
      outAtOnce = Math.max(outAtOnce, out);
      return new Promise((resolve, reject) => {
        const timer = globalThis.setTimeout(() => {
          out--;
          reject(new RealAMQPError('RPC_TIMEOUT', 'RPC response timed out'));
        }, replyTimeoutMs);
        inBroker.push({
          body,
          settle: (reply) => {
            if (loseReplyOf((body as { requestId: string }).requestId)) return;
            globalThis.clearTimeout(timer);
            out--;
            resolve({ body: reply });
          },
        });
        deliver();
      });
    }) as never);
    rpcClient.close.mockResolvedValue(undefined);
    const publisher = mock<EventPublisher>();
    publisher.publish.mockResolvedValue(undefined);
    publisher.close.mockResolvedValue(undefined);
    const queue = new Queue(
      rabbit,
      rpcClient,
      publisher,
      'app-events-queue',
      workers,
      schema,
      result,
      logger,
      () => true,
      undefined,
      KEY,
      replyTimeoutMs,
    );
    const callback = vi.fn(
      async (data: { requestId: string; command?: string }, reply: (r: { success: boolean; message: string }) => Promise<void>) => {
        await run(data);
        await reply({ success: true, message: `${data.requestId} done` });
      },
    );
    queue.onEvent(callback as never);
    return { queue, rpcClient, logger, callback, maxOut: () => outAtOnce };
  }

  it('runs the commands that waited behind a 26-minute install when their turn comes', async () => {
    // Installs take the install lock inside their worker. The first one downloads for 26 minutes, and the two behind it
    // wait for the lock in the other two workers, as Companion Memory, Hermes and CyberChef did.
    let installLock = Promise.resolve();
    const { queue, logger, callback } = onBroker(3, async ({ requestId, command }) => {
      if (command !== 'install') return wait(5_000);
      const turn = installLock.then(() => wait(requestId === 'memory' ? minutes(26) : 20_000));
      installLock = turn;
      await turn;
    });

    const results = Promise.all(
      [
        { requestId: 'memory', command: 'install' },
        { requestId: 'hermes', command: 'install' },
        { requestId: 'cyberchef', command: 'install' },
        { requestId: 'openclaw', command: 'restart' },
        { requestId: 'it-tools', command: 'install' },
        { requestId: 'uptime-kuma', command: 'install' },
        { requestId: 'mazanoke', command: 'install' },
      ].map((event) => queue.publish(event)),
    );
    await vi.advanceTimersByTimeAsync(minutes(30));

    expect(await results).toEqual([
      { success: true, message: 'memory done' },
      { success: true, message: 'hermes done' },
      { success: true, message: 'cyberchef done' },
      { success: true, message: 'openclaw done' },
      { success: true, message: 'it-tools done' },
      { success: true, message: 'uptime-kuma done' },
      { success: true, message: 'mazanoke done' },
    ]);
    expect(callback).toHaveBeenCalledTimes(7);
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('expired'));
  });

  it('keeps a command in the Hub, unsigned, until a worker is free, so nothing waits in RabbitMQ', async () => {
    const { queue, rpcClient, logger, maxOut } = onBroker(1, () => wait(minutes(20)));
    const start = Date.now();

    const first = queue.publish({ requestId: 'first' });
    const second = queue.publish({ requestId: 'second' });
    await vi.advanceTimersByTimeAsync(minutes(1));

    expect(rpcClient.send).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(minutes(40));

    expect(await first).toMatchObject({ success: true });
    expect(await second).toMatchObject({ success: true });
    expect(maxOut()).toBe(1);
    // Signed when it was sent, 20 minutes after it was published.
    const [, body] = rpcClient.send.mock.calls[1] as [string, { __hub: { ts: number } }];
    expect(body.__hub.ts).toBe(start + minutes(20));
    // The log says where the command was meanwhile.
    expect(logger.info).toHaveBeenCalledWith("Every worker of queue 'app-events-queue' is busy, so the command waits in the Hub for one");
    expect(logger.info).toHaveBeenCalledWith("Sending the command on queue 'app-events-queue' after 20 min waiting for a worker");
  });

  it('tells the worker when the message was sent, which is when the wait for its reply began', async () => {
    const { queue, callback } = onBroker(1, () => wait(minutes(20)));
    const start = Date.now();

    void queue.publish({ requestId: 'first' });
    void queue.publish({ requestId: 'second' });
    await vi.advanceTimersByTimeAsync(minutes(41));

    expect(callback.mock.calls[1]?.[0]).toEqual({ requestId: 'second' });
    expect(callback.mock.calls[1]?.[2]).toEqual({ sentAt: start + minutes(20) });
  });

  it('does not send the next command while a worker is still on one whose reply timed out', async () => {
    // A download that outlives the 45 minutes the Hub waits for its reply.
    const { queue, rpcClient, logger } = onBroker(1, ({ requestId }) => wait(requestId === 'big' ? minutes(60) : 5_000));

    const big = queue.publish({ requestId: 'big' });
    await vi.advanceTimersByTimeAsync(minutes(46));
    expect(await big).toEqual({ success: false, message: 'RPC response timed out' });

    const next = queue.publish({ requestId: 'next' });
    await vi.advanceTimersByTimeAsync(minutes(4));
    expect(rpcClient.send).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(minutes(11));

    expect(await next).toEqual({ success: true, message: 'next done' });
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('expired'));
  });

  it('stops holding a timed-out command after as long again, in case its worker never answers', async () => {
    const { queue, rpcClient } = onBroker(1, ({ requestId }) => (requestId === 'stuck' ? new Promise<void>(() => undefined) : wait(5_000)));

    void queue.publish({ requestId: 'stuck' });
    await vi.advanceTimersByTimeAsync(minutes(50));
    void queue.publish({ requestId: 'next' });
    await vi.advanceTimersByTimeAsync(minutes(39));

    expect(rpcClient.send).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(minutes(2));

    expect(rpcClient.send).toHaveBeenCalledTimes(2);
  });

  it('gives the slot back at once when the reply timed out after its worker had finished', async () => {
    // The worker is done in 5 s, but its reply never reaches the publisher.
    const { queue, rpcClient } = onBroker(
      1,
      () => wait(5_000),
      minutes(45),
      (requestId) => requestId === 'lost',
    );

    const lost = queue.publish({ requestId: 'lost' });
    await vi.advanceTimersByTimeAsync(minutes(45) + 1_000);
    expect(await lost).toEqual({ success: false, message: 'RPC response timed out' });

    const next = queue.publish({ requestId: 'next' });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(rpcClient.send).toHaveBeenCalledTimes(2);
    expect(await next).toEqual({ success: true, message: 'next done' });
  });

  // The queue keeps only the sends still waiting for their reply. A list of recently finished commands would lose this
  // one once enough others had finished, and the slot would then stay taken for 45 minutes more.
  it('gives the slot back when the reply of a finished command timed out, however many commands finished meanwhile', async () => {
    const { queue, rpcClient } = onBroker(
      2,
      () => wait(1_000),
      minutes(45),
      (requestId) => requestId === 'lost',
    );

    const lost = queue.publish({ requestId: 'lost' });
    const others = (async () => {
      for (let n = 0; n < 300; n++) {
        await queue.publish({ requestId: `other-${n}` });
      }
    })();
    await vi.advanceTimersByTimeAsync(minutes(10));
    await others;
    await vi.advanceTimersByTimeAsync(minutes(35) + 1_000);
    expect(await lost).toEqual({ success: false, message: 'RPC response timed out' });

    // Both workers are free, so two commands go out at once.
    const first = queue.publish({ requestId: 'first' });
    const second = queue.publish({ requestId: 'second' });
    await vi.advanceTimersByTimeAsync(500);

    expect(rpcClient.send).toHaveBeenCalledTimes(303);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await first).toEqual({ success: true, message: 'first done' });
    expect(await second).toEqual({ success: true, message: 'second done' });
  });

  it('lets go of a timed-out command when the connection is replaced', async () => {
    const { queue, rpcClient } = onBroker(1, ({ requestId }) => (requestId === 'stuck' ? new Promise<void>(() => undefined) : wait(5_000)));

    void queue.publish({ requestId: 'stuck' });
    await vi.advanceTimersByTimeAsync(minutes(46));
    void queue.publish({ requestId: 'next' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rpcClient.send).toHaveBeenCalledTimes(1);

    // A new connection redelivers or drops what the old one had; its worker is not the one the old command held.
    queue.rebindConnection(mock<Connection>(), rpcClient, mock<EventPublisher>());
    await vi.advanceTimersByTimeAsync(1_000);

    expect(rpcClient.send).toHaveBeenCalledTimes(2);
  });

  it('answers a command no worker came free for within the reply timeout, and never sends it', async () => {
    // Its reply times out at 45 minutes, and its worker keeps the slot until it finishes at 50.
    const { queue, rpcClient, logger } = onBroker(1, ({ requestId }) => wait(requestId === 'long' ? minutes(50) : 5_000));
    const answers: unknown[] = [];

    void queue.publish({ requestId: 'long' });
    void queue.publish({ requestId: 'late', command: 'install' }).then((answer) => answers.push(answer));
    await vi.advanceTimersByTimeAsync(minutes(45) + 1_000);

    const message = "Queue 'app-events-queue' had no free worker for 45 min, so 'install' was not sent";
    expect(answers).toEqual([{ success: false, message, errorCode: QUEUE_UNAVAILABLE_CODE }]);
    expect(logger.error).toHaveBeenCalledWith(message);
    // An install answered with "timed out" stays on Installing for a worker that will never report (installApp).
    expect(message).not.toMatch(/timed out|RPC_TIMEOUT/i);

    // The slot it waited for goes to the next command, not to the one that gave up.
    const after = queue.publish({ requestId: 'after' });
    await vi.advanceTimersByTimeAsync(minutes(10));

    expect(await after).toEqual({ success: true, message: 'after done' });
    expect(rpcClient.send.mock.calls.map(([, body]) => (body as { requestId: string }).requestId)).toEqual(['long', 'after']);
  });

  it('ends commands that wait on another command of their own queue, when every worker is on one, at the reply timeout', async () => {
    // Nothing in the Hub waits on a reply from its own queue inside a worker today. If something did, and every
    // worker were on such a command, the commands they wait on could never start. In RabbitMQ the reply timeout
    // ended that wait. Waiting here for a worker must end at the same time, or every app command after them stalls.
    let queue: ReturnType<typeof onBroker>['queue'] | undefined;
    const childAnswers: unknown[] = [];
    const broker = onBroker(3, async ({ requestId }) => {
      if (requestId.startsWith('child')) return wait(5_000);
      childAnswers.push(await queue?.publish({ requestId: `child-of-${requestId}` }));
    });
    queue = broker.queue;
    const parentAnswers: unknown[] = [];

    for (const requestId of ['a', 'b', 'c']) {
      void queue.publish({ requestId }).then((answer) => parentAnswers.push(answer));
    }
    await vi.advanceTimersByTimeAsync(minutes(46));

    // As before the Hub held commands, the parents' replies time out and the children's waits end. A child that gives
    // up lets its parent finish, and that worker can take a child still waiting.
    expect(parentAnswers).toEqual(Array(3).fill({ success: false, message: 'RPC response timed out' }));
    expect(childAnswers).toHaveLength(3);
    expect(childAnswers).toContainEqual({
      success: false,
      message: "Queue 'app-events-queue' had no free worker for 45 min, so the command was not sent",
      errorCode: QUEUE_UNAVAILABLE_CODE,
    });
    expect(broker.logger.error).toHaveBeenCalledWith("Queue 'app-events-queue' had no free worker for 45 min, so the command was not sent");

    // The workers are free again.
    const next = queue.publish({ requestId: 'child-next' });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await next).toEqual({ success: true, message: 'child-next done' });
  }, 10_000);
});
