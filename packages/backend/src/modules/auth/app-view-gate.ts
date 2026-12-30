import { LoggerService } from '@/core/logger/logger.service';
import { type AppViewer, type AppViewVerdict, MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import type { AppUrn } from '@ci-hub/common/types';
import { Injectable } from '@nestjs/common';

/** How long a yes counts before the Portal is asked again, in the background. */
const ALLOWED_FRESH_MS = 60_000;
/** How long an old yes still lets a request in while it is asked again. After that the request waits for the answer. */
const ALLOWED_USABLE_MS = 5 * 60_000;
/** How long a no, or no answer, counts. Short, so someone just given the app gets in soon. */
const RETRY_MS = 10_000;
/** How long a request waits for the Portal, which allows itself 10 s. */
const MAX_WAIT_MS = 3_000;
/** Bound on what is remembered, far above any Hub's people times apps. */
const MAX_ENTRIES = 2_000;

interface Remembered {
  allowed: boolean;
  freshUntil: number;
  usableUntil: number;
}

/**
 * Whether a person may open an app, for Traefik forward auth: the `view` grant the Hub's own app pages
 * ask for, kept in memory because this is asked on every request an app serves.
 *
 * When the Portal can't say, the last answer stands. With none, the person gets in: they are signed in
 * to this Hub, members may view every app unless an owner narrowed it, and an outage must not lock a
 * household out of its own apps.
 */
@Injectable()
export class AppViewGate {
  private readonly remembered = new Map<string, Remembered>();
  private readonly asking = new Map<string, Promise<boolean>>();
  /** Bumped by {@link clear}, so an answer asked for before it is not remembered. */
  private generation = 0;

  constructor(
    private readonly whois: MarketplaceWhoIsService,
    private readonly logger: LoggerService,
  ) {}

  async mayOpen(viewer: AppViewer, appUrn: AppUrn): Promise<boolean> {
    if (!this.whois.isViewGranted(appUrn)) {
      return true;
    }

    const key = `${'userId' in viewer ? `user:${viewer.userId}` : `subject:${viewer.subject}`}\n${appUrn}`;
    const last = this.remembered.get(key);
    const now = Date.now();
    if (last && now < last.freshUntil) {
      return last.allowed;
    }

    const answer = this.ask(key, viewer, appUrn);
    if (last?.allowed && now < last.usableUntil) {
      return true;
    }
    return this.withinWait(answer, async () => last?.allowed ?? (await this.settle(this.whois.storedAppView(viewer, appUrn))) !== 'refused');
  }

  /** Forget everyone, for a factory reset: the next account gets the id of an old one. */
  clear(): void {
    this.generation++;
    this.remembered.clear();
    this.asking.clear();
  }

  private ask(key: string, viewer: AppViewer, appUrn: AppUrn): Promise<boolean> {
    const running = this.asking.get(key);
    if (running) {
      return running;
    }

    const generation = this.generation;
    const asking = this.settle(this.whois.appView(viewer, appUrn))
      .then((verdict) => {
        const last = this.remembered.get(key);
        const allowed = verdict === 'unknown' ? (last?.allowed ?? true) : verdict === 'allowed';
        if (generation === this.generation) {
          this.remember(key, allowed, verdict === 'allowed' ? ALLOWED_FRESH_MS : RETRY_MS);
          if (!allowed && last?.allowed !== false) {
            this.logger.info(`${appUrn} is closed to ${key.split('\n')[0]}: no view grant`);
          }
        }
        return allowed;
      })
      .finally(() => {
        if (this.asking.get(key) === asking) {
          this.asking.delete(key);
        }
      });
    this.asking.set(key, asking);
    return asking;
  }

  /** A read that fails says nothing about the person. */
  private settle(verdict: Promise<AppViewVerdict>): Promise<AppViewVerdict> {
    return verdict.catch((error: unknown) => {
      this.logger.warn(`Could not read a view grant for forward auth: ${error instanceof Error ? error.message : String(error)}`);
      return 'unknown';
    });
  }

  private remember(key: string, allowed: boolean, freshMs: number): void {
    const now = Date.now();
    // Re-inserted, so the first key is always the one asked about longest ago.
    this.remembered.delete(key);
    const [oldest] = this.remembered.keys();
    if (this.remembered.size >= MAX_ENTRIES && oldest !== undefined) {
      this.remembered.delete(oldest);
    }
    this.remembered.set(key, { allowed, freshUntil: now + freshMs, usableUntil: now + ALLOWED_USABLE_MS });
  }

  private async withinWait(answer: Promise<boolean>, otherwise: () => Promise<boolean>): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), MAX_WAIT_MS);
    });
    try {
      return (await Promise.race([answer, waited])) ?? (await otherwise());
    } finally {
      clearTimeout(timer);
    }
  }
}
