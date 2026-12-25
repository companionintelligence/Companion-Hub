/**
 * What a restart of the Hub would interrupt right now. An update takes the Hub away for about a minute, and
 * running apps can be started again after it, so the daily check asks here before it installs one.
 *
 * A token and an interface, because {@link HubUseService}, which answers, brings the model engines with it.
 */
export interface HubUse {
  /** An app is being installed, updated, backed up or restored. Cut off, that ends as a failed install or worse. */
  appOperationUnderWay(): boolean;
  /** Somebody used the Hub a moment ago, a model is answering, or one is being downloaded. */
  inUse(): boolean;
}

export const HUB_USE = 'HUB_USE';
