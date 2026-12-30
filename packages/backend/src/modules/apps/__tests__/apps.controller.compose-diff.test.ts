/**
 * `GET /api/apps/:urn/compose-diff` returns the app's whole docker-compose.json. It holds
 * the app's env values, so reading it takes `configure`, which a member does not hold.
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

function controllerWith(whois = mock<MarketplaceWhoIsService>()) {
  const read = mock<AppsReadService>();
  read.getAppComposeDiff.mockResolvedValue({ current: '{"services":[{"environment":[{"key":"DB_PASSWORD","value":"s3cret"}]}]}', new: null });
  const controller = new AppsController(
    read,
    mock<AppsService>(),
    mock<AppRuntimeMonitorService>(),
    mock<ModuleRef>(),
    whois,
    mock<InferenceEnvStalenessService>(),
    mock<AppStartingPageService>(),
  );
  return { controller, read, whois };
}

describe('AppsController.getAppComposeDiff', () => {
  it.each(['my-compose:_user', 'immich:ci-marketplace'])(
    'SECURITY: asks for configure on %s, and reads nothing when that is refused',
    async (urn) => {
      const { controller, read, whois } = controllerWith();
      whois.assertSessionAction.mockRejectedValue(new Error('APP_ACTION_GRANT_DENIED'));

      await expect(controller.getAppComposeDiff(urn, req)).rejects.toThrow('APP_ACTION_GRANT_DENIED');

      expect(whois.assertSessionAction).toHaveBeenCalledWith(req, urn, 'configure');
      expect(read.getAppComposeDiff).not.toHaveBeenCalled();
    },
  );
});
