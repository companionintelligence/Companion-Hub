import { HttpStatus } from '@nestjs/common';
import axios, { type AxiosError } from 'axios';
import { TranslatableError } from '@/common/error/translatable-error';
import { describeNetworkError } from '@/common/helpers/network-error';
import { TRANSIENT_ERRNO_CODES } from '@/modules/api-keys/api-key.errors';
import { PORTAL_UNREACHABLE_ERROR, type PortalNoAnswerCode, portalErrorCodeFor } from './portal.constants';

/**
 * axios's own codes for a request nothing answered: its timeout (`ECONNABORTED`, or `ETIMEDOUT` with
 * `transitional.clarifyTimeoutError`) and a network failure it could not name (`ERR_NETWORK`). Written out
 * rather than read from `AxiosError` when the module loads, so a test that mocks axios can still import it.
 */
const NO_ANSWER_AXIOS_CODES: ReadonlySet<string> = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ERR_NETWORK']);

/**
 * Whether a Portal request failed because nothing answered it: the name did not resolve, the
 * connection was refused, reset or had no route, or the timeout ran out. The errnos are the ones
 * that mean the database can't be reached.
 *
 * A TLS certificate the Hub won't accept, a redirect loop, an unsupported protocol in `CI_CLOUD_URL`
 * and a body cut off after Portal answered are faults to fix rather than outages to wait out. They
 * stay the axios error, which the exception filter answers with a 500 as it always has.
 */
export function isPortalNoAnswer(error: unknown): error is AxiosError {
  if (!axios.isAxiosError(error) || error.response) {
    return false;
  }
  const code = error.code;
  return typeof code === 'string' && (TRANSIENT_ERRNO_CODES.has(code) || NO_ANSWER_AXIOS_CODES.has(code));
}

/**
 * A Portal request that got no answer: no address took the connection, the name did not resolve, or the
 * client's timeout ran out. It replaces the HTTP client's own error, whose errno (`ECONNREFUSED` and the
 * rest) is the one a dropped database connection carries too. Left as it was, the exception filter
 * answered a Portal outage as a database outage and logged "Database unavailable" while Postgres was fine.
 *
 * The answer to a request is a 503 with the translation key. `message` is why, in one line
 * (`connect ECONNREFUSED 192.0.2.10:443`), so the log and a caller that catches this and logs
 * `describeNetworkError(error)` still say what failed. `cause` is the axios error. Its config holds
 * Portal's address and the device key, so the exception filter keeps it out of the response.
 */
export class PortalUnreachableError extends TranslatableError {
  readonly [PORTAL_UNREACHABLE_ERROR] = true;

  /** `portal_timeout` when the request went out and the timeout ran out, else `portal_unreachable`. */
  override readonly errorCode: PortalNoAnswerCode;

  constructor(error: AxiosError) {
    super('PORTAL_UNREACHABLE', undefined, HttpStatus.SERVICE_UNAVAILABLE, { cause: error });
    this.name = 'PortalUnreachableError';
    this.errorCode = portalErrorCodeFor(error);
    this.message = describeNetworkError(error);
  }
}
