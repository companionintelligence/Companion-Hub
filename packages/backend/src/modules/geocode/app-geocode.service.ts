import { HttpStatus, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { PortalClientService } from '@/core/portal/portal-client.service';
import { PortalUnreachableError } from '@/core/portal/portal-unreachable.error';
import { APP_GEOCODE_ERROR_CODES, APP_GEOCODE_MAX_POINTS, appReverseGeocodeBodySchema, appReverseGeocodeResponseSchema } from './dto/app-geocode.dto';

export type AppGeocodeErrorCode = (typeof APP_GEOCODE_ERROR_CODES)[number];

export const APP_GEOCODE_REFUSAL_STATUS: Record<AppGeocodeErrorCode, HttpStatus> = {
  invalid_request: HttpStatus.BAD_REQUEST,
  daily_limit: HttpStatus.TOO_MANY_REQUESTS,
  hub_not_paired: HttpStatus.SERVICE_UNAVAILABLE,
  portal_unreachable: HttpStatus.SERVICE_UNAVAILABLE,
  portal_rate_limited: HttpStatus.TOO_MANY_REQUESTS,
  portal_refused: HttpStatus.BAD_GATEWAY,
  portal_unsupported: HttpStatus.BAD_GATEWAY,
  portal_failed: HttpStatus.BAD_GATEWAY,
};

/** A refusal the route answers as `{ error: { code, message } }` with the status of its code. */
export class AppGeocodeRefusal extends Error {
  readonly status: HttpStatus;

  constructor(
    readonly code: AppGeocodeErrorCode,
    message: string,
  ) {
    super(message);
    this.status = APP_GEOCODE_REFUSAL_STATUS[code];
  }
}

/**
 * Points one app may send in a UTC day, the day Portal counts its budgets in. Portal gives this device 500 paid
 * lookups a day and first-party Memory spends from the same budget when it names a location history, so one app
 * must not be able to use all of it. A scan names one point, and a scan of a place already named needs none.
 * Counted per point sent, cached at Portal or not: the Hub cannot tell which a point will be. A point Portal never
 * looked up (no answer, a 429, 401, 403 or 404, or a result marked `refused`) is given back.
 */
export const APP_GEOCODE_DAILY_POINTS = 100;

/** Four decimal places, about 11 m of latitude: the cell Portal keys its cache on. */
const CELL_DECIMALS = 4;

/** `v` at four decimals, with no negative zero (`(-0).toFixed(4)` is fine, but `-0` would key the same cell twice). */
export function toCell(v: number): number {
  const scale = 10 ** CELL_DECIMALS;
  const rounded = Math.round(v * scale) / scale;
  return rounded === 0 ? 0 : rounded;
}

/** The UTC day `now` falls in, as Portal counts it. */
function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Street addresses for an installed app, through Companion Portal's geocoding proxy.
 *
 * Portal's route takes this device's key, which the Hub gives to first-party Memory alone: it is also an operator
 * credential for the Hub. An app such as Companion Scan holds only its own managed key, so the Hub asks Portal on its
 * behalf. The points are cut to Portal's four-decimal cell here, before they leave the appliance, so no app's exact
 * fix reaches Portal or the provider behind it. Nothing about the points is logged.
 */
@Injectable()
export class AppGeocodeService {
  /** Points sent per app on the current UTC day. Kept in memory: a restart starts the day's count again. */
  private readonly used = new Map<string, { day: string; points: number }>();

  constructor(
    private readonly portal: PortalClientService,
    private readonly configuration: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  async reverse(appUrn: string, body: unknown): Promise<z.output<typeof appReverseGeocodeResponseSchema>> {
    const parsed = appReverseGeocodeBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new AppGeocodeRefusal('invalid_request', `points must hold 1 to ${APP_GEOCODE_MAX_POINTS} positions, each with lat and lng in range.`);
    }
    if (!this.portal.getPublicPortalUrl() || !this.configuration.get('ciHubApiKey')) {
      throw new AppGeocodeRefusal('hub_not_paired', 'This Hub is not paired with Companion Portal, so it cannot look up addresses.');
    }

    const points = parsed.data.points.map(({ lat, lng }) => ({ lat: toCell(lat), lng: toCell(lng) }));
    const day = this.spend(appUrn, points.length);

    let answer: { status: number; data: unknown };
    try {
      answer = await this.portal.postReverseGeocode(points);
    } catch (error) {
      // Nothing answered, so nothing was looked up.
      this.refund(appUrn, day, points.length);
      if (error instanceof PortalUnreachableError) {
        throw new AppGeocodeRefusal('portal_unreachable', 'Companion Portal could not be reached. Try again later.');
      }
      throw error;
    }

    // Portal turns these away before it looks anything up. Charged for them, an app retrying through an outage or
    // Portal's per-minute limit would be locked out for the rest of the day once Portal answered again.
    if (
      answer.status === HttpStatus.TOO_MANY_REQUESTS ||
      answer.status === HttpStatus.UNAUTHORIZED ||
      answer.status === HttpStatus.FORBIDDEN ||
      answer.status === HttpStatus.NOT_FOUND
    ) {
      this.refund(appUrn, day, points.length);
    }
    if (answer.status === HttpStatus.TOO_MANY_REQUESTS) {
      throw new AppGeocodeRefusal('portal_rate_limited', "Companion Portal is limiting this Hub's lookups. Try again later.");
    }
    if (answer.status === HttpStatus.UNAUTHORIZED || answer.status === HttpStatus.FORBIDDEN) {
      this.logger.warn(`[AppGeocode] Companion Portal refused this Hub's device key (${answer.status})`);
      throw new AppGeocodeRefusal('portal_refused', "Companion Portal refused this Hub's device key.");
    }
    if (answer.status === HttpStatus.NOT_FOUND) {
      throw new AppGeocodeRefusal('portal_unsupported', 'This Companion Portal has no address lookup.');
    }
    const result = answer.status >= 200 && answer.status < 300 ? appReverseGeocodeResponseSchema.safeParse(answer.data) : null;
    if (!result?.success || result.data.results.length !== points.length) {
      this.logger.warn(`[AppGeocode] Companion Portal's answer could not be used (${answer.status})`);
      throw new AppGeocodeRefusal('portal_failed', 'Companion Portal did not answer the lookup.');
    }
    // A point Portal's own daily budget did not cover comes back `refused`, and the provider was never asked.
    this.refund(appUrn, day, result.data.results.filter((item) => item.refused).length);
    return result.data;
  }

  /** Takes `points` from the app's allowance for today, or refuses when they would go past it. Returns the day charged. */
  private spend(appUrn: string, points: number): string {
    const day = utcDay(new Date());
    const entry = this.used.get(appUrn);
    const spent = entry?.day === day ? entry.points : 0;
    if (spent + points > APP_GEOCODE_DAILY_POINTS) {
      this.logger.warn(`[AppGeocode] ${appUrn} reached its ${APP_GEOCODE_DAILY_POINTS} lookups for ${day}`);
      throw new AppGeocodeRefusal('daily_limit', `This app has used its ${APP_GEOCODE_DAILY_POINTS} address lookups for today (UTC).`);
    }
    this.used.set(appUrn, { day, points: spent + points });
    return day;
  }

  /** Gives back `points` Portal never looked up, to the day they were taken from. A day that has since ended keeps them. */
  private refund(appUrn: string, day: string, points: number): void {
    const entry = this.used.get(appUrn);
    if (points > 0 && entry?.day === day) {
      this.used.set(appUrn, { day, points: Math.max(0, entry.points - points) });
    }
  }
}
