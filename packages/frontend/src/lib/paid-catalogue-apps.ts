/**
 * Paid catalogue apps. Apple's guideline 3.1.1 bars steering users to purchases made outside in-app
 * purchase, so the iOS build leaves paid apps out of the catalogue: it alone sets
 * VITE_HUB_HIDE_PAID_SURFACES=true. Every other build lists them all.
 */

/** Whether this build leaves paid catalogue apps out. Read on each call, so tests can stub the flag. */
export function hidesPaidCatalogueApps(): boolean {
  return import.meta.env.VITE_HUB_HIDE_PAID_SURFACES === 'true';
}

/** A listing is paid when its price model is anything but free. One with no price model is not known to be paid. */
export function isPaidCatalogueApp(app: { priceModel?: string | null }): boolean {
  return typeof app.priceModel === 'string' && app.priceModel !== 'free';
}

/** The catalogue apps this build lists, without the paid ones where paid apps are hidden. */
export function listedCatalogueApps<T extends { priceModel?: string | null }>(apps: T[]): T[] {
  return hidesPaidCatalogueApps() ? apps.filter((app) => !isPaidCatalogueApp(app)) : apps;
}
