import { DockerService } from '@/modules/docker/docker.service';
import { readFailedUpdate } from '@/modules/system-update/failed-update';
import { Injectable, type MessageEvent, type OnApplicationShutdown } from '@nestjs/common';
import type { HostPortMove, SSE, Topic } from '@ci-hub/common/schemas';
import type { AppUrn } from '@ci-hub/common/types';
import { Observable, Subject, type Subscription, defer, interval, merge, timer } from 'rxjs';
import { finalize, map, startWith } from 'rxjs/operators';
import { resolveHubBuildInfo, runningHubVersion } from '../build-info/hub-build-info';
import { ConfigurationService } from '../config/configuration.service';
import { LoggerService } from '../logger/logger.service';

/**
 * How long a connection has to stay up before the host port moves replayed to it count as heard. A tab
 * on an old bundle reloads on the hello and drops at once. The page it reloads into has to get them.
 */
const PORT_MOVE_HEARD_AFTER_MS = 5_000;

@Injectable()
export class SSEService implements OnApplicationShutdown {
  private cleanupSubscription: Subscription;

  /** The image's build stamp, resolved as `GET /api/hub/build` resolves it; it cannot change while the process runs. */
  private readonly buildVersion = resolveHubBuildInfo().version;

  constructor(
    private readonly logger: LoggerService,
    private readonly dockerService: DockerService,
    private readonly config: ConfigurationService,
  ) {
    this.cleanupSubscription = interval(1000 * 60).subscribe(() => {
      this.topics.forEach((topic, key) => {
        if (!topic.observed) {
          this.logger.debug(`Killing topic ${key}`);
          topic.complete();
          this.topics.delete(key);
        }
      });
    });
  }

  onApplicationShutdown() {
    this.cleanupSubscription.unsubscribe();
    for (const topic of this.topics.values()) {
      topic.complete();
    }
    this.topics.clear();
  }

  private topics: Map<Topic, Subject<MessageEvent>> = new Map();

  /**
   * The latest progress tick of each running install and the latest step of each running update,
   * start or restart, by app. A page opened mid-install has no tick of its own until the next one, which on
   * a long download can be minutes away. An update can wait as long for its health checks. So every new
   * `app` subscriber gets these after the hello. Any other event for the app (success, error,
   * cancel, a new attempt) ends the entry.
   */
  private readonly installProgress = new Map<string, MessageEvent>();

  /**
   * Host port moves nobody was connected to receive, by app: the port the person last knew of and the
   * one the app is on now. A start at Hub boot can move an app with the desktop closed. The person only
   * learns its address changed if the next page to connect is told, as `host_port_moved`, because the
   * outcome that moved it may be long past. Kept in memory, so a Hub restart loses it. The Hub's log
   * keeps the move.
   */
  private readonly unseenPortMoves = new Map<string, HostPortMove>();

  /** Whether an update that somebody asked for is under way. See `announceUpdate`. */
  private updateUnderWay = false;

  /**
   * Emits an event to the specified topic.
   */
  emit<T extends Topic>(topic: T, data: Extract<SSE, { topic: T }>['data'], appUrn?: AppUrn) {
    let formattedTopic = topic;

    const event: MessageEvent = { type: 'message', data: JSON.stringify(data) };

    if (appUrn) {
      // We want to use this topic for a specific app
      formattedTopic = `${topic}:${appUrn}` as T;
    } else if (
      topic === 'app' &&
      'appUrn' in data &&
      data.event !== 'operation_change' &&
      data.event !== 'ignored_version_changed' &&
      data.event !== 'earlier_data_set_aside'
    ) {
      // An install's progress tick, the step of an update, start or restart, or a backup's figure: the latest one is
      // replayed to new subscribers.
      // Not `operation_change`, which says only what holds the app: an install refused during an update
      // sends two, and they ended the update's replayed step. Nor `ignored_version_changed`, which an
      // ignore during an update sends and which ends nothing, nor `earlier_data_set_aside`, sent early in an install.
      const replayed =
        data.event === 'status_change' &&
        ((data.appStatus === 'installing' && typeof data.progress === 'number') ||
          data.updatePhase !== undefined ||
          ((data.appStatus === 'backing_up' || data.appStatus === 'restoring') && data.dataProgress !== undefined));
      if (replayed) {
        this.installProgress.set(data.appUrn, event);
      } else {
        this.installProgress.delete(data.appUrn);
      }
      // Nobody needs to hear where an app they uninstalled had moved to. A failed install can leave a move
      // unheard, and cancelling its retry deletes the row unless the cancel came before the queue.
      if (data.event === 'uninstall_success' || (data.event === 'install_cancelled' && data.appStatus !== 'install_failed')) {
        this.unseenPortMoves.delete(data.appUrn);
      }
    }

    let currentTopic = this.topics.get(formattedTopic);
    if (!currentTopic) {
      currentTopic = new Subject<MessageEvent>();
      this.topics.set(formattedTopic, currentTopic);
    }

    if (topic === 'app' && 'movedHostPort' in data && data.movedHostPort) {
      if (currentTopic.observed) {
        // A live move supersedes any stale notice that the connected page already received.
        this.unseenPortMoves.delete(data.appUrn);
      } else {
        this.keepUnseenPortMove(data.appUrn, data.movedHostPort);
      }
    }

    currentTopic.next(event);
  }

  /** A second move nobody heard about still starts from the port the person knows. One back to that port is no news. */
  private keepUnseenPortMove(appUrn: string, { from, to }: HostPortMove): void {
    const known = this.unseenPortMoves.get(appUrn)?.from ?? from;
    if (known === to) {
      this.unseenPortMoves.delete(appUrn);
      return;
    }
    const pending = { from: known, to };
    this.unseenPortMoves.set(appUrn, pending);
  }

