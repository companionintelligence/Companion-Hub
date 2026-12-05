import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { HOST_OS_READER } from '@/common/helpers/host-os';
import { HOST_RESOURCES_READER } from '@/common/helpers/host-resources';
import { POOL_PEER_REPORT_READER } from '@/common/helpers/hub-pool-report';
import { CloudflareModule } from '../../cloudflare/cloudflare.module';
import { HubPoolModule } from '../../hub-pool/hub-pool.module';
import { HubPoolPortalReportService } from '../../hub-pool/hub-pool-portal-report.service';
import { TunnelHealthService } from '../../cloudflare/tunnel-health.service';
import { HardwareInspectorService } from '../../inference/hardware-inspector.service';
import { HostResourcesService } from '../../inference/host-resources.service';
import { InferenceModule } from '../../inference/inference.module';
import { RegistrationModule } from '../registration.module';

/**
 * Guards the one failure mode the check-in's tunnel-health field has no runtime error for.
 *
 * `RegistrationService` injects `TunnelHealthService` with `@Optional()`, which is deliberate —
 * a Hub whose Cloudflare module never came up must still check in. The cost of that choice is
 * that breaking the wiring is silent: Nest injects `undefined`, `buildCheckInPayload` omits the
 * field because omission is what "no reading" means, and Portal's fleet report quietly loses
 * tunnel health forever with nothing in the logs. Asserting the module graph is how that stays
 * visible, so dropping the export or the import fails here instead of in production.
 */
describe('check-in tunnel-health wiring', () => {
  /** Unwraps Nest's `forwardRef()` wrapper so both import styles compare equal. */
  const resolveModuleRef = (entry: unknown): unknown =>
    typeof entry === 'object' && entry !== null && 'forwardRef' in entry ? (entry as { forwardRef: () => unknown }).forwardRef() : entry;

  it('exports TunnelHealthService from CloudflareModule', () => {
    const exports = (Reflect.getMetadata('exports', CloudflareModule) ?? []) as unknown[];

    expect(exports).toContain(TunnelHealthService);
  });

  it('imports CloudflareModule into RegistrationModule, so the optional injection actually resolves', () => {
    const imports = ((Reflect.getMetadata('imports', RegistrationModule) ?? []) as unknown[]).map(resolveModuleRef);

    expect(imports).toContain(CloudflareModule);
  });
});

/**
 * The same silence, for the host's system. The check-in resolves `HOST_OS_READER` through
 * `ModuleRef` with `strict: false` and treats a failed lookup as "no answer", because a Hub whose
 * inference never came up must still check in. Unbinding the token therefore breaks nothing that
 * logs: every check-in just omits `host_os`, and Portal draws every device with no system's mark.
 */
describe('check-in host OS wiring', () => {
  it('binds HOST_OS_READER in InferenceModule to the hardware inspector, which holds the detected profile', () => {
    const providers = (Reflect.getMetadata('providers', InferenceModule) ?? []) as unknown[];

    expect(providers).toContainEqual({ provide: HOST_OS_READER, useExisting: HardwareInspectorService });
  });

  it('is satisfied by the inspector having the accessor the check-in calls', () => {
    // `useExisting` is not checked against `HostOsReader`, and the check-in's catch would turn a
    // missing method into the same quiet omission.
    expect(typeof HardwareInspectorService.prototype.knownHostOs).toBe('function');
  });
});

/** And for the host's CPU, storage and GPU reading, which the meters on Portal's Home draw. */
describe('check-in host resources wiring', () => {
  it('binds HOST_RESOURCES_READER in InferenceModule to HostResourcesService, and provides and exports it', () => {
    const providers = (Reflect.getMetadata('providers', InferenceModule) ?? []) as unknown[];
    const exports = (Reflect.getMetadata('exports', InferenceModule) ?? []) as unknown[];

    expect(providers).toContain(HostResourcesService);
    expect(providers).toContainEqual({ provide: HOST_RESOURCES_READER, useExisting: HostResourcesService });
    expect(exports).toContain(HOST_RESOURCES_READER);
  });

  it('is satisfied by the service having the method the check-in calls', () => {
    expect(typeof HostResourcesService.prototype.readHostResources).toBe('function');
  });
});

/** And for the pool this Hub is in, which Portal's Home shows beside each device's GPU. */
describe('check-in pool peers wiring', () => {
  it('binds POOL_PEER_REPORT_READER in HubPoolModule to HubPoolPortalReportService, and provides and exports it', () => {
    const providers = (Reflect.getMetadata('providers', HubPoolModule) ?? []) as unknown[];
    const exports = (Reflect.getMetadata('exports', HubPoolModule) ?? []) as unknown[];

    expect(providers).toContain(HubPoolPortalReportService);
    expect(providers).toContainEqual({ provide: POOL_PEER_REPORT_READER, useExisting: HubPoolPortalReportService });
    expect(exports).toContain(POOL_PEER_REPORT_READER);
  });

  it('is satisfied by the service having the method the check-in calls', () => {
    expect(typeof HubPoolPortalReportService.prototype.readPoolPeers).toBe('function');
  });
});
