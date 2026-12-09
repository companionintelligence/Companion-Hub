import type { LoggerService } from '@/core/logger/logger.service';
import { setTimeout as sleep } from 'node:timers/promises';
import * as cron from 'node-cron';
import type { ScheduledTask } from 'node-cron';
import { AMQPConnectionError, AMQPError, type Connection, type Consumer, type RPCClient } from 'rabbitmq-client';
import { z } from 'zod';
import { HUB_QUEUE_ARGUMENTS, QUEUE_NO_FREE_WORKER_PHRASE, QUEUE_UNAVAILABLE_CODE } from './queue.constants';
import { QueueNonceCache, signQueueMessage, verifyQueueMessage } from './message-signing';
import type { EventPublisher } from './event.publisher';
import type { QueueConnectionState } from './queue.factory';

/** What the consumer knows about a message besides its payload. */
export interface QueueMessageMeta {
  /**
   * When the Hub signed and sent it (ms since epoch), which is when the publisher began to wait for its reply. Absent
   * on a queue without a signing key.
   */
  sentAt?: number;
}

/** The function a queue's worker runs for each message it takes. */
export type QueueConsumer<T extends z.ZodType, R extends z.ZodType> = (
  data: z.output<T> & { eventId: string },
  reply: (response: z.input<R>) => Promise<void>,
  meta: QueueMessageMeta,
) => Promise<void>;

/** rabbitmq-client's RPC timeout when a queue is created without one. */
const RPC_CLIENT_DEFAULT_TIMEOUT_MS = 30_000;

function formatWait(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;
}

/** "'install' for it-tools:ci-marketplace", or "the command" for a payload that names neither. */
function describeCommand(payload: unknown): string {
  const { command, appUrn } = (payload ?? {}) as { command?: unknown; appUrn?: unknown };
  if (typeof command !== 'string') {
    return 'the command';
  }
  return typeof appUrn === 'string' ? `'${command}' for ${appUrn}` : `'${command}'`;
}

/** A queue's workers as the Hub's own publishes see them: `size` at a time, handed out in the order they were asked for. */
class WorkerSlots {
  private taken = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly size: number) {}

  /** Whether a {@link take} now would have to wait. */
  allTaken(): boolean {
    return this.taken >= this.size;
  }

  /**
   * Resolves once a slot is free, with the function that gives it back, or with undefined when none came free within
   * `waitMs`. Giving a slot back twice is harmless.
   */
  async take(waitMs: number): Promise<(() => void) | undefined> {
    if (this.taken < this.size) {
      this.taken++;
    } else {
      // The slot passes straight to this caller when it is given back, so `taken` does not change.
      const handedOver = await new Promise<boolean>((resolve) => {
        const handOver = () => {
          globalThis.clearTimeout(timer);
          resolve(true);
        };
        const timer = globalThis.setTimeout(() => {
          const at = this.waiting.indexOf(handOver);
          if (at !== -1) {
            this.waiting.splice(at, 1);
          }
          resolve(false);
        }, waitMs);
        timer.unref?.();
        this.waiting.push(handOver);
      });
      if (!handedOver) {
        return undefined;
      }
    }

    let given = false;
    return () => {
      if (given) {
        return;
      }
      given = true;
      const next = this.waiting.shift();
      if (next) {
        next();
      } else {
        this.taken--;
      }
    };
  }
}

export class Queue<T extends z.ZodType, R extends z.ZodType<{ success: boolean; message: string }>> {
  private static readonly TRANSIENT_QUEUE_ERROR = /channel creation failed; connection is closing|connection is closing|socket closed/i;
  // Connection.acquire() raises both of these before the RPC client writes a
  // frame, so that send never reached a consumer. RPCClient retries up to three
  // times on its own; an earlier try could only have been delivered if it then
  // lost its reply channel mid-command, which needs the connection to drop while
  // the command runs.
  private static readonly NOT_DISPATCHED_QUEUE_ERROR = /channel creation failed|channel aquisition timed out/i;
  private cronTasks: ScheduledTask[] = [];
  private consumerCallback?: QueueConsumer<T, R>;
  private activeConsumer?: Consumer;
  /**
   * A publish takes one of these before its message is signed and sent, and gives it back with the reply. A command
   * that finds every worker busy waits here, in the Hub, for at most the reply timeout. It used to wait in RabbitMQ,
   * signed when it was queued, and a worker that took it more than ten minutes later refused it as expired (#2731).
   * Cron sends do not take one.
   */
  private readonly workerSlots: WorkerSlots;
  /** Slots of commands whose reply timed out while their worker may still be on them, by request id. */
  private readonly heldPastReply = new Map<string, () => void>();
  /**
   * The sends still waiting for their reply, by request id, and whether a worker has finished the command since. A
   * reply can time out after its worker has finished (it was still on its way, or it was lost). Nothing would then give
   * back a slot held for that command until the fallback, so none is held. Only sends in flight are kept, so a busy
   * queue cannot push one out before its reply times out.
   */
  private readonly awaitingReply = new Map<string, { finished: boolean }>();

