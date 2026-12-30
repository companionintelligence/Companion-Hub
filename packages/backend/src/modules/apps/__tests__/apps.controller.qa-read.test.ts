/**
 * `GET /api/apps/:urn` is on the `qa:read` key's list so an install journey can poll for `running`.
 * The same payload carries `app.config` — the install form, with whatever admin passwords and provider
 * keys a manifest asked for — and a leaked test key must not become a way to read every app's secrets.
 */
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { ModuleRef } from '@nestjs/core';
import { HUB_ACTIONS, type HubAction } from '@/core/portal/hub-actions';
import type { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import type { AppRuntimeMonitorService } from '../app-runtime-monitor.service';
import type { AppsReadService } from '../apps-read.service';
import type { AppsService } from '../apps.service';
import { AppsController } from '../apps.controller';

const APP_URN = 'open-webui:ci-marketplace';

/** What each caller holds, as `MarketplaceWhoIsService.sessionAppActions` answers: a `qa:read` key may only view. */
function granting(actions: HubAction[] | null) {
  const whois = mock<MarketplaceWhoIsService>();
  whois.sessionAppActions.mockImplementation(
    async (req, urns) => new Map(urns.map((urn) => [urn, req.hubPrincipal === 'qa-read' ? ['view'] : actions])),
  );
  return whois;
}

function controllerServing(config: Record<string, unknown>, whois = granting([...HUB_ACTIONS])) {
  const read = mock<AppsReadService>();
  read.getApp.mockResolvedValue({
    app: { id: 3, status: 'running', config, version: 1, port: 8080 },
    info: { id: 'open-webui', urn: APP_URN, name: 'Open WebUI' },
    metadata: {},
    allocatedPort: 8080,
    appDataHostPath: null,
    failure: { message: 'web exited (exit 1): OPENAI_API_KEY=sk-live-abc is invalid' },
  } as never);
  return new AppsController(read, mock<AppsService>(), mock<AppRuntimeMonitorService>(), mock<ModuleRef>(), whois);
}

describe('AppsController.getApp for a qa:read key', () => {
  const secrets = { WEBUI_ADMIN_PASSWORD: 'hunter2', OPENAI_API_KEY: 'sk-live-abc' };

  it('returns the status a test polls for, without the install form', async () => {
    const result = await controllerServing(secrets).getApp(APP_URN, { hubPrincipal: 'qa-read' } as Request);

    expect(result.app).toMatchObject({ status: 'running' });
    expect(result.app?.config).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('hunter2');
    expect(JSON.stringify(result)).not.toContain('sk-live-abc');
  });

  it('leaves out the last failure, which can quote the app log', async () => {
    const result = await controllerServing(secrets).getApp(APP_URN, { hubPrincipal: 'qa-read' } as Request);

    expect(result.failure).toBeNull();
  });

  it('still returns the last failure to an operator', async () => {
    const result = await controllerServing(secrets).getApp(APP_URN, { hubPrincipal: 'session', user: { id: 1 } } as Request);

    expect(result.failure?.message).toContain('web exited');
  });

  it.each([APP_URN, 'my-app:_user'])('SECURITY: gives a member of the organization neither the install form nor the failure of %s', async (urn) => {
    const member = { hubPrincipal: 'session', user: { id: 2, orgRole: 'member' } } as unknown as Request;

    const result = await controllerServing(secrets, granting(['view', 'start', 'stop', 'restart'])).getApp(urn, member);

    expect(result.app).toMatchObject({ status: 'running' });
    expect(result.app?.config).toBeUndefined();
    expect(result.failure).toBeNull();
    expect(JSON.stringify(result)).not.toContain('hunter2');
    // What the page offers them.
    expect(result.access).toEqual({ actions: ['view', 'start', 'stop', 'restart'], role: 'member' });
  });

  it.each([[[]], [null]])('refuses someone whose grant is %s before it reads the app', async (actions) => {
    const caller = { hubPrincipal: 'session', user: { id: 2 } } as Request;

    await expect(controllerServing(secrets, granting(actions as HubAction[] | null)).getApp(APP_URN, caller)).rejects.toMatchObject({
      message: 'APP_ACTION_GRANT_DENIED',
      status: 403,
    });
  });

  it('still returns the last failure of a custom app to someone who may read its logs', async () => {
    const result = await controllerServing(secrets).getApp('my-app:_user', { hubPrincipal: 'session', user: { id: 1 } } as Request);

    expect(result.failure?.message).toContain('web exited');
  });

  it('still returns the config to an operator, whose settings dialog is built from it', async () => {
    const result = await controllerServing(secrets).getApp(APP_URN, { hubPrincipal: 'session', user: { id: 1 } } as Request);

    expect(result.app?.config).toEqual(secrets);
  });
});

describe('AppsController.getInstalledApps', () => {
  const row = (urn: string, config: Record<string, unknown>) => ({
    app: { id: 1, status: 'running', config, version: 1 },
    info: { id: urn.split(':')[0], urn, name: urn },
    metadata: {},
  });
  const IMMICH = 'immich:ci-marketplace';
  const HIDDEN = 'hidden:ci-marketplace';
  const UNREAD = 'unread:ci-marketplace';
  const PORT = 'dev-server:_user';

  async function listFor(actions: Record<string, HubAction[] | null>) {
    const read = mock<AppsReadService>();
    read.getInstalledApps.mockResolvedValue([
      row(IMMICH, { DB_PASSWORD: 'hunter2' }),
      row(HIDDEN, { DB_PASSWORD: 'hunter2' }),
      row(UNREAD, { DB_PASSWORD: 'hunter2' }),
      row(PORT, { kind: 'port-expose', TOKEN: 'hunter2' }),
    ] as never);
    const whois = mock<MarketplaceWhoIsService>();
    whois.sessionAppActions.mockResolvedValue(new Map(Object.entries(actions)) as never);
    const controller = new AppsController(read, mock<AppsService>(), mock<AppRuntimeMonitorService>(), mock<ModuleRef>(), whois);
    return controller.getInstalledApps({ hubPrincipal: 'session', user: { id: 2 } } as Request);
  }

  it('SECURITY: lists what a member may see without any install form, an app whose grant could not be read included', async () => {
    const result = await listFor({ [IMMICH]: ['view', 'start'], [HIDDEN]: [], [UNREAD]: null, [PORT]: ['view'] });

    expect(result.installed.map((item) => item.info.urn)).toEqual([IMMICH, UNREAD, PORT]);
    expect(JSON.stringify(result)).not.toContain('hunter2');
    // Which rows are shared ports is not a setting value, and the page sorts by it.
    expect(result.installed[2]?.app.config).toEqual({ kind: 'port-expose' });
  });

  it('keeps the form for someone who may change the app', async () => {
    const result = await listFor({ [IMMICH]: ['view', 'configure'], [HIDDEN]: [], [UNREAD]: [], [PORT]: [] });

    expect(result.installed[0]?.app.config).toEqual({ DB_PASSWORD: 'hunter2' });
  });
});
