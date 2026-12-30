import type { AppInfo } from '@ci-hub/common/schemas';
import type { CloudProviderConfig, CloudProviderType } from '@ci-hub/common/types';
import { isOfficialStoreApp } from '@/modules/apps/official-store.predicate';
import { type CloudFallbackService, isCloudFallbackAllowed } from './cloud-fallback.service';
import { CLOUD_PROVIDER_ENV } from './cloud-provider-env';

function isCloudProviderType(name: string): name is CloudProviderType {
  return Object.hasOwn(CLOUD_PROVIDER_ENV, name);
}

/**
 * The cloud providers whose keys an installed app may be given: those its listing names in
 * `hub_integration.cloud_ai_keys`, when it came from the official store.
 *
 * ⚠ BOTH HALVES. These are the operator's own provider keys, which spend the operator's money
 * wherever they end up. Any store can write the field, so the store the Hub recorded at install
 * decides whether it counts. And a category of `ai` is no request: every such app used to be given
 * all four keys, whether or not it could use one.
 */
export function cloudKeyProvidersFor(info: Pick<AppInfo, 'urn' | 'hub_integration'>): CloudProviderType[] {
  if (!isOfficialStoreApp(info)) {
    return [];
  }
  return (info.hub_integration?.cloud_ai_keys ?? []).filter(isCloudProviderType);
}

/**
 * The providers, keys included, that go to an app allowed `permitted`: none while the Hub's cloud
 * switch is off. Every place that hands an app a cloud key takes its providers from here.
 */
export function cloudProvidersForApp(
  cloudFallback: Pick<CloudFallbackService, 'getEnabledProviders'>,
  permitted: readonly CloudProviderType[],
): CloudProviderConfig[] {
  if (permitted.length === 0 || !isCloudFallbackAllowed()) {
    return [];
  }
  return cloudFallback.getEnabledProviders().filter(({ provider }) => permitted.includes(provider));
}