  constructor(
    private rabbit: Connection,
    private rpcClient: RPCClient,
    private publisher: EventPublisher,
    private queueName: string,
    private workers: number,
    private eventSchema: T,
    private resultSchema: R,
    private logger: LoggerService,
    private isConnectionReady: () => boolean = () => true,
    private getConnectionState: () => QueueConnectionState = () => ({ status: 'ready', ready: true, attempts: 0 }),
    /**
     * HMAC key for per-message authentication (see message-signing.ts). Always
     * supplied by QueueFactory. Left undefined only by unit tests that exercise
     * transport behaviour and by the OpenAPI-generation stub; a queue without
     * it accepts anything the broker delivers, which is why it says so loudly.
     */
    private signingKey?: string,
    /** How long a send waits for its reply (the RPC client's timeout). A command waits as long for a worker. */
    private replyTimeoutMs: number = RPC_CLIENT_DEFAULT_TIMEOUT_MS,
  ) {
    this.workerSlots = new WorkerSlots(Math.max(1, this.workers));
    if (!this.signingKey) {
      this.logger.warn(`Queue '${this.queueName}' has no message signing key: messages will be neither signed nor verified.`);
    }
  }

  private readonly nonces = new QueueNonceCache();

  /** The wire body for `payload`: signed when this queue has a key, the bare payload otherwise. */
  private outbound(payload: z.output<T>): unknown {
    // Every event schema is an object schema (the consumer indexes `.requestId`),
    // so the cast only names what zod's generic output type cannot express.
    return this.signingKey ? signQueueMessage(this.signingKey, this.queueName, payload as Record<string, unknown>) : payload;
  }

  public onEvent(callback: QueueConsumer<T, R>) {
    this.consumerCallback = callback;
    this.registerConsumer(callback);
  }

  private registerConsumer(callback: QueueConsumer<T, R>) {
    try {
      this.activeConsumer = this.rabbit.createConsumer(
        { queue: this.queueName, concurrency: this.workers, queueOptions: { durable: true, arguments: HUB_QUEUE_ARGUMENTS } },
        async (req, reply) => {
          let body = req.body;
          const meta: QueueMessageMeta = {};

          // Authenticate before anything else runs. A message that fails here
          // never reaches the callback: it is answered (so a legitimate but
          // mis-signed publisher learns why) and reported on the event exchange,
          // and that is all.
          if (this.signingKey) {
            const verified = verifyQueueMessage(this.signingKey, this.queueName, req.body, { nonces: this.nonces });
            if (!verified.ok) {
              const message = `Rejected unauthenticated message on queue '${this.queueName}' (${verified.reason})`;
              this.logger.error(message);
              await reply({ success: false, message });
              await this.publisher.publish(`rpc.rejected.${this.queueName}`, {
                queueName: this.queueName,
                reason: verified.reason,
                requestId: (req.body as { requestId?: unknown } | null)?.requestId,
                timestamp: new Date().toISOString(),
              });
              return;
            }
            body = verified.payload;
            meta.sentAt = verified.sentAt;
          }

          let rpcSuccess = false;
          let rpcResultMessage = '';

          try {
            await callback(body, reply, meta);
            rpcSuccess = true;
            rpcResultMessage = 'RPC processed successfully.';
          } catch (error) {
            this.logger.error('Error in consumer callback:', error);
            await reply({ success: false, message: (error as Error)?.message });
            rpcSuccess = false;
            rpcResultMessage = error instanceof Error ? error.message : String(error);
          } finally {
            // A command whose reply timed out kept its worker's slot until now. One whose reply has not timed out yet
            // is marked finished, in case it does.
            if (typeof body?.requestId === 'string') {
              const awaiting = this.awaitingReply.get(body.requestId);
              if (awaiting) {
                awaiting.finished = true;
              }
              this.heldPastReply.get(body.requestId)?.();
            }

            const eventToPublish = {
              queueName: this.queueName,
              requestData: body,
              rpcStatus: rpcSuccess ? 'success' : 'failure',
              rpcMessage: rpcResultMessage,
              requestId: body.requestId,
              timestamp: new Date().toISOString(),
            };

            const routingKey = `rpc.${rpcSuccess ? 'processed' : 'error'}.${this.queueName}`;
            await this.publisher.publish(routingKey, eventToPublish);
          }
        },
      );
      this.activeConsumer.on('error', (err) => {
        this.logger.warn(`Consumer error on ${this.queueName} (will retry): ${err.message}`);
      });
    } catch (error) {
      this.logger.warn(`Failed to create consumer for queue ${this.queueName} (will retry on reconnect):`, error);
    }
  }

