import fs from 'node:fs';
import path from 'node:path';
import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import { DATA_DIR } from '@/common/constants';
import { removeWithTemporary } from '@/common/helpers/file-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';

/**
 * Where {@link KeptChatModelsService} keeps its record, beside the model pins: in `state/` rather than
 * `settings.json`, which an older Hub build rewrites without the keys it does not know.
 */
export const KEPT_CHAT_MODELS_PATH = path.join(DATA_DIR, 'state', 'inference-kept-chat-models.json');

interface KeptChatModelsRecord {
  choice: string;
  models: Record<string, string>;
}

/**
 * The chat model each AI app keeps after the download of the chat model the person chose failed.
 *
 * While the chosen model downloads, `AiAppInferenceRefreshService` leaves an app on the model it has
 * instead of moving it to a fallback (#2662). When the download fails, the app would otherwise get
 * that fallback at the next regeneration: an automatic sweep, a landing of another chosen model, a
 * restart. The fallback is a model the person may have unticked, and one the app's first request
 * loads into memory. So the refresh records here the model each such app has, and both handout paths
 * (`InferenceEnvResolver` for `app.env`, `AppCredentialsService` for `bootstrap.env`) hand it out
 * in place of a fallback for as long as the engine serves it.
 *
 * It ends when the person picks another chat model, or when the chosen one lands after all. Saving
 * none (the setup wizard drops a failed download that way) is not a pick. It is written to
 * {@link KEPT_CHAT_MODELS_PATH}, so a Hub restart or update does not hand the fallback out again.
 */
@Injectable()
export class KeptChatModelsService implements OnModuleInit {
  /** The chosen chat model (catalog id) whose failed download the kept models stand in for. */
  private choice: string | null = null;
  /** App slug to the engine id it keeps. */
  private readonly models = new Map<string, string>();
  /** The read of the record at boot; every write waits for it, so the file is never replaced before it is read. */
  private restored: Promise<void> = Promise.resolve();
  /** Writes in the order they were asked for, each of the record as it stands when it is asked. */
  private written: Promise<void> = Promise.resolve();

  constructor(
    private readonly configuration: ConfigurationService,
    @Optional() private readonly logger?: LoggerService,
  ) {}

  onModuleInit(): Promise<void> {
    this.restored = this.restore();
    return this.restored;
  }

  /** `appSlug` keeps `engineId` because the download of `choice`, the chosen chat model, failed. */
  keep(appSlug: string, engineId: string, choice: string): void {
    if (this.choice !== choice) {
      this.models.clear();
      this.choice = choice;
    }
    this.models.set(appSlug, engineId);
    this.persist();
  }

  /** The chat model `appSlug` keeps instead of a fallback, or null. */
  keptFor(appSlug: string): { engineId: string; choice: string } | null {
    if (this.choice === null) return null;
    const preferred = this.configuration.getInferencePreferences().preferredModel;
    if (preferred && preferred !== this.choice) {
      void this.forget();
      return null;
    }
    const engineId = this.models.get(appSlug);
    return engineId ? { engineId, choice: this.choice } : null;
  }

  /** Every app takes what the Hub hands out again. Resolves once the record is gone from disk too. */
  forget(): Promise<void> {
    const had = this.choice !== null;
    this.models.clear();
    this.choice = null;
    if (had) this.persist();
    return this.written;
  }

  private async restore(): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.promises.readFile(KEPT_CHAT_MODELS_PATH, 'utf8'));
    } catch {
      return;
    }
    const record = parsed as Partial<KeptChatModelsRecord> | null;
    // A keep recorded while this read ran is newer than the file.
    if (this.choice !== null || typeof record?.choice !== 'string' || !record.choice || !record.models || typeof record.models !== 'object') {
      return;
    }
    const models = Object.entries(record.models).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0);
    if (models.length === 0) return;
    this.choice = record.choice;
    for (const [slug, engineId] of models) this.models.set(slug, engineId);
    this.logger?.info(`[KeptChatModels] Restored the chat model ${models.length} app(s) keep since ${record.choice} did not download`);
  }

  /** Queues a write of the record as it stands now, or its removal when it is empty. Never throws. */
  private persist(): void {
    const record: KeptChatModelsRecord | null = this.choice ? { choice: this.choice, models: Object.fromEntries(this.models) } : null;
    this.written = this.written
      .then(() => this.restored)
      .then(async () => {
        if (!record) {
          await removeWithTemporary(KEPT_CHAT_MODELS_PATH);
          return;
        }
        await fs.promises.mkdir(path.dirname(KEPT_CHAT_MODELS_PATH), { recursive: true });
        // Write-then-rename so a Hub killed mid-write leaves the previous file rather than a torn one.
        const temporary = `${KEPT_CHAT_MODELS_PATH}.tmp`;
        await fs.promises.writeFile(temporary, JSON.stringify(record), 'utf8');
        await fs.promises.rename(temporary, KEPT_CHAT_MODELS_PATH);
      })
      .catch((error: unknown) => {
        this.logger?.warn(`[KeptChatModels] Could not save the kept chat models: ${error instanceof Error ? error.message : String(error)}`);
      });
  }
}
