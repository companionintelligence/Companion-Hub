import type { AppUrn } from '@ci-hub/common/types';
import { assertSafeOutboundUrl } from '@/common/helpers/ssrf-url';
import type { AppFilesManager } from '@/modules/apps/app-files-manager';
import { type AppServiceAddressLookup, mainServiceNameOf, serviceNamesOf } from '@/modules/apps/app-service-address';

/** The listing names a server the Hub won't connect to. Trying again gives the same answer. */
export class McpServerAddressRefusedError extends Error {}

/** Stands for `${APP_HOST}` while the URL is parsed. No service or real host can have this name. */
const MAIN_SERVICE_HOST = 'main-service.invalid';

/**
 * The address the Hub dials for the HTTP MCP server a listing names.
 *
 * - `${APP_HOST}`, or the name of one of the app's own services, is that service's container's address
 *   on the app's own network. ⚠ NEVER THE NAME: the bridge sends the app's token along, and the Hub is
 *   on every app's network, where another app could answer for it (see `mainServiceAddressOf`).
 * - Anything else must be a public `https` server, such as a vendor's hosted one. A listing chooses this
 *   URL, so it could otherwise point the Hub at another app, the Hub itself or the home network.
 *
 * Throws when the service is not running or the address is refused, so nothing is sent.
 */
export async function resolveMcpServerUrl(
  template: string,
  appUrn: AppUrn,
  appFilesManager: Pick<AppFilesManager, 'getDockerComposeJson'>,
  docker: AppServiceAddressLookup,
): Promise<string> {
  let url: URL;
  try {
    url = new URL(template.replace(/\$\{APP_PORT\}/g, '').replace(/\$\{APP_HOST\}/g, MAIN_SERVICE_HOST));
  } catch {
    throw new McpServerAddressRefusedError(`The MCP address in the listing of ${appUrn} is not a URL`);
  }

  const isMain = url.hostname === MAIN_SERVICE_HOST;
  const own = isMain
    ? await mainServiceNameOf(appFilesManager, appUrn)
    : // A URL's host is lowercase, whatever case the compose uses.
      (await serviceNamesOf(appFilesManager, appUrn)).find((service) => service.toLowerCase() === url.hostname);
  if (isMain || own) {
    const address = own ? await docker.getServiceAddressOnAppNetwork(appUrn, own) : null;
    if (!address) {
      throw new Error(`App ${appUrn} has no running ${isMain ? 'main service' : `service ${own}`} for its MCP server`);
    }
    url.hostname = address.includes(':') ? `[${address}]` : address;
    return url.href;
  }

  await assertPublicHttps(url, appUrn);
  return url.href;
}

async function assertPublicHttps(url: URL, appUrn: AppUrn): Promise<void> {
  try {
    await assertSafeOutboundUrl(url.href, { httpsOnly: true });
  } catch (err) {
    // A failed DNS lookup is an outage, not a refusal, so it is tried again.
    if (err instanceof Error && 'code' in err) throw err;
    throw new McpServerAddressRefusedError(
      `The Hub won't connect to ${url.host} for the MCP server of ${appUrn}. A listing can name one of the app's own services or a public https server`,
    );
  }
}
