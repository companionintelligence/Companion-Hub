import * as yaml from 'yaml';

/** The image a service of an app runs. `platform` is set only when the app or its user config asks for one. */
export interface ServiceImage {
  service: string;
  image: string;
  platform?: string;
}

/**
 * The images in `docker compose config` output: the app's compose as Compose will run it, with the user
 * config merged in, every `${...}` expanded and the services of inactive profiles left out.
 */
export function parseComposeConfigImages(configYaml: string): ServiceImage[] {
  const parsed = yaml.parse(configYaml) as { services?: Record<string, { image?: string; platform?: string }> } | null;
  if (!parsed?.services) {
    throw new Error('docker compose config lists no services');
  }
  return Object.entries(parsed.services).flatMap(([service, { image, platform }]) => (image ? [{ service, image, platform }] : []));
}

/** Names a platform can give an architecture besides Docker's own. */
const ARCHITECTURE_ALIASES: Record<string, string> = { x86_64: 'amd64', aarch64: 'arm64' };

/** Whether an image for `architecture`, as Docker names it, is one for a compose `platform` (`linux/amd64`, `linux/arm64/v8`). */
export function isForPlatform(architecture: string, platform: string): boolean {
  return platform.split('/').some((part) => (ARCHITECTURE_ALIASES[part] ?? part) === architecture);
}
