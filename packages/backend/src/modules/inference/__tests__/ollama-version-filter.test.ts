import axios from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { HardwareProfile } from '@ci-hub/common/types';
import type { LoggerService } from '@/core/logger/logger.service';
import { OllamaBackend, ollamaVersionAtLeast } from '../backends/ollama.backend';
import { CURATED_MODELS } from '../catalog/curated-models';
import { ModelRegistryService } from '../model-registry.service';

vi.mock('axios');

const GEMMA4_ROWS = ['gemma4-e2b', 'gemma4-e4b', 'gemma4-12b', 'gemma4-26b', 'gemma4-26b-mtp', 'gemma4-31b'];

/** The Windows laptop the Gemma 4 download failed on: RTX 3080 Laptop, 8 GB. */
const laptop: HardwareProfile = {
  gpu: {
    available: true,
    vendor: 'nvidia',
    model: 'RTX 3080 Laptop',
    vramMb: 8192,
    unifiedMemory: false,
    driverVersion: '1',
    runtimeAvailable: true,
  },
  npu: { available: false, model: '' },
  ram: { totalMb: 32_768, availableMb: 24_000 },
  cpu: { arch: 'x86_64', cores: 16, model: 'x' },
  effectiveInferenceMemoryMb: 8192,
  tier: 'low',
  os: { platform: 'win32', name: 'windows', version: '' },
};

/** A registry wired to a real Ollama backend whose health probe read `version` and listed `onDisk`. */
async function registryAgainstOllama(version: string, onDisk: string[] = []) {
  (axios.get as any) = vi.fn().mockImplementation(async (url: string) => {
    if (url.endsWith('/api/version')) return { data: { version } };
    if (url.endsWith('/api/tags')) return { data: { models: onDisk.map((name) => ({ name })) } };
    return { data: {} };
  });
  const ollama = new OllamaBackend(mock<LoggerService>());
  await ollama.healthCheck();
  return { registry: new ModelRegistryService(mock<LoggerService>(), undefined, ollama), ollama };
}

const offeredIds = (registry: ModelRegistryService) => new Set(registry.getModelsForTier('high').map((m) => m.id));

