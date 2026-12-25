import fs from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { HttpStatus } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import axios, { AxiosError, type AxiosResponse } from 'axios';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { DATA_DIR } from '@/common/constants';
import { MainExceptionFilter } from '@/common/error/exception.filter';
import { describeNetworkError } from '@/common/helpers/network-error';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { ErrorReportingService } from '@/core/error-reporting/error-reporting.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { isTransientDbError } from '@/modules/api-keys/api-key.errors';
import { PortalClientService } from '../portal-client.service';
import { isPortalNoAnswer, PortalUnreachableError } from '../portal-unreachable.error';

/** Sent on every authenticated Portal read. It must never reach a response body. */
const DEVICE_KEY = 'device-key-under-test';

/**
 * A store page's reads go straight to Portal (`GET /api/store/listings`, `/featured-bundle`, `/alternatives`).
 * A Portal that refuses the connection raises the same `ECONNREFUSED` a dropped Postgres connection does, and
 * the exception filter used to answer it as a database outage: "Database unavailable while calling:
 * /api/store/listings?…" while Postgres was fine. These use real sockets on this machine, so the error is the
 * one axios raises for a Portal that is down, not a hand-built imitation of it.
 */
describe('PortalClientService when Portal does not answer', () => {
  let servers: Server[];
  let sockets: Socket[];
  let logger: MockProxy<LoggerService>;
  let errorReporting: MockProxy<ErrorReportingService>;
  let response: MockProxy<Response>;

  beforeEach(() => {
    servers = [];
    sockets = [];
    logger = mock<LoggerService>();
    errorReporting = mock<ErrorReportingService>();
    response = mock<Response>();
    response.headersSent = false;
    response.status.mockReturnThis();
  });

  afterEach(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  });

  async function listen(server: Server): Promise<number> {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  /** A port nothing listens on: bound, then let go. */
  async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  /** A port that takes the connection and never answers. */
  function silentPort(): Promise<number> {
    return listen(createServer((socket) => sockets.push(socket)));
  }

  /** A port that takes the request and hangs up without a word. */
  function hangUpPort(): Promise<number> {
    return listen(createServer((socket) => socket.once('data', () => socket.destroy())));
  }

  /** A plain HTTP server, which a client speaking TLS to it can't make sense of. */
  function plainHttpPort(): Promise<number> {
    return listen(createHttpServer((_request, reply) => reply.end('{}')));
  }

  /** A server that answers every request with a redirect to itself. */
  function redirectLoopPort(): Promise<number> {
    return listen(createHttpServer((_request, reply) => reply.writeHead(302, { Location: '/again' }).end()));
  }

  function portalAt(port: number, scheme = 'http') {
    const configuration = mock<ConfigurationService>();
    configuration.getConfig.mockReturnValue({
      ciCloudUrl: `${scheme}://127.0.0.1:${port}`,
      directories: { dataDir: DATA_DIR },
    } as ReturnType<ConfigurationService['getConfig']>);
    configuration.get.mockImplementation(((key: string) => (key === 'ciHubApiKey' ? DEVICE_KEY : undefined)) as never);
    // The client picks its address once, here. Inside a container (`/.dockerenv`) it would dial
    // host.docker.internal instead. CI_PORTAL_INTERNAL_URL would replace the address outright.
    vi.stubEnv('CI_PORTAL_INTERNAL_URL', '');
    const dockerCheck = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    try {
      return new PortalClientService(configuration);
    } finally {
      dockerCheck.mockRestore();
      vi.unstubAllEnvs();
    }
  }

  /** What the Hub logs, reports and answers for `error`, thrown while serving `url`. */
  function answer(error: unknown, url: string) {
    const request = { method: 'GET', path: url.split('?')[0], url, query: {} } as unknown as Request;
    const host = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) } as ArgumentsHost;
    new MainExceptionFilter(logger, errorReporting).catch(error, host);
  }

  function body(): string {
    return JSON.stringify(response.json.mock.calls[0]?.[0]);
  }

  it('says Portal, not the database, could not be reached when a store listing is refused', async () => {
    const port = await closedPort();
    const url = '/api/store/listings?category=&tags=featured&sort=&q=';

    const error = await portalAt(port)
      .fetchStoreListings({ tags: 'featured' })
      .catch((caught: unknown) => caught);
    answer(error, url);

    expect(logger.warn).toHaveBeenCalledWith(`Portal unreachable while calling: ${url} (connect ECONNREFUSED 127.0.0.1:${port})`);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('Database'));
    expect(logger.error).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: HttpStatus.SERVICE_UNAVAILABLE, message: 'PORTAL_UNREACHABLE' }),
    );
    // The socket's address stays in the log; the page gets the reason, not where Portal lives.
    expect(body()).not.toContain('127.0.0.1');
  });

  it('keeps the axios error as the cause but out of the answer, since its config holds the device key', async () => {
    const port = await closedPort();

    const error = await portalAt(port)
      .fetchStoreListings({ tags: 'featured' })
      .catch((caught: unknown) => caught);
    answer(error, '/api/store/listings');

    expect(error).toBeInstanceOf(PortalUnreachableError);
    expect(axios.isAxiosError((error as PortalUnreachableError).cause)).toBe(true);
    expect(JSON.stringify((error as PortalUnreachableError).cause)).toContain(DEVICE_KEY);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ cause: undefined }));
    expect(body()).not.toContain(DEVICE_KEY);
  });

  it('is never filed as a database outage, though its message and cause carry ECONNREFUSED', async () => {
    const port = await closedPort();

    const error = await portalAt(port)
      .fetchStoreAlternatives()
      .catch((caught: unknown) => caught);

    expect(isTransientDbError(error)).toBe(false);
    expect(isTransientDbError(new Error('Store read failed', { cause: error }))).toBe(false);
  });

  it('says the same for the Alternatives catalog', async () => {
    const port = await closedPort();

    const error = await portalAt(port)
      .fetchStoreAlternatives()
      .catch((caught: unknown) => caught);
    answer(error, '/api/store/alternatives');

    expect(logger.warn).toHaveBeenCalledWith(`Portal unreachable while calling: /api/store/alternatives (connect ECONNREFUSED 127.0.0.1:${port})`);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ message: 'PORTAL_UNREACHABLE' }));
  });

  it('counts a Portal that hangs up before it answers as unreachable', async () => {
    const port = await hangUpPort();

    const error = await portalAt(port)
      .fetchStoreAlternatives()
      .catch((caught: unknown) => caught);
    answer(error, '/api/store/alternatives');

    expect(error).toBeInstanceOf(PortalUnreachableError);
    expect(logger.warn).toHaveBeenCalledWith('Portal unreachable while calling: /api/store/alternatives (socket hang up (ECONNRESET))');
  });

  it('says a Portal that never answers inside the timeout timed out, not that the Hub broke', async () => {
    const port = await silentPort();

    const error = await portalAt(port)
      .fetchStoreCatalog({ timeoutMs: 50 })
      .catch((caught: unknown) => caught);
    answer(error, '/api/store/listings');

    expect(logger.warn).toHaveBeenCalledWith('Portal timed out while calling: /api/store/listings (timeout of 50ms exceeded (ECONNABORTED))');
    expect(logger.error).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ message: 'PORTAL_UNREACHABLE' }));
  });

  // The Sentry decorator skips an HttpException, so without this a Portal outage would not reach Sentry at all.
  it.each([
    ['refused', 'portal_unreachable', closedPort],
    ['silent past the timeout', 'portal_timeout', silentPort],
  ])('reports a Portal that is %s as a warning, at most one of each kind at a time', async (_label, errorCode, port) => {
    const error = await portalAt(await port())
      .fetchStoreCatalog({ timeoutMs: 50 })
      .catch((caught: unknown) => caught);
    answer(error, '/api/store/listings?sort=newest');

    expect(errorReporting.captureException).toHaveBeenCalledWith(
      error,
      { route: '/api/store/listings', errorCode },
      { debounceKey: `portal-unreachable:${errorCode}` },
    );
  });

  // The catalog and the pool check-in catch these and log `describeNetworkError(error)`.
  it('still tells a caller that catches it why the request failed', async () => {
    const port = await closedPort();

    const error = await portalAt(port)
      .fetchStoreCatalog()
      .catch((caught: unknown) => caught);

    expect(describeNetworkError(error)).toBe(`connect ECONNREFUSED 127.0.0.1:${port}`);
  });

  // These are a setting or a certificate to fix. Waiting a moment does not help, so they stay a Hub error.
  it.each([
    ['a TLS handshake that fails', plainHttpPort, 'https'],
    ['a redirect loop', redirectLoopPort, 'http'],
    ['an unsupported protocol in CI_CLOUD_URL', closedPort, 'ftp'],
  ])('leaves %s as the error it was, answered as a Hub error', async (_label, port, scheme) => {
    const error = await portalAt(await port(), scheme)
      .fetchStoreAlternatives()
      .catch((caught: unknown) => caught);
    answer(error, '/api/store/alternatives');

    expect(error).not.toBeInstanceOf(PortalUnreachableError);
    expect(axios.isAxiosError(error)).toBe(true);
    expect(logger.error).toHaveBeenCalledWith('An error occured while calling: /api/store/alternatives', error);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(errorReporting.captureException).not.toHaveBeenCalled();
  });
});

describe('isPortalNoAnswer', () => {
  it.each([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
    'ECONNRESET',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EPIPE',
    'ECONNABORTED',
    'ERR_NETWORK',
  ])('counts %s with no answer as Portal not answering', (code) => {
    expect(isPortalNoAnswer(new AxiosError('failed', code))).toBe(true);
  });

  it.each([
    'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'EPROTO',
    'ERR_FR_TOO_MANY_REDIRECTS',
    'ERR_BAD_REQUEST',
    'ERR_INVALID_URL',
    'ERR_CANCELED',
  ])('does not count %s', (code) => {
    expect(isPortalNoAnswer(new AxiosError('failed', code))).toBe(false);
  });

  it('does not count a failure after Portal answered, whatever its code', () => {
    const answered = { status: 200 } as AxiosResponse;
    expect(isPortalNoAnswer(new AxiosError('stream has been aborted', 'ECONNRESET', undefined, undefined, answered))).toBe(false);
  });

  it('does not count an error that is not from axios', () => {
    expect(isPortalNoAnswer(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }))).toBe(false);
  });
});
