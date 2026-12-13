import { describe, expect, it } from 'vitest';
import type { CuratedModel, HardwareProfile, HardwareTier, HostPlatform, InferenceBackendType } from '@ci-hub/common/types';
import { chooseAutoModel, rankAutoModelOffers, type PoolModelOffer } from '@/modules/hub-pool/pool-auto-model';
import { LoggerService } from '@/core/logger/logger.service';
import { mock } from 'vitest-mock-extended';
import { selectPoolChatModel, LOCAL_POOL_NODE, type PoolInventory } from '../app-model-handout';
import { CURATED_MODELS } from '../catalog/curated-models';
import { isRefusalAblated } from '../catalog/refusal-ablated';
import { ModelRegistryService } from '../model-registry.service';
import { pickUtilityModel } from '../utility-handout';

/**
 * The refusal-ablated build (`qwen4-35b-uncensored-mtp-mlx`, a third-party "uncensored" edit) must never be chosen for anyone who did not name
 * it: not by a tier default, a recommendation, the vision default, the `auto` alias, an app's default model, or a utility model. These tests
 * fail if any of those ever picks it.
 *
 * Each is run twice. Once on the real row, and once on a CLONE built to win every ranking rule there is (the best Artificial Analysis score,
 * a curator's preference, the MTP head, a vision flag), which is what the row would look like if somebody scored or preferred it by mistake.
 * The guard is the flag on the row, not the row's modest numbers, so the clone is held out as firmly as the real one.
 */
const GB = 1024;
const real = CURATED_MODELS.find((m) => m.id === 'qwen4-35b-uncensored-mtp-mlx') as CuratedModel;

/** The real row with every advantage a ranking can give it, and the pool-visible name `auto` would read. */
function adversarialClone(): CuratedModel {
  return {
    ...real,
    id: 'adversarial-ablated-clone',
    backendModelId: 'test-owner/Adversarial-Ablated-Clone',
    metadata: { ...real.metadata, intelligenceIndex: 999, preferredDefault: true },
    runtime: { ...real.runtime, speculativeDecoding: 'mtp' },
  };
}

const profile = (o: {
  vendor: HardwareProfile['gpu']['vendor'];
  vramGb: number;
  ramGb: number;
  unified?: boolean;
  arm?: boolean;
  platform: HostPlatform;
}): HardwareProfile => {
  const tier: HardwareTier = (o.unified ? o.ramGb : o.vramGb) >= 16 ? 'high' : 'medium';
  return {
    gpu: {
      available: o.vendor !== 'none',
      vendor: o.vendor,
      model: 'Test GPU',
      vramMb: o.vramGb * GB,
      unifiedMemory: o.unified ?? false,
      driverVersion: '1',
      runtimeAvailable: true,
    },
    npu: { available: false, model: '' },
    ram: { totalMb: o.ramGb * GB, availableMb: o.ramGb * GB },
    cpu: { arch: o.arm ? 'arm64' : 'x86_64', cores: 16, model: 'Test CPU' },
    effectiveInferenceMemoryMb: (o.unified ? o.ramGb : o.vramGb) * GB,
    tier,
    os: { platform: o.platform, name: o.platform, version: '' },
  };
};

/** Every kind of machine the recommender sizes, from a Mac mini to a datacenter box, on every engine. */
const MACHINES: Array<[string, HardwareProfile]> = [
  ...[8, 16, 24, 32, 48, 64, 96, 128, 192, 256, 512].map((ram): [string, HardwareProfile] => [
    `mac-${ram}GB`,
    profile({ vendor: 'apple', vramGb: ram, ramGb: ram, unified: true, arm: true, platform: 'darwin' }),
  ]),
  ...[8, 16, 24, 40, 48, 80, 192, 2048].flatMap(
    (vram): Array<[string, HardwareProfile]> => [
      [`nvidia-${vram}GB`, profile({ vendor: 'nvidia', vramGb: vram, ramGb: 256, platform: 'linux' })],
      [`amd-${vram}GB`, profile({ vendor: 'amd', vramGb: vram, ramGb: 256, platform: 'linux' })],
    ],
  ),
  ...[32, 64, 128].map((ram): [string, HardwareProfile] => [
    `apu-${ram}GB`,
    profile({ vendor: 'amd', vramGb: ram, ramGb: ram, unified: true, platform: 'linux' }),
  ]),
  ['cpu-256GB', profile({ vendor: 'none', vramGb: 0, ramGb: 256, platform: 'linux' })],
];