describe('Ollama catalog rows against an Ollama too old to download them', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hides the Gemma 4 rows from Ollama 0.30.8 but offers them to 0.30.9', async () => {
    const old = offeredIds((await registryAgainstOllama('0.30.8')).registry);
    const current = offeredIds((await registryAgainstOllama('0.30.9')).registry);

    for (const id of GEMMA4_ROWS) {
      expect(old.has(id), `${id} on 0.30.8`).toBe(false);
      expect(current.has(id), `${id} on 0.30.9`).toBe(true);
    }
    // Every row that needs more than 0.30.8 is gone. Nothing else is.
    const needsNewer = CURATED_MODELS.filter(
      (m) => m.requirements.minEngineVersion && !ollamaVersionAtLeast('0.30.8', m.requirements.minEngineVersion),
    );
    const hidden = CURATED_MODELS.filter((m) => m.tiers.high !== 'not-recommended' && m.backend === 'ollama' && !old.has(m.id));
    expect(hidden.map((m) => m.id).sort()).toEqual(
      needsNewer
        .filter((m) => m.tiers.high !== 'not-recommended')
        .map((m) => m.id)
        .sort(),
    );
    // Other engines' rows are not Ollama's to hide: Lemonade's Gemma 4 has no such limit.
    expect(old.has('gemma4-e2b-lemonade')).toBe(true);
  });

  it('offers the newest local builds only once the serving Ollama can pull each one', async () => {
    const boundaries = [
      ['0.40.22', ['nemotron-3-5-bolt-e2b']],
      ['0.40.24', ['molmoweb2-2b', 'molmoweb2-4b', 'molmoweb2-9b', 'molmoweb2-27b']],
      ['0.40.25', ['muse-glimmer-1-5-30b', 'mistral-5-flash-422b', 'mistral-5-nano-95b']],
    ] as const;
    for (const version of ['0.40.19', '0.40.21', '0.40.22', '0.40.23', '0.40.24', '0.40.25']) {
      const ids = offeredIds((await registryAgainstOllama(version)).registry);
      expect(ids.has('inkling-2-mini-26b'), version).toBe(true);
      for (const [min, models] of boundaries) {
        for (const id of models) {
          expect(ids.has(id), `${id} on ${version}`).toBe(ollamaVersionAtLeast(version, min));
        }
      }
    }
  });

  it('recommends no Gemma 4 to the laptop on 0.30.8, where 0.30.9 recommends it', async () => {
    const recommended = async (version: string) =>
      (await registryAgainstOllama(version)).registry
        .getRecommendedModelsForHardware(laptop.tier, laptop)
        .filter((m) => m.backend === 'ollama')
        .map((m) => m.id);

    expect((await recommended('0.30.9')).some((id) => GEMMA4_ROWS.includes(id))).toBe(true);
    const onOld = await recommended('0.30.8');
    expect(onOld.length).toBeGreaterThan(0);
    expect(onOld.filter((id) => GEMMA4_ROWS.includes(id))).toEqual([]);
  });

  it('keeps offering a model the old Ollama already has on disk', async () => {
    const { registry, ollama } = await registryAgainstOllama('0.30.8', ['gemma4:e4b']);

    expect(ollama.offersModel('gemma4:e4b')).toBe(true);
    expect(offeredIds(registry).has('gemma4-e4b')).toBe(true);
    expect(offeredIds(registry).has('gemma4-e2b')).toBe(false);
  });

  // The Hub counts a quantized pull as the catalog row installed (`isCatalogModelInstalled`).
  it('keeps offering a model the old Ollama has under a quantized tag the Hub counts as installed', async () => {
    const { registry, ollama } = await registryAgainstOllama('0.29.0', ['gemma3:4b-it-qat']);

    expect(ollama.offersModel('gemma3:4b')).toBe(true);
    expect(offeredIds(registry).has('gemma3-4b')).toBe(true);
    expect(offeredIds(registry).has('gemma3-12b')).toBe(false);
  });

  it('filters nothing for a build from source, which reports 0.0.0', async () => {
    const { registry, ollama } = await registryAgainstOllama('0.0.0');

    expect(ollama.offersModel('gemma4:e2b')).toBeNull();
    expect(offeredIds(registry).has('gemma4-e2b')).toBe(true);
  });

  it('reads the version again before refusing a pull, so an Ollama updated within the minute downloads', async () => {
    const { ollama } = await registryAgainstOllama('0.30.8');
    (axios.get as any).mockImplementation(async (url: string) =>
      url.endsWith('/api/version') ? { data: { version: '0.30.9' } } : { data: { models: [] } },
    );
    (axios.post as any) = vi.fn().mockRejectedValue(new Error('sent to Ollama'));

    await expect(ollama.pullModel('gemma4:e2b')).rejects.toThrow('sent to Ollama');
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(ollama.serverVersion()).toBe('0.30.9');
  });

  it('filters nothing until the version has been read', () => {
    const ollama = new OllamaBackend(mock<LoggerService>());
    const registry = new ModelRegistryService(mock<LoggerService>(), undefined, ollama);

    expect(ollama.serverVersion()).toBeNull();
    expect(ollama.offersModel('gemma4:e2b')).toBeNull();
    expect(offeredIds(registry).has('gemma4-e2b')).toBe(true);
  });

  it('reads the version again once a minute, not on every health probe', async () => {
    vi.useFakeTimers();
    try {
      const { ollama } = await registryAgainstOllama('0.30.8');
      const versionReads = () => ((axios.get as any).mock.calls as [string][]).filter(([url]) => url.endsWith('/api/version')).length;
      expect(versionReads()).toBe(1);

      await ollama.healthCheck();
      expect(versionReads()).toBe(1);

      // Ollama was updated while the Hub ran.
      (axios.get as any).mockImplementation(async (url: string) =>
        url.endsWith('/api/version') ? { data: { version: '0.40.21' } } : { data: { models: [] } },
      );
      vi.advanceTimersByTime(61_000);
      await ollama.healthCheck();
      expect(versionReads()).toBe(2);
      expect(ollama.serverVersion()).toBe('0.40.21');
      expect(ollama.offersModel('gemma4:e2b')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses the download itself before Ollama's registry does, naming both versions", async () => {
    const { ollama } = await registryAgainstOllama('0.30.8');
    (axios.post as any) = vi.fn();

    await expect(ollama.pullModel('gemma4:e2b')).rejects.toThrow(
      'Ollama 0.30.8 is too old to download gemma4:e2b, which needs Ollama 0.30.9 or newer. Update Ollama, or choose another model.',
    );
    expect(axios.post).not.toHaveBeenCalled();
    // The health probe's read, then one of its own before refusing.
    expect(((axios.get as any).mock.calls as [string][]).filter(([url]) => url.endsWith('/api/version'))).toHaveLength(2);
  });

  // Ollama's own check (`checkPullRequires` in its server/images.go) since ollama/ollama#18790, in Ollama 0.40.0.
  it('compares release numbers as Ollama does, a pre-release counted as its release', () => {
    expect(ollamaVersionAtLeast('0.30.9', '0.30.9')).toBe(true);
    expect(ollamaVersionAtLeast('0.30.10', '0.30.9')).toBe(true);
    expect(ollamaVersionAtLeast('0.31.0', '0.30.9')).toBe(true);
    expect(ollamaVersionAtLeast('v0.40.21', '0.40.21')).toBe(true);
    expect(ollamaVersionAtLeast('0.30.8', '0.30.9')).toBe(false);
    expect(ollamaVersionAtLeast('0.4.0', '0.30.9')).toBe(false);
    expect(ollamaVersionAtLeast('0.30.9-rc1', '0.30.9')).toBe(true);
    expect(ollamaVersionAtLeast('0.40.0-rc0-1-g75b9527', '0.40.0')).toBe(true);
    expect(ollamaVersionAtLeast('0.30.10-rc0', '0.30.9')).toBe(true);
    expect(ollamaVersionAtLeast('0.30.8-rc5', '0.30.9')).toBe(false);
    expect(ollamaVersionAtLeast('0.40.0-rc0', '0.40.1')).toBe(false);
  });

  // A fork built without the upstream tags reports a commit hash. Nothing is hidden on a guess.
  it('counts a version without release numbers as new enough', () => {
    expect(ollamaVersionAtLeast('8c9fb8e', '0.30.9')).toBe(true);
    expect(ollamaVersionAtLeast('c0a37d6', '0.30.9')).toBe(true);
  });
});