  /**
   * Re-bind this queue to a new RabbitMQ connection after the factory reconnects.
   * Replaces the stale RPC client, publisher, and consumer with fresh instances.
   */
  public rebindConnection(rabbit: Connection, rpcClient: RPCClient, publisher: EventPublisher) {
    // Always replace RPC client and publisher. Queues are often created while the
    // connection is still opening; those clients are bound to a half-open socket
    // even when the factory passes the same Connection instance after the
    // 'connection' event fires.
    if (this.rabbit === rabbit && this.rpcClient === rpcClient && this.publisher === publisher) {
      return;
    }

    // Close old resources (best-effort, old connection may be dead)
    if (this.activeConsumer) {
      this.activeConsumer.close().catch(() => {
        /* old connection may be dead */
      });
      this.activeConsumer = undefined;
    }
    if (this.rpcClient) {
      this.rpcClient.close().catch(() => {
        /* old connection may be dead */
      });
    }
    if (this.publisher) {
      this.publisher.close().catch(() => {
        /* old connection may be dead */
      });
    }

    this.rabbit = rabbit;
    this.rpcClient = rpcClient;
    this.publisher = publisher;

    // The old connection's messages are redelivered or gone, so the slots held for them past their reply come back.
    for (const release of [...this.heldPastReply.values()]) {
      release();
    }

    if (this.consumerCallback) {
      try {
        this.registerConsumer(this.consumerCallback);
      } catch (error) {
        this.logger.error(`Failed to re-register consumer for queue ${this.queueName} after reconnect:`, error);
      }
    }
  }

  /**
   * Why a publish would be refused right now, or undefined when the queue can take
   * one. Lets a caller refuse a command before it records any state for it.
   */
  public unavailableReason(): string | undefined {
    return this.isConnectionReady() ? undefined : this.unavailableResult().message;
  }

  async publish(event: z.input<T>): Promise<{ success: boolean; message: string; errorCode?: string } | z.infer<R>> {
    if (!this.isConnectionReady()) {
      const result = this.unavailableResult();
      this.logger.warn(result.message);
      return result;
    }

    const eventData = this.eventSchema.safeParse(event);

    if (!eventData.success) {
      throw new Error('Invalid event data');
    }

    // Signed below, once a worker can take it, so the time it waits for one does not count against its signature.
    //
    // The wait ends at the reply timeout, as it did for a message waiting in RabbitMQ. Code running in a worker that
    // published to its own queue and waited for the reply would otherwise wait for good once every worker was on such
    // a command. Nothing does that today: a command's own work publishes only restarts it does not wait for (the
    // custom-domain restarts of the exposure sync that follows a command). Publishes that do wait for their reply
    // (`startAppAndWait`, `restartAppAndWait`, `regenerateAppEnv`, `updateAppConfig`) run from requests, timers and
    // reply handlers, outside any worker.
    const waitStartedAt = Date.now();
    const mustWait = this.workerSlots.allTaken();
    if (mustWait) {
      this.logger.info(`Every worker of queue '${this.queueName}' is busy, so ${describeCommand(eventData.data)} waits in the Hub for one`);
    }
    const giveBack = await this.workerSlots.take(this.replyTimeoutMs);
    if (!giveBack) {
      const message = `Queue '${this.queueName}' ${QUEUE_NO_FREE_WORKER_PHRASE} for ${formatWait(Date.now() - waitStartedAt)}, so ${describeCommand(eventData.data)} was not sent`;
      this.logger.error(message);
      // Not "timed out": an install answered that way stays on Installing for its worker to finish (installApp).
      return { success: false, message, errorCode: QUEUE_UNAVAILABLE_CODE };
    }
    if (mustWait) {
      this.logger.info(
        `Sending ${describeCommand(eventData.data)} on queue '${this.queueName}' after ${formatWait(Date.now() - waitStartedAt)} waiting for a worker`,
      );
    }
    const requestId = (eventData.data as { requestId?: unknown }).requestId;
    const send = { finished: false };
    let keepSlot = false;
    try {
      // The wait can be long, and RabbitMQ can have gone away meanwhile.
      if (!this.isConnectionReady()) {
        const result = this.unavailableResult();
        this.logger.warn(result.message);
        return result;
      }

      for (let attempt = 0; attempt < 2; attempt++) {
        const sentAt = Date.now();
        // A retry sends the same request again, so only a finish after this send says no worker is on it.
        if (typeof requestId === 'string') {
          send.finished = false;
          this.awaitingReply.set(requestId, send);
        }
        try {
          const res = await this.rpcClient.send(this.queueName, this.outbound(eventData.data));
          const response = this.resultSchema.safeParse(res.body);

          if (response.success) {
            return response.data;
          }

          throw new Error('Invalid response schema');
        } catch (err) {
          if (attempt === 0 && this.shouldRetry(err)) {
            this.logger.warn(`Transient queue error for ${this.queueName}; retrying once: ${this.getErrorMessage(err)}`);
            await sleep(250);
            continue;
          }

          // A worker that finished the command before its reply timed out is not on it any more.
          keepSlot = !send.finished && this.holdSlotPastReply(err, requestId, giveBack, Date.now() - sentAt);
          return this.toFailureResult(err);
        }
      }

      return { success: false, message: 'Queue publish failed after retry' };
    } finally {
      if (typeof requestId === 'string' && this.awaitingReply.get(requestId) === send) {
        this.awaitingReply.delete(requestId);
      }
      if (!keepSlot) {
        giveBack();
      }
    }
  }