const TIERS: HardwareTier[] = ['cpu-only', 'low', 'medium', 'high'];
const BACKENDS: InferenceBackendType[] = ['ollama', 'lemonade', 'omlx', 'vllm'];

/** Runs `check` with `clone` added to the catalog, and takes it out again, so no other test sees it. */
function withClone(check: (clone: CuratedModel) => void): void {
  const clone = adversarialClone();
  CURATED_MODELS.push(clone);
  try {
    check(clone);
  } finally {
    CURATED_MODELS.splice(CURATED_MODELS.indexOf(clone), 1);
  }
}

const registry = () => new ModelRegistryService(mock<LoggerService>());

describe.each([
  ['the real row', () => real.id],
  ['an adversarial clone that wins every ranking rule', undefined],
])('a refusal-ablated build, as %s', (_name, realId) => {
  /** Runs `check` against the id under test: the real row's, or the clone's once it is in the catalog. */
  const run = (check: (id: string, clone: CuratedModel | undefined) => void) => {
    if (realId) check(realId(), undefined);
    else withClone((clone) => check(clone.id, clone));
  };

  it('is in no tier list, browse list or recommendation, on any machine, tier or engine', () => {
    run((id) => {
      const service = registry();
      for (const tier of TIERS) {
        expect(
          service.getModelsForTier(tier).map((m) => m.id),
          `tier ${tier}`,
        ).not.toContain(id);
      }
      for (const [label, hw] of MACHINES) {
        for (const tier of TIERS) {
          const available = service.getModelsForHardware(tier, hw, { includeRemoteHostBackends: true }).map((m) => m.id);
          expect(available, `${label} ${tier} available`).not.toContain(id);
          const recommended = service.getRecommendedModelsForHardware(tier, hw).map((m) => m.id);
          expect(recommended, `${label} ${tier} recommended`).not.toContain(id);
        }
      }
    });
  });

  it('is never any engine default, and never the vision default', () => {
    run((id) => {
      const service = registry();
      for (const [label, hw] of MACHINES) {
        const recs = service.getRecommendedModelsForHardware(hw.tier, hw).filter((m) => m.modality === 'llm');
        for (const backend of BACKENDS) {
          expect(recs.find((m) => m.backend === backend)?.id, `${label} ${backend} default`).not.toBe(id);
        }
        for (const backend of BACKENDS) {
          expect(service.getRecommendedVisionModel(hw.tier, backend, hw)?.id, `${label} ${backend} vision`).not.toBe(id);
        }
      }
      for (const tier of TIERS) {
        for (const backend of BACKENDS) expect(service.getRecommendedVisionModel(tier, backend)?.id).not.toBe(id);
      }
    });
  });

  it('is never the pool-wide `auto` model, though it is on a node and has tools', () => {
    run((_id, clone) => {
      const row = clone ?? real;
      const offers: PoolModelOffer[] = [
        { model: row.backendModelId, backends: ['omlx'], local: true, nodes: 9 },
        { model: 'plain-model:8b', backends: ['ollama'], local: false, nodes: 1 },
      ];
      const catalog = [...CURATED_MODELS.filter((m) => m.id !== real.id), row];
      expect(rankAutoModelOffers(offers, catalog).map((o) => o.model)).toEqual(['plain-model:8b']);
      expect(chooseAutoModel(offers, { catalog })?.model).toBe('plain-model:8b');
      // With nothing else in the pool, `auto` has no answer rather than this one.
      expect(chooseAutoModel([offers[0] as PoolModelOffer], { catalog })).toBeUndefined();
    });
  });

  it('is never the model an app is handed when none is chosen, but is handed to the app that names it', () => {
    run((id, clone) => {
      const row = clone ?? real;
      const catalog = [...CURATED_MODELS.filter((m) => m.id !== real.id), row];
      const onlyAblated: PoolInventory = { backends: [{ node: LOCAL_POOL_NODE, local: true, backend: 'omlx', models: [row.backendModelId] }] };
      const alsoPlain: PoolInventory = {
        backends: [
          { node: LOCAL_POOL_NODE, local: true, backend: 'omlx', models: [row.backendModelId] },
          { node: LOCAL_POOL_NODE, local: true, backend: 'ollama', models: ['qwen3-coder:30b'] },
        ],
      };
      const select = (inventory: PoolInventory, preferredId: string | null) =>
        selectPoolChatModel({ appSlug: 'ci-memory', inventory, catalog, preferredId, requirements: {} });

      // Served and the best on paper, and still not handed out; with nothing else served there is no answer.
      expect(select(onlyAblated, null)).toMatchObject({ engineId: null, source: 'none' });
      expect(select(alsoPlain, null)).toMatchObject({ engineId: 'qwen3-coder:30b', source: 'best-compliant' });
      expect(select(alsoPlain, null).model?.id).not.toBe(id);
      // Naming it is a choice, and is honoured.
      expect(select(onlyAblated, row.backendModelId)).toMatchObject({ engineId: row.backendModelId, source: 'preferred' });
    });
  });

  it('is never the utility model beside a bigger chat model, even installed and small enough to fit', () => {
    run((id, clone) => {
      const row = clone ?? real;
      const bigChat = {
        ...real,
        id: 'big-chat',
        backend: 'omlx',
        parameterScale: 400,
        requirements: { ...real.requirements, recommendedVramMb: 500_000 },
      } as CuratedModel;
      const picked = pickUtilityModel({ chat: bigChat, installed: [bigChat, row], profile: { effectiveInferenceMemoryMb: 1_000_000 } });
      expect(picked?.id).not.toBe(id);
      expect(picked?.id).toBe('big-chat');
    });
  });

  it('is offered to a pull that names it, and only there', () => {
    run((id) => {
      const service = registry();
      expect(service.getModelsForTier('high', { includeAblated: true }).map((m) => m.id)).toContain(id);
      expect(service.getModelsForTier('high', { includeAblated: false }).map((m) => m.id)).not.toContain(id);
      expect(service.getModelsForTier('high').map((m) => m.id)).not.toContain(id);
      // Below the tier its own flags allow, even a named pull is refused as it would be for any model that does not fit.
      expect(service.getModelsForTier('medium', { includeAblated: true }).map((m) => m.id)).not.toContain(id);
      expect(service.getCuratedModel(id)?.id).toBe(id);
    });
  });
});

describe('the flag the guards read', () => {
  it('is set on the real row and on nothing a person did not edit', () => {
    expect(isRefusalAblated(real)).toBe(true);
    expect(CURATED_MODELS.filter(isRefusalAblated).map((m) => m.id)).toEqual(['qwen4-35b-uncensored-mtp-mlx']);
    expect(isRefusalAblated(undefined)).toBe(false);
    expect(isRefusalAblated({ metadata: {} })).toBe(false);
  });

  // The guard of last resort: no later edit of the recommender can make it a default without this failing.
  it('keeps the real row out of every default on a wide sweep of machines, however the others rank', () => {
    const service = registry();
    let sweeps = 0;
    for (let ram = 8; ram <= 1024; ram += 8) {
      const hw = profile({ vendor: 'apple', vramGb: ram, ramGb: ram, unified: true, arm: true, platform: 'darwin' });
      for (const m of service.getRecommendedModelsForHardware(hw.tier, hw)) expect(m.id).not.toBe(real.id);
      sweeps += 1;
    }
    expect(sweeps).toBe(128);
  });
});
