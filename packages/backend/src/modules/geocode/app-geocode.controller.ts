import { applyDecorators, Body, Controller, HttpCode, HttpStatus, Param, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBody, ApiResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { InternalOriginGuard } from '@/modules/auth/internal-origin.guard';
import { AppScopedKeyGuard } from './app-scoped-key.guard';
import { APP_GEOCODE_REFUSAL_STATUS, type AppGeocodeErrorCode, AppGeocodeRefusal, AppGeocodeService } from './app-geocode.service';
import { APP_GEOCODE_ERROR_CODES, AppGeocodeErrorDto, AppReverseGeocodeBody, AppReverseGeocodeDto } from './dto/app-geocode.dto';

/** One documented response per status the given codes come with, each naming its codes. */
function refusedWith(...codes: AppGeocodeErrorCode[]) {
  const byStatus = new Map<number, AppGeocodeErrorCode[]>();
  for (const code of codes) {
    byStatus.set(APP_GEOCODE_REFUSAL_STATUS[code], [...(byStatus.get(APP_GEOCODE_REFUSAL_STATUS[code]) ?? []), code]);
  }
  return applyDecorators(
    ...[...byStatus].map(([status, group]) =>
      ApiResponse({ status, type: AppGeocodeErrorDto, description: `Refused: ${group.map((code) => `\`${code}\``).join(', ')}` }),
    ),
  );
}

/**
 * The URN {@link AppScopedKeyGuard} matched to the key's owner. Express decodes the path once and the guard decodes it
 * again, so `ci-web-xr-scan%253Acompanion` reaches here as `ci-web-xr-scan%3Acompanion` and still passes. Keyed on the
 * path as Express gave it, every spelling of an app's URN would get an allowance of its own.
 */
function ownerUrn(urn: string): string {
  try {
    return decodeURIComponent(urn);
  } catch {
    return urn;
  }
}

/**
 * `POST /api/geocode/apps/:urn/reverse`: street addresses for points, for an installed app's server.
 *
 * Only from inside the appliance ({@link InternalOriginGuard}: no tunnel marker, no public forwarded hop), and only with
 * the app's own `app`-scoped managed key (`HUB_APP_KEY`), bound to the URN in the path ({@link AppScopedKeyGuard}). The Hub asks
 * Companion Portal with its device key, which the app never sees. The route's own refusals are
 * `{ error: { code, message } }`. The guards' come first, in Nest's shape: 403 from outside the appliance, 401 for a
 * missing key or another app's.
 */
@Controller('geocode')
export class AppGeocodeController {
  constructor(private readonly geocode: AppGeocodeService) {}

  @UseGuards(InternalOriginGuard, AppScopedKeyGuard)
  @Post('apps/:urn/reverse')
  @HttpCode(HttpStatus.OK)
  @ApiBody({ type: AppReverseGeocodeBody })
  @ApiResponse({ status: HttpStatus.OK, type: AppReverseGeocodeDto })
  @refusedWith(...APP_GEOCODE_ERROR_CODES)
  // The body is read by the service, so a bad one is answered in this route's shape, not the global pipe's.
  async appReverseGeocode(@Param('urn') urn: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    // Addresses of where someone stood: never kept by a cache on the way back.
    res.setHeader('Cache-Control', 'no-store');
    try {
      return await this.geocode.reverse(ownerUrn(urn), body);
    } catch (error) {
      if (!(error instanceof AppGeocodeRefusal)) {
        throw error;
      }
      res.status(error.status);
      return { error: { code: error.code, message: error.message } };
    }
  }
}
