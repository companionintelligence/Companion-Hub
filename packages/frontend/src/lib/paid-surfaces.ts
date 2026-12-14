/**
 * Paid surfaces: add-ons (custom domains, public addresses), paid catalogue apps and their price
 * labels, and the buy and upgrade links that sell them. The iOS build hides them, since Apple's
 * guideline 3.1.1 bars steering users to purchases made outside in-app purchase. Only the iOS build
 * sets VITE_HUB_HIDE_PAID_SURFACES=true (see .github/workflows/mobile-build.yml). Web, desktop and
 * Android leave it unset and keep every surface.
 */

/** Whether this build shows the paid surfaces. Read on each call, so tests can stub the flag. */
export function paidSurfacesVisible(): boolean {
  return import.meta.env.VITE_HUB_HIDE_PAID_SURFACES !== 'true';
}

/**
 * Copy that sells or upsells, mapped to the same fact without the sale. A key not listed here is
 * shown as it is in every build.
 */
const PAID_HIDDEN_COPY_KEYS = new Map<string, string>([
  ['APP_ERROR_PUBLIC_DNS_QUOTA_EXCEEDED', 'APP_ERROR_PUBLIC_DNS_QUOTA_EXCEEDED_PAID_HIDDEN'],
  ['APP_ACTION_ERROR_PUBLIC_ADDRESS_QUOTA_EXCEEDED', 'APP_ACTION_ERROR_PUBLIC_ADDRESS_QUOTA_EXCEEDED_PAID_HIDDEN'],
  ['APP_INSTALL_PORTAL_DOWNLOAD_PAYMENT_REQUIRED', 'APP_INSTALL_PORTAL_DOWNLOAD_UNAVAILABLE_PAID_HIDDEN'],
  ['APP_INSTALL_PORTAL_DOWNLOAD_ASK_ADMIN', 'APP_INSTALL_PORTAL_DOWNLOAD_UNAVAILABLE_PAID_HIDDEN'],
]);

/** The translation key to show for `key`: its copy without the sale where paid surfaces are hidden. */
export function visibleCopyKey(key: string): string {
  return paidSurfacesVisible() ? key : (PAID_HIDDEN_COPY_KEYS.get(key) ?? key);
}
