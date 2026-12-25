import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AppOperationRegistry } from '../app-lifecycle/app-operation-registry';
import { SessionManager } from '../auth/session.manager';
import { HubPoolLoadService } from '../hub-pool/hub-pool-load.service';
import { ModelPullerService } from '../inference/model-puller.service';
import type { HubUse } from './hub-use';

/** How long after somebody last used the Hub, or an app through it, it counts as left alone. */
const LEFT_ALONE_AFTER_MS = 30 * 60 * 1000;

/**
 * {@link HubUse} from what passes through the Hub: its pages, apps that ask it who somebody is, and the model
 * requests and downloads it carries. An app opened at its own port shows here only while the Hub carries a model
 * request for it.
 *
 * Read through ModuleRef, so that the update module does not import most of the Hub.
 */
@Injectable()
export class HubUseService implements HubUse {
  constructor(private readonly moduleRef: ModuleRef) {}

  appOperationUnderWay(): boolean {
    return this.moduleRef.get(AppOperationRegistry, { strict: false }).anyUnderWay();
  }

  inUse(): boolean {
    const idleMs = this.moduleRef.get(SessionManager, { strict: false }).msSinceLastUse();
    return (
      (idleMs !== null && idleMs < LEFT_ALONE_AFTER_MS) ||
      this.moduleRef.get(HubPoolLoadService, { strict: false }).anyInFlight() ||
      this.moduleRef.get(ModelPullerService, { strict: false }).anyPullPending()
    );
  }
}
