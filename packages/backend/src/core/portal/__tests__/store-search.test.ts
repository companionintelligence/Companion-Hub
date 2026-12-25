import { describe, expect, it } from 'vitest';
import {
  alternativeSlugsMatchingSearch,
  parseAlternativesCatalog,
  parseReplaces,
  searchAliasTextByAppId,
  textMatchesSearch,
  withSupportedArchitectures,
} from '../store-search';

const raw = {
  data: [
    {
      proprietary: [{ name: 'Google Drive' }, { name: 'Dropbox' }],
      alternatives: [
        { name: 'Nextcloud', appSlug: 'nextcloud' },
        { name: 'Seafile', appSlug: 'seafile' },
      ],
    },
  ],
};

describe('store-search', () => {
  it('parses portal alternatives and maps google drive to nextcloud', () => {
    const catalog = parseAlternativesCatalog(raw);
    expect(alternativeSlugsMatchingSearch(catalog, 'google drive')).toEqual(['nextcloud', 'seafile']);
    expect(textMatchesSearch('Google Drive', 'google drive')).toBe(true);
  });

  it('parses per-app replaces metadata', () => {
    expect(parseReplaces(['Google Drive', 'Dropbox', '', 1])).toEqual(['Google Drive', 'Dropbox']);
  });

  it('indexes proprietary names as aliases for MiniSearch', () => {
    const aliases = searchAliasTextByAppId(parseAlternativesCatalog(raw));
    expect(aliases.get('nextcloud')).toContain('Google Drive');
    expect(aliases.get('nextcloud')).toContain('Dropbox');
  });

  it('adds the processors of each store app to the alternatives, and changes nothing else', () => {
    const catalog = [{ id: 'comfyui', supported_architectures: ['amd64'] }, { id: 'fooocus', supported_architectures: ['amd64'] }, { id: 'quiet' }];
    const proprietary = [{ name: 'Midjourney', icon: 'https://cdn.example.com/m.png', url: null }];

    expect(
      withSupportedArchitectures(
        {
          ai: [
            {
              proprietary,
              alternatives: [
                { name: 'ComfyUI', url: 'https://comfy.org', appSlug: 'comfyui', inStore: true },
                { name: 'Fooocus', appSlug: 'fooocus', supported_architectures: ['amd64', 'arm64'] },
                { name: 'Quiet', appSlug: 'quiet' },
                { name: 'Unlisted', appSlug: 'unlisted' },
                { name: 'Not in the store' },
              ],
            },
          ],
        },
        catalog,
      ),
    ).toEqual({
      ai: [
        {
          proprietary,
          alternatives: [
            { name: 'ComfyUI', url: 'https://comfy.org', appSlug: 'comfyui', inStore: true, supported_architectures: ['amd64'] },
            // Portal's own word on it stays.
            { name: 'Fooocus', appSlug: 'fooocus', supported_architectures: ['amd64', 'arm64'] },
            { name: 'Quiet', appSlug: 'quiet' },
            { name: 'Unlisted', appSlug: 'unlisted' },
            { name: 'Not in the store' },
          ],
        },
      ],
    });
  });
});
