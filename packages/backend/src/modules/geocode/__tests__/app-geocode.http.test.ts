/**
 * `POST /api/geocode/apps/:urn/reverse` through the HTTP stack: a real Nest app on a real port with the real
 * controller, service, `InternalOriginGuard`, `ManagedAppKeyGuard` and `PortalClientService`, talking to a stand-in
 * Companion Portal on another local port. Only the API key table and the configuration are faked.
 */
import 'reflect-metadata';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type INestApplication, Module } from '@nestjs/common';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { MainExceptionFilter } from '@/common/error/exception.filter';
import { ZodValidationPipe } from '@/common/zod-dto';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { PortalClientService } from '@/core/portal/portal-client.service';
import { ApiKeyService } from '@/modules/api-keys/api-key.service';
import { InternalOriginGuard } from '@/modules/auth/internal-origin.guard';
import { ManagedAppKeyGuard } from '@/modules/memory-connect/managed-app-key.guard';
import { AppGeocodeController } from '../app-geocode.controller';
import { APP_GEOCODE_DAILY_POINTS, AppGeocodeService, toCell } from '../app-geocode.service';

const SCAN = 'ci-web-xr-scan:companion';
const OTHER = 'ci-memory:companion';
const KEYS: Record<string, string> = { 'scan-key': SCAN, 'memory-key': OTHER };
const DEVICE_KEY = 'device-key-under-test';

/** What the stand-in Portal was asked, and what it answers next. */
const portalSeen: Array<{ path: string; deviceKey: string | undefined; body: unknown }> = [];
let portalAnswer: (body: { points: Array<{ lat: number; lng: number }> }) => { status: number; body: unknown };
let deviceKey: string | undefined = DEVICE_KEY;

const okAnswer = (body: { points: Array<{ lat: number; lng: number }> }) => ({
  status: 200,
  body: {
    results: body.points.map((point) => ({
      query: `${point.lat.toFixed(4)},${point.lng.toFixed(4)}`,
      status: 'OK',
      cached: false,
      lat: point.lat,
      lng: point.lng,
      normalizedAddress: '12 Rue de la Paix, 75002 Paris, France',
      components: { address_components: [{ long_name: 'Paris', short_name: 'Paris', types: ['locality'] }] },
      // Not in the documented shape: the Hub must not pass it on.
      provider: 'opencage',
    })),
    stats: { total: body.points.length, unique: body.points.length, cached: 0, fetched: body.points.length },
  },
});

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let text = '';
    req.on('data', (chunk) => {
      text += chunk;
    });
    req.on('end', () => resolve(text));
  });

const config = mock<ConfigurationService>();
const apiKeys = mock<ApiKeyService>();
const logger = mock<LoggerService>();

@Module({
  controllers: [AppGeocodeController],
  providers: [
    AppGeocodeService,
    PortalClientService,
    InternalOriginGuard,
    ManagedAppKeyGuard,
    { provide: ConfigurationService, useValue: config },
    { provide: ApiKeyService, useValue: apiKeys },
    { provide: LoggerService, useValue: logger },
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    { provide: APP_FILTER, useValue: new MainExceptionFilter(logger) },
  ],
})
class TestModule {}

let app: INestApplication;
let portal: Server;
let base: string;

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

beforeAll(async () => {
  portal = createServer(async (req, res) => {
    const text = await readBody(req);
    const body = text ? JSON.parse(text) : undefined;
    portalSeen.push({ path: req.url ?? '', deviceKey: req.headers['x-device-key'] as string | undefined, body });
    const answer = portalAnswer(body);
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer.body));
  });
  const portalUrl = `http://127.0.0.1:${await listen(portal)}`;
  config.getConfig.mockReturnValue({ ciCloudUrl: portalUrl } as never);
  config.get.mockImplementation(((key: string) => (key === 'ciHubApiKey' ? deviceKey : undefined)) as never);
  apiKeys.resolveManagedAppUrn.mockImplementation((async (raw: string) => KEYS[raw] ?? null) as never);

  const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('/api');
  await app.init();
  const server = app.getHttpServer() as Server;
  base = `http://127.0.0.1:${await listen(server)}`;
});

afterAll(async () => {
  await app?.close();
  await new Promise((resolve) => portal.close(resolve));
});

beforeEach(() => {
  portalSeen.length = 0;
  portalAnswer = okAnswer;
  deviceKey = DEVICE_KEY;
});

afterEach(() => {
  vi.useRealTimers();
});

