/**
 * An on/off environment value without the quotes and trailing comment it may still carry.
 *
 * Compose and dotenv drop both. The Hub's own env-file reader (`EnvUtils.envStringToMap`) keeps
 * them, so a process that did not get a variable from compose (restarted rather than recreated, or
 * run without it) can see a line uncommented from `.env.example` as `true      # leave the pool…`.
 *
 * Only for switches: a password or a URL may contain `#`.
 */
export function envSwitchValue(raw: string | undefined): string | undefined {
  return raw?.split('#')[0]?.replace(/["']/g, '').trim();
}
