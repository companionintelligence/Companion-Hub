import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { HttpStatus } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { MainExceptionFilter } from '@/common/error/exception.filter';
import { describeNetworkError } from '@/common/helpers/network-error';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { PortalClientService } from '../portal-client.service';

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
  let response: MockProxy<Response>;

  beforeEach(() => {
    servers = [];
    sockets = [];
    logger = mock<LoggerService>();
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

  /** A port nothing listens on: bound, then let go. */
  async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  /** A port that takes the connection and never answers. */
  async function silentPort(): Promise<number> {
    const server = createServer((socket) => sockets.push(socket));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  function portalAt(port: number) {
    const configuration = mock<ConfigurationService>();
    configuration.getConfig.mockReturnValue({ ciCloudUrl: `http://127.0.0.1:${port}` } as ReturnType<ConfigurationService['getConfig']>);
    configuration.get.mockReturnValue(undefined as never);
    return new PortalClientService(configuration);
  }

  /** What the Hub logs and answers for `error`, thrown while serving `url`. */
  function answer(error: unknown, url: string) {
    const request = { method: 'GET', path: url.split('?')[0], url, query: {} } as unknown as Request;
    const host = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) } as ArgumentsHost;
    new MainExceptionFilter(logger).catch(error, host);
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
    expect(JSON.stringify(response.json.mock.calls[0]?.[0])).not.toContain('127.0.0.1');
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

  it('counts a Portal that never answers inside the timeout as unreachable, not as a Hub defect', async () => {
    const port = await silentPort();

    const error = await portalAt(port)
      .fetchStoreCatalog({ timeoutMs: 50 })
      .catch((caught: unknown) => caught);
    answer(error, '/api/store/listings');

    expect(logger.warn).toHaveBeenCalledWith('Portal unreachable while calling: /api/store/listings (timeout of 50ms exceeded (ECONNABORTED))');
    expect(logger.error).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
  });

  // The catalog and the pool check-in catch these and log `describeNetworkError(error)`.
  it('still tells a caller that catches it why the request failed', async () => {
    const port = await closedPort();

    const error = await portalAt(port)
      .fetchStoreCatalog()
      .catch((caught: unknown) => caught);

    expect(describeNetworkError(error)).toBe(`connect ECONNREFUSED 127.0.0.1:${port}`);
  });
});
