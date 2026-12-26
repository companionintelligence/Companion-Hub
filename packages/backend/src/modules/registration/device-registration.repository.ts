import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '@/core/database/database.service';
import { deviceRegistration } from '@/core/database/drizzle/schema';
import { and, eq, type InferInsertModel } from 'drizzle-orm';
import type { DegradedReason, ProvisioningPhase } from './registration-state';

@Injectable()
export class DeviceRegistrationRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  async getDeviceRegistrationById(orgId: string) {
    const result = await this.databaseService.db.select().from(deviceRegistration).where(eq(deviceRegistration.id, orgId)).limit(1);

    return result[0] || null;
  }

  async createDeviceRegistration(data: {
    id: string;
    slug: string;
    name: string;
    hubSubdomain?: string | null;
    tunnelId: string | null;
    tunnelToken?: string | null;
    provisioningPhase?: ProvisioningPhase;
    degradedReasons?: string;
  }) {
    const result = await this.databaseService.db.insert(deviceRegistration).values(data).returning();

    return result[0];
  }

  async updateDeviceRegistration(orgId: string, data: Partial<InferInsertModel<typeof deviceRegistration>>) {
    const result = await this.databaseService.db
      .update(deviceRegistration)
      .set({ ...data, updatedAt: new Date().toISOString() })
      .where(eq(deviceRegistration.id, orgId))
      .returning();

    return result[0] || null;
  }

  async updateProvisioningState(orgId: string, phase: ProvisioningPhase, degradedReasons: DegradedReason[] = []) {
    return this.updateDeviceRegistration(orgId, {
      provisioningPhase: phase,
      degradedReasons: JSON.stringify(degradedReasons),
    });
  }

  /**
   * Replaces the apps' public addresses stored with a pairing by what `next` makes of them.
   *
   * The row stays locked meanwhile, so of two syncs that end together the second one starts from what the
   * first one stored. Nothing is stored once the pairing is gone or has another tunnel: the answer the
   * addresses come from was for the old one.
   */
  async updateServedHostnames(
    pairing: { id: string; tunnelId: string },
    next: (stored: Record<string, string> | null) => Record<string, string> | null,
  ): Promise<void> {
    const samePairing = and(eq(deviceRegistration.id, pairing.id), eq(deviceRegistration.tunnelId, pairing.tunnelId));

    await this.databaseService.db.transaction(async (tx) => {
      const [row] = await tx.select({ stored: deviceRegistration.servedHostnames }).from(deviceRegistration).where(samePairing).for('update');

      if (!row) {
        return;
      }

      const servedHostnames = next(row.stored);

      if (!isDeepStrictEqual(servedHostnames, row.stored)) {
        await tx.update(deviceRegistration).set({ servedHostnames }).where(samePairing);
      }
    });
  }

  async hasAnyDeviceRegistration(): Promise<boolean> {
    const result = await this.databaseService.db.select().from(deviceRegistration).limit(1);

    return result.length > 0;
  }

  async getFirstDeviceRegistration() {
    const result = await this.databaseService.db.select().from(deviceRegistration).limit(1);

    return result[0] || null;
  }

  async deleteDeviceRegistration(orgId: string) {
    await this.databaseService.db.delete(deviceRegistration).where(eq(deviceRegistration.id, orgId));
  }

  async deleteAll() {
    await this.databaseService.db.delete(deviceRegistration);
  }
}