  /**
   * A command can outlive the wait for its reply: an install whose download takes longer, say. Its worker is still on
   * it, so its slot stays taken until the worker finishes it. If the worker never does, the slot comes back after as
   * long again as the reply was waited for. Returns whether it kept the slot.
   */
  private holdSlotPastReply(err: unknown, requestId: unknown, giveBack: () => void, waitedMs: number): boolean {
    if (!(err instanceof AMQPError && err.code === 'RPC_TIMEOUT') || typeof requestId !== 'string') {
      return false;
    }

    const release = () => {
      globalThis.clearTimeout(timer);
      if (this.heldPastReply.get(requestId) === release) {
        this.heldPastReply.delete(requestId);
      }
      giveBack();
    };
    const timer = globalThis.setTimeout(release, waitedMs);
    timer.unref?.();
    this.heldPastReply.get(requestId)?.();
    this.heldPastReply.set(requestId, release);
    return true;
  }

  public publishRepeatable(data: z.input<T>, cronPattern: string) {
    if (!cron.validate(cronPattern)) {
      throw new Error('Invalid cron pattern');
    }

    const eventData = this.eventSchema.safeParse(data);

    if (!eventData.success) {
      throw new Error('Invalid event data');
    }

    const task = cron.schedule(cronPattern, async () => {
      if (!this.isConnectionReady()) {
        const { message } = this.unavailableResult();
        this.logger.warn(`Skipping cron job for queue ${this.queueName}: ${message}`);
        return;
      }

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await this.rpcClient.send(this.queueName, this.outbound(eventData.data));
          return;
        } catch (e) {
          if (attempt === 0 && this.shouldRetry(e)) {
            this.logger.warn(`Transient cron queue error for ${this.queueName}; retrying once: ${this.getErrorMessage(e)}`);
            await sleep(250);
            continue;
          }

          this.logger.error('Error in cron job:', e);
          return;
        }
      }
    });
    this.cronTasks.push(task);
  }

  private shouldRetry(err: unknown): boolean {
    return Queue.TRANSIENT_QUEUE_ERROR.test(this.getErrorMessage(err));
  }

  private getErrorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private toFailureResult(err: unknown): { success: false; message: string; errorCode?: string } {
    if (err instanceof AMQPConnectionError) {
      this.logger.error('Connection to the queue was lost. Try restarting your instance before retrying.');
    }

    if (err instanceof AMQPError && err.code === 'RPC_TIMEOUT') {
      this.logger.error('The queue timed out while processing the request. Try restarting your instance before retrying.');
    }

    const message = this.getErrorMessage(err);
    return Queue.NOT_DISPATCHED_QUEUE_ERROR.test(message)
      ? { success: false, message, errorCode: QUEUE_UNAVAILABLE_CODE }
      : { success: false, message };
  }

  private unavailableResult(): { success: false; message: string; errorCode: typeof QUEUE_UNAVAILABLE_CODE } {
    const { status, lastError } = this.getConnectionState();
    const message = `Queue '${this.queueName}' is unavailable while RabbitMQ is ${status}.${lastError ? ` Last error: ${lastError}` : ''}`;

    return { success: false, message, errorCode: QUEUE_UNAVAILABLE_CODE };
  }

  public stopAllCronTasks() {
    for (const task of this.cronTasks) {
      task.stop();
    }
    this.cronTasks = [];
  }
}
