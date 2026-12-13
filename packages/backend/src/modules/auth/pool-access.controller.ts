import { applyDecorators, Body, Controller, Delete, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiBody, ApiResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { TranslatableError } from '@/common/error/translatable-error';
import { AuthRateLimiter } from './auth-rate-limiter';
import { POOL_ACCESS_ERROR_CODES, PoolAccessErrorDto, PoolAccessKeyBody, PoolAccessKeyDto } from './dto/pool-access.dto';
import { type PoolAccessErrorCode, PoolAccessRefusal, PoolAccessService, REFUSAL_STATUS } from './pool-access.service';
import { extractBearerToken } from './portal-token';

/** One documented response per status the given codes come with, each naming its codes. */
function refusedWith(...codes: PoolAccessErrorCode[]) {
  const byStatus = new Map<number, PoolAccessErrorCode[]>();
  for (const code of codes) {
    byStatus.set(REFUSAL_STATUS[code], [...(byStatus.get(REFUSAL_STATUS[code]) ?? []), code]);
  }
  return applyDecorators(
    ...[...byStatus].map(([status, group]) =>
      ApiResponse({ status, type: PoolAccessErrorDto, description: `Refused: ${group.map((code) => `\`${code}\``).join(', ')}` }),
    ),
  );
}

/**
 * `/api/pool-access/key`: issue and delete the pool key of an organization member. Neither route takes
 * a session; the Bearer token is the credential (see {@link PoolAccessService}). Refusals are
 * `{ error: { code, message } }`, for the app that called.
 */
@Controller('pool-access')
export class PoolAccessController {
  constructor(
    private readonly poolAccess: PoolAccessService,
    private readonly rateLimiter: AuthRateLimiter,
  ) {}

  @Post('key')
  @ApiBody({ type: PoolAccessKeyBody })
  @ApiResponse({ status: HttpStatus.CREATED, type: PoolAccessKeyDto })
  @refusedWith(...POOL_ACCESS_ERROR_CODES)
  // The body is read by the service, so a bad one is answered in this route's shape, not the global pipe's.
  async createPoolAccessKey(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    // The answer holds a key.
    res.setHeader('Cache-Control', 'no-store');
    try {
      this.admitRate(req);
      return await this.poolAccess.issueKey(extractBearerToken(req.headers.authorization), body);
    } catch (error) {
      return refuse(res, error);
    }
  }

  @Delete('key')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiResponse({ status: HttpStatus.NO_CONTENT })
  @refusedWith('invalid_token', 'key_store_unavailable')
  async deletePoolAccessKey(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    try {
      await this.poolAccess.removeKey(extractBearerToken(req.headers.authorization));
      return undefined;
    } catch (error) {
      return refuse(res, error);
    }
  }

  /** The limiter's own refusal, in this route's shape. */
  private admitRate(req: Request) {
    try {
      this.rateLimiter.admitRequest('poolAccessKey', req);
    } catch (error) {
      if (error instanceof TranslatableError && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) {
        const { intlParams } = error.getResponse() as { intlParams?: { retryAfter?: string } };
        throw new PoolAccessRefusal('rate_limited', 'Too many requests from this address. Try again shortly.', intlParams?.retryAfter);
      }
      throw error;
    }
  }
}

/** Write a refusal; anything else goes on to the Hub's exception filter. */
function refuse(res: Response, error: unknown) {
  if (!(error instanceof PoolAccessRefusal)) {
    throw error;
  }
  res.status(error.status);
  if (error.status === HttpStatus.UNAUTHORIZED) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="ci-hub-pool-access"');
  }
  if (error.retryAfter) {
    res.setHeader('Retry-After', error.retryAfter);
  }

  return { error: { code: error.code, message: error.message } };
}