const ask = (urn: string, body: unknown, headers: Record<string, string> = { authorization: 'Bearer scan-key' }) =>
  fetch(`${base}/api/geocode/apps/${encodeURIComponent(urn)}/reverse`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('POST /api/geocode/apps/:urn/reverse', () => {
  it('asks Portal with the device key, at four decimals, and answers in the documented shape', async () => {
    const res = await ask(SCAN, { points: [{ lat: 48.869_456_7, lng: 2.331_234_9 }] });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(portalSeen).toEqual([{ path: '/api/geocode/reverse', deviceKey: DEVICE_KEY, body: { points: [{ lat: 48.8695, lng: 2.3312 }] } }]);
    const body = (await res.json()) as { results: Array<Record<string, unknown>>; stats: unknown };
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({ query: '48.8695,2.3312', status: 'OK', normalizedAddress: '12 Rue de la Paix, 75002 Paris, France' });
    expect(body.results[0]).not.toHaveProperty('provider');
    expect(body.stats).toEqual({ total: 1, unique: 1, cached: 0, fetched: 1 });
  });

  it('never sends negative zero or more than four decimals', () => {
    expect(Object.is(toCell(-0.000_04), 0)).toBe(true);
    expect(toCell(-33.868_849_9)).toBe(-33.8688);
    expect(toCell(151.209_350_1)).toBe(151.2094);
  });

  it('refuses a key that belongs to another app, and no key at all, before Portal is asked', async () => {
    expect((await ask(SCAN, { points: [{ lat: 1, lng: 1 }] }, { authorization: 'Bearer memory-key' })).status).toBe(401);
    expect((await ask(SCAN, { points: [{ lat: 1, lng: 1 }] }, {})).status).toBe(401);
    expect((await ask(OTHER, { points: [{ lat: 1, lng: 1 }] })).status).toBe(401);
    expect(portalSeen).toEqual([]);
  });

  it('refuses a request that came through the tunnel, even with the right key', async () => {
    const res = await ask(SCAN, { points: [{ lat: 1, lng: 1 }] }, { authorization: 'Bearer scan-key', 'cf-connecting-ip': '203.0.113.9' });
    expect(res.status).toBe(403);
    const forwarded = await ask(SCAN, { points: [{ lat: 1, lng: 1 }] }, { authorization: 'Bearer scan-key', 'x-forwarded-for': '203.0.113.9' });
    expect(forwarded.status).toBe(403);
    expect(portalSeen).toEqual([]);
  });

  it.each([
    ['no points', { points: [] }],
    ['too many points', { points: Array.from({ length: 11 }, () => ({ lat: 1, lng: 1 })) }],
    ['a latitude out of range', { points: [{ lat: 91, lng: 1 }] }],
    ['a longitude given as text', { points: [{ lat: 1, lng: '2' }] }],
    ['no body', undefined],
  ])('answers 400 invalid_request for %s', async (_name, body) => {
    const res = await ask(SCAN, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_request' } });
    expect(portalSeen).toEqual([]);
  });

  it('answers 503 hub_not_paired on a Hub with no device key', async () => {
    deviceKey = undefined;
    const res = await ask(SCAN, { points: [{ lat: 1, lng: 1 }] });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'hub_not_paired' } });
    expect(portalSeen).toEqual([]);
  });

  it.each([
    [429, 429, 'portal_rate_limited'],
    [401, 502, 'portal_refused'],
    [403, 502, 'portal_refused'],
    [404, 502, 'portal_unsupported'],
    [500, 502, 'portal_failed'],
  ])('answers Portal %i as %i %s', async (portalStatus, status, code) => {
    portalAnswer = () => ({ status: portalStatus, body: { error: 'no' } });
    const res = await ask(SCAN, { points: [{ lat: 1, lng: 1 }] });
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error: { code } });
  });

  it('answers 502 portal_failed when Portal answers fewer results than points', async () => {
    portalAnswer = (body) => {
      const full = okAnswer(body);
      return { status: 200, body: { ...(full.body as object), results: [] } };
    };
    const res = await ask(SCAN, { points: [{ lat: 1, lng: 1 }] });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: 'portal_failed' } });
  });

  it('keeps each app to its daily points and starts again the next UTC day', async () => {
    // A day no other test in this file runs on, so the allowance starts unspent.
    vi.useFakeTimers({ now: new Date('2031-03-02T10:00:00Z'), toFake: ['Date'] });
    const tenPoints = { points: Array.from({ length: 10 }, (_, i) => ({ lat: 10 + i, lng: 20 })) };
    for (let sent = 0; sent < APP_GEOCODE_DAILY_POINTS; sent += 10) {
      expect((await ask(SCAN, tenPoints)).status).toBe(200);
    }
    const refused = await ask(SCAN, { points: [{ lat: 1, lng: 1 }] });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { code: 'daily_limit' } });
    // Another app's allowance is its own.
    expect((await ask(OTHER, { points: [{ lat: 1, lng: 1 }] }, { authorization: 'Bearer memory-key' })).status).toBe(200);

    vi.setSystemTime(new Date('2031-03-03T00:00:01Z'));
    expect((await ask(SCAN, { points: [{ lat: 1, lng: 1 }] })).status).toBe(200);
  });
});
