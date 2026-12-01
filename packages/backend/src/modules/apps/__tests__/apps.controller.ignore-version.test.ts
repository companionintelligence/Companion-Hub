/**
 * `PATCH /api/apps/:urn/ignore-version` ("Skip this version") changes what the app's page offers, so it
 * asks for the configure grant. The page names the release it showed; the catalog may be newer by then.
 */
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { ModuleRef } from '@nestjs/core';
import type { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import type { AppRuntimeMonitorService } from '../app-runtime-monitor.service';
import type { AppsReadService } from '../apps-read.service';
import type { AppsService } from '../apps.service';
import type { AppStartingPageService } from '../app-starting-page.service';
import type { InferenceEnvStalenessService } from '../inference-env-staleness.service';
import { AppsController } from '../apps.controller';

const req = { hubPrincipal: 'session', user: { id: 3 } } as unknown as Request;

function controllerWith() {
  const whois = mock<MarketplaceWhoIsService>();
  const apps = mock<AppsService>();
  const controller = new AppsController(
    mock<AppsReadService>(),
    apps,
    mock<AppRuntimeMonitorService>(),
    mock<ModuleRef>(),
    whois,
    mock<InferenceEnvStalenessService>(),
    mock<AppStartingPageService>(),
  );
  return { controller, apps, whois };
}

describe('AppsController.ignoreAppVersion', () => {
  it('asks for configure on the app, then skips the release the page showed', async () => {
    const { controller, apps, whois } = controllerWith();

    await controller.ignoreAppVersion('immich:ci-marketplace', req, { latestVersion: 5, latestDockerVersion: '2026.11.26' });

    expect(whois.assertSessionAction).toHaveBeenCalledWith(req, 'immich:ci-marketplace', 'configure');
    expect(apps.ignoreAppVersion).toHaveBeenCalledWith('immich:ci-marketplace', { latestVersion: 5, latestDockerVersion: '2026.11.26' });
  });

  it('skips the catalog newest when the request names no release', async () => {
    const { controller, apps } = controllerWith();

    await controller.ignoreAppVersion('immich:ci-marketplace', req);

    expect(apps.ignoreAppVersion).toHaveBeenCalledWith('immich:ci-marketplace', {});
  });
});
