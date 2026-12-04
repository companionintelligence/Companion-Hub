import { Injectable } from '@nestjs/common';
import { ConfigurationService } from '@/core/config/configuration.service';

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
 * none (the setup wizard drops a failed download that way) is not a pick. Held in memory: a Hub
 * restart forgets it.
 */
@Injectable()
export class KeptChatModelsService {
  /** The chosen chat model (catalog id) whose failed download the kept models stand in for. */
  private choice: string | null = null;
  /** App slug to the engine id it keeps. */
  private readonly models = new Map<string, string>();

  constructor(private readonly configuration: ConfigurationService) {}

  /** `appSlug` keeps `engineId` because the download of `choice`, the chosen chat model, failed. */
  keep(appSlug: string, engineId: string, choice: string): void {
    if (this.choice !== choice) {
      this.models.clear();
      this.choice = choice;
    }
    this.models.set(appSlug, engineId);
  }

  /** The chat model `appSlug` keeps instead of a fallback, or null. */
  keptFor(appSlug: string): { engineId: string; choice: string } | null {
    if (this.choice === null) return null;
    const preferred = this.configuration.getInferencePreferences().preferredModel;
    if (preferred && preferred !== this.choice) {
      this.forget();
      return null;
    }
    const engineId = this.models.get(appSlug);
    return engineId ? { engineId, choice: this.choice } : null;
  }

  /** Every app takes what the Hub hands out again. */
  forget(): void {
    this.models.clear();
    this.choice = null;
  }
}