  /**
   * Drop an app's replayed progress tick or update step once its install or update has ended. The
   * worker calls this however the operation ended, since not every ending sends an event for the app
   * (a success whose row had already left `installing`, a failure whose row was gone, a superseded
   * update).
   */
  forgetInstallProgress(appUrn: string): void {
    this.installProgress.delete(appUrn);
  }

  /**
   * Whether a client is listening on `topic` right now. An event sent only once
   * reaches nobody while every client is disconnected, for example while they
   * reconnect after the Hub restarts.
   */
  hasSubscribers(topic: Topic): boolean {
    return this.topics.get(topic)?.observed ?? false;
  }

  /**
   * Gets an observable for the specified topic.
   * If the topic does not exist, it creates it.
   */
  getTopicObservable(topic: Topic, appUrn?: AppUrn): Observable<MessageEvent> {
    let formattedTopic = topic;

    if (appUrn) {
      // We want to use this topic for a specific app
      formattedTopic = `${topic}:${appUrn}` as Topic;
    }

    let currentTopic = this.topics.get(formattedTopic);
    if (!currentTopic) {
      currentTopic = new Subject<MessageEvent>();
      this.topics.set(formattedTopic, currentTopic);
    }

    const heartbeat = interval(30_000).pipe(map(() => ({ type: 'heartbeat', data: 'ping' }) satisfies MessageEvent));

    return merge(currentTopic.asObservable(), heartbeat);
  }

  /**
   * The `app` topic with a `hub_hello` prelude: the first message every subscriber gets
   * is this Hub's version. See `hubHelloEventSchema` in `@ci-hub/common/schemas` for why
   * it exists. It is built per subscription, not emitted on the topic, because a Hub
   * that has just started has no subscribers to emit to — the clients are all mid-reconnect.
   * The latest tick of a running install or step of another running command follows the hello (`installProgress`),
   * then any host port move nobody has heard about yet (`unseenPortMoves`). A replayed move counts as
   * heard once a connection that got it has stayed up for `PORT_MOVE_HEARD_AFTER_MS`; a newer live move
   * replaces any older replay notice because connected pages receive it directly.
   */
  getAppEventsObservable(): Observable<MessageEvent> {
    return defer(() => {
      const moves = [...this.unseenPortMoves];
      const moveEvents = moves.map(
        ([appUrn, movedHostPort]): MessageEvent => ({
          type: 'message',
          data: JSON.stringify({ event: 'host_port_moved', appUrn, movedHostPort }),
        }),
      );
      // While this connection is up, a new move goes out live and is not kept, so all of these are what it was sent.
      const heard = moves.length > 0 ? timer(PORT_MOVE_HEARD_AFTER_MS).subscribe(() => this.forgetUnseenPortMoves(moves)) : undefined;
      return this.getTopicObservable('app').pipe(
        startWith(this.hello(), ...this.installProgress.values(), ...moveEvents),
        finalize(() => heard?.unsubscribe()),
      );
    });
  }

  private hello(): MessageEvent {
    const version = runningHubVersion(this.config.getConfig().version);
    // While a new try is under way, how the last one ended is no news. A page would take it for the end of this one.
    const failedUpdate = this.updateUnderWay ? null : readFailedUpdate(version);
    // `version` is what the page's `version.current` says too (`AppService.peekLocalVersion`): the
    // pending-update flow compares this one with the one it noted at the click. `buildVersion` is the
    // image stamp alone, which image builds set to the page bundle's version, so a tab compares like
    // with like. An unstamped image sends none.
    return {
      type: 'message',
      data: JSON.stringify({
        event: 'hub_hello',
        version,
        ...(this.buildVersion ? { buildVersion: this.buildVersion } : {}),
        ...(failedUpdate ? { failedUpdate: failedUpdate.version } : {}),
        ...(this.updateUnderWay ? { updateUnderWay: true } : {}),
      } satisfies Extract<SSE, { topic: 'app' }>['data']),
    };
  }

  /**
   * Greet every open page again, because an update has begun or has ended. One that works replaces this Hub,
   * and the new one's greeting says so. One that fails before that leaves the pages connected to this Hub, so
   * without a greeting they would wait for ever.
   */
  announceUpdate(underWay: boolean): void {
    this.updateUnderWay = underWay;
    this.topics.get('app')?.next(this.hello());
  }

  private forgetUnseenPortMoves(moves: ReadonlyArray<[string, HostPortMove]>): void {
    for (const [appUrn, heardMove] of moves) {
      if (this.unseenPortMoves.get(appUrn) === heardMove) {
        this.unseenPortMoves.delete(appUrn);
      }
    }
  }

  /**
   * Creates an observable for logs stream.
   * It listens to the logs stream and emits the logs to the specified topic.
   */
  async getLogStreamObservable(topic: Topic, maxLines: number, appUrn?: AppUrn): Promise<Observable<MessageEvent>> {
    const { on, kill } = await this.dockerService.getLogsStream(maxLines, appUrn);

    return new Observable((subscriber) => {
      const observable = this.getTopicObservable(topic, appUrn);

      const subscription = observable.subscribe({
        next: (event) => subscriber.next(event),
        error: (err) => subscriber.error(err),
        complete: () => subscriber.complete(),
      });

      on('data', async (data) => {
        try {
          const lines = data
            .toString()
            .split(/(?:\r\n|\r|\n)/g)
            .filter(Boolean);

          const payload = appUrn ? { appUrn, lines, event: 'newLogs' as const } : { lines, event: 'newLogs' as const };
          this.emit(topic, payload, appUrn);
        } catch (error) {
          this.logger.error('Error processing logs:', error);
        }
      });

      return () => {
        kill();
        subscription.unsubscribe();
      };
    });
  }
}
