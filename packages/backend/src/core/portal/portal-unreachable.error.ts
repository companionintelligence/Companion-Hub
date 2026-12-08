import { HttpStatus } from '@nestjs/common';
import { TranslatableError } from '@/common/error/translatable-error';
import { describeNetworkError } from '@/common/helpers/network-error';

/**
 * A Portal request that got no answer: no address took the connection, the name did not resolve, or the
 * client's timeout ran out. It replaces the HTTP client's own error, whose errno (`ECONNREFUSED` and the
 * rest) is the one a dropped database connection carries too. Left as it was, the exception filter
 * answered a Portal outage as a database outage and logged "Database unavailable" while Postgres was fine.
 *
 * The answer to a request is a 503 with the translation key. `message` is why, in one line
 * (`connect ECONNREFUSED 192.0.2.10:443`), so the log and a caller that catches this and logs
 * `describeNetworkError(error)` still say what failed.
 */
export class PortalUnreachableError extends TranslatableError {
  constructor(error: unknown) {
    super('PORTAL_UNREACHABLE', undefined, HttpStatus.SERVICE_UNAVAILABLE);
    this.name = 'PortalUnreachableError';
    this.message = describeNetworkError(error);
  }
}
