/**
 * Whether an app runs on a Hub with this processor. True when the listing or the Hub does not say, as the install
 * itself then answers.
 */
export function isArchitectureSupported(supported: readonly string[] | undefined, hostArch: string | undefined): boolean {
  if (!hostArch || !supported?.length) return true;
  return supported.includes(hostArch);
}
