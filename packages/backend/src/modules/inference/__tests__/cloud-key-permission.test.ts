import type { AppInfo } from '@ci-hub/common/schemas';
import type { CloudProviderConfig } from '@ci-hub/common/types';
import { afterEach, describe, expect, it } from 'vitest';
import { cloudKeyProvidersFor, cloudProvidersForApp } from '../cloud-key-permission';

const listing = (urn: string, cloud_ai_keys?: string[]) => ({ urn, hub_integration: { cloud_ai_keys } }) as unknown as AppInfo;

describe('cloudKeyProvidersFor', () => {
  it('is what an official listing names, and nothing when it names none', () => {
    expect(cloudKeyProvidersFor(listing('ci-openclaw:ci-marketplace', ['openai', 'github-copilot']))).toEqual(['openai', 'github-copilot']);
    expect(cloudKeyProvidersFor(listing('open-webui:ci-marketplace'))).toEqual([]);
    expect(cloudKeyProvidersFor({ urn: 'open-webui:ci-marketplace' } as unknown as AppInfo)).toEqual([]);
  });

  it.each(['ci-openclaw:someone-else', 'ci-openclaw:_user', 'chat_example:ci-marketplace', ''])(
    'is nothing for %s, whatever its listing says',
    (urn) => {
      expect(cloudKeyProvidersFor(listing(urn, ['openai', 'anthropic']))).toEqual([]);
    },
  );

  it('passes over a provider this Hub does not know', () => {
    expect(cloudKeyProvidersFor(listing('ci-openclaw:ci-marketplace', ['mistral', 'constructor', 'google']))).toEqual(['google']);
  });
});

describe('cloudProvidersForApp', () => {
  const saved = [
    { provider: 'openai', apiKey: 'sk-oai', enabled: true, defaultModel: '' },
    { provider: 'google', apiKey: 'g-key', enabled: true, defaultModel: '' },
  ] as CloudProviderConfig[];
  const cloudFallback = { getEnabledProviders: () => saved };

  afterEach(() => {
    delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
  });

  it('is the saved providers the app may have, only while the cloud switch is on', () => {
    expect(cloudProvidersForApp(cloudFallback, ['google', 'anthropic'])).toEqual([]);
    process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
    expect(cloudProvidersForApp(cloudFallback, ['google', 'anthropic'])).toEqual([saved[1]]);
    expect(cloudProvidersForApp(cloudFallback, [])).toEqual([]);
  });
});
