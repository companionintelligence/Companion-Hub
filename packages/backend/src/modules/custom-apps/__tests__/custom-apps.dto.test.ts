import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { ZodValidationPipe } from '@/common/zod-dto';
import { CreateCustomAppDto, CreatePortExposeAppDto, UpdateCustomAppDto, UpdatePortExposeAppDto } from '../dto/custom-apps.dto';

/*
 * The Hub's own web ingress holds 80 and 443, so a port-expose app published on one of them can never bind.
 * A save that asks for one is answered 400 naming the port; any other port keeps the range rule.
 */
describe('port-expose DTOs — Hub ingress ports', () => {
  const refusal = (metatype: typeof CreatePortExposeAppDto | typeof UpdatePortExposeAppDto, body: unknown) => {
    try {
      new ZodValidationPipe().transform(body, { metatype });
    } catch (error) {
      expect(error).toBeInstanceOf(BadRequestException);
      return (error as BadRequestException).getResponse() as {
        message: Array<{ message: string; path: unknown[]; params?: unknown }>;
      };
    }
    throw new Error('the body was accepted');
  };

  it.each([80, 443])('answers 400 naming port %i on a create and on an update', (port) => {
    const create = refusal(CreatePortExposeAppDto, { name: 'Legacy web', port, exposureMode: 'local' });
    const update = refusal(UpdatePortExposeAppDto, { port, exposureMode: 'local' });

    for (const response of [create, update]) {
      expect(response.message).toContainEqual(
        expect.objectContaining({
          message: 'CUSTOM_APP_ERROR_PORT_HELD_BY_HUB',
          path: ['port'],
          params: { port: String(port) },
        }),
      );
    }
  });

  it('keeps the range rule for a port the Hub does not hold', () => {
    const response = refusal(CreatePortExposeAppDto, { name: 'Legacy web', port: 22, exposureMode: 'local' });

    expect(response.message).toEqual([expect.objectContaining({ path: ['port'] })]);
    expect(response.message[0]?.message).not.toBe('CUSTOM_APP_ERROR_PORT_HELD_BY_HUB');
  });

  it('accepts a port the Hub does not hold', () => {
    expect(() =>
      new ZodValidationPipe().transform({ name: 'Legacy web', port: 8080, exposureMode: 'local' }, { metatype: CreatePortExposeAppDto }),
    ).not.toThrow();
  });
});

/*
 * The Hub finds an app's containers by `ci-hub.appurn` and the other labels it writes. A custom app
 * that set one to another app's URN had its container taken for that app's, so a save that sets one
 * is refused with a 400 that names the label.
 */
describe('custom app DTOs — reserved labels', () => {
  const config = (extraLabels: Record<string, string>) => ({
    schemaVersion: 2,
    services: [{ name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80, extraLabels }],
  });

  const refusal = (metatype: typeof CreateCustomAppDto | typeof UpdateCustomAppDto, body: unknown) => {
    try {
      new ZodValidationPipe().transform(body, { metatype });
    } catch (error) {
      expect(error).toBeInstanceOf(BadRequestException);
      return (error as BadRequestException).getResponse() as { message: Array<{ message: string; path: unknown[]; params?: unknown }> };
    }
    throw new Error('the body was accepted');
  };

  it.each([
    ['an update', UpdateCustomAppDto, { config: config({ 'ci-hub.appurn': 'n8n:ci-marketplace' }) }],
    ['a create', CreateCustomAppDto, { name: 'My App', config: config({ 'ci-hub.appurn': 'n8n:ci-marketplace' }) }],
  ])('answers 400 naming the label on %s', (_label, metatype, body) => {
    const response = refusal(metatype, body);

    expect(response.message).toContainEqual(
      expect.objectContaining({
        message: 'CUSTOM_APP_ERROR_LABEL_RESERVED',
        path: ['config', 'services', 0, 'extraLabels', 'ci-hub.appurn'],
        params: { label: 'ci-hub.appurn' },
      }),
    );
  });

  // One Traefik reads every app's labels, so a router of this app's could send its traffic to another app's backend.
  it('answers 400 naming a Traefik label that reaches another app', () => {
    const label = 'traefik.http.routers.{{CI_HUB_APP_ID}}.service';
    const response = refusal(UpdateCustomAppDto, { config: config({ [label]: 'n8n-ci-marketplace' }) });

    expect(response.message).toContainEqual(
      expect.objectContaining({
        message: 'CUSTOM_APP_ERROR_TRAEFIK_SERVICE_NOT_OWN',
        path: ['config', 'services', 0, 'extraLabels', label],
        params: { label, target: 'n8n-ci-marketplace', placeholder: '{{CI_HUB_APP_ID}}' },
      }),
    );
  });

  it('keeps accepting labels outside the Hub namespace', () => {
    const body = { config: config({ 'com.example.team': 'web' }) };

    expect(new ZodValidationPipe().transform(body, { metatype: UpdateCustomAppDto })).toMatchObject(body);
  });

  // Start refuses these for every custom app, so a save that asks for one stores nothing.
  it.each([
    ['an update', UpdateCustomAppDto, {}],
    ['a create', CreateCustomAppDto, { name: 'My App' }],
  ])('answers 400 naming a setting the sandbox never allows on %s', (_label, metatype, extra) => {
    const service = { name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80, capAdd: ['SYS_ADMIN'] };
    const response = refusal(metatype, { ...extra, config: { schemaVersion: 2, services: [service] } });

    expect(response.message).toEqual([
      expect.objectContaining({ message: 'CUSTOM_APP_ERROR_CAP_ADD_NOT_ALLOWED', path: ['config', 'services', 0, 'capAdd', 0] }),
    ]);
  });

  // A Windows profile folder and its AppData hold saved sign-ins, so a save refuses them in every spelling Docker takes.
  it.each([
    ['an update', '/mnt/c/Users/alex/AppData/Local', UpdateCustomAppDto, {}],
    ['a create', 'C:\\Users\\alex\\AppData\\Local', CreateCustomAppDto, { name: 'My App' }],
    ['an update', '/mnt/c/Users/alex', UpdateCustomAppDto, {}],
    ['a create', 'C:\\Users\\alex', CreateCustomAppDto, { name: 'My App' }],
    ['a create', 'D:\\', CreateCustomAppDto, { name: 'My App' }],
    ['an update', '/mnt/c/Users/alex/Documents/PowerShell', UpdateCustomAppDto, {}],
  ])('answers 400 with the reason on %s that mounts %s', (_label, hostPath, metatype, extra) => {
    const service = { name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80, volumes: [{ hostPath, containerPath: '/data' }] };
    const response = refusal(metatype, { ...extra, config: { schemaVersion: 2, services: [service] } });

    expect(response.message).toEqual([
      expect.objectContaining({ message: 'CUSTOM_APP_ERROR_HOST_PATH_PRIVATE', path: ['config', 'services', 0, 'volumes', 0, 'hostPath'] }),
    ]);
  });
});
