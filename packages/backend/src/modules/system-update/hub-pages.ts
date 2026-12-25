/**
 * The pages that are open on this Hub, as far as an update concerns them.
 *
 * A token and an interface, because the SSEService, which answers, brings the Docker module with it.
 */
export interface HubPages {
  /** Tell them that an update somebody asked for has begun, or that it is over and this Hub still runs. */
  announceUpdate(underWay: boolean): void;
}

export const HUB_PAGES = 'HUB_PAGES';
