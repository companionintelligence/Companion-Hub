import { describe, expect, it } from 'vitest';
import { cardTooSmallForModels, type ModelHardware, modelPoolFor } from '../model-pool.js';

const GB = 1024;
const computer = (gpu: Partial<ModelHardware['gpu']>, ramMb = 16 * GB): ModelHardware => ({
  gpu: { available: true, vendor: 'nvidia', unifiedMemory: false, vramMb: 0, ...gpu },
  ram: { totalMb: ramMb },
});

describe('modelPoolFor', () => {
  it.each([
    ['a 2 GB NVIDIA card in a 16 GB laptop, which says it has 16,077 MB', computer({ vramMb: 2 * GB }, 16_077)],
    ['a 3 GB NVIDIA card beside 32 GB', computer({ vramMb: 3 * GB }, 32 * GB)],
    ['a 4 GB Arc beside 32 GB', computer({ vendor: 'intel', vramMb: 4 * GB }, 32 * GB)],
    ['a card whose memory is unknown', computer({ vramMb: 0 })],
    ['graphics that share the memory', computer({ vendor: 'amd', unifiedMemory: true, vramMb: 2 * GB })],
    ['no card', computer({ available: false, vendor: 'none' })],
  ])('runs models in ordinary memory with %s', (_name, hardware) => {
    expect(modelPoolFor(hardware)).toBe('ram');
  });

  it.each([
    // nvidia-smi leaves out what the driver keeps, so a 4 GB card can say less than 4,096.
    ['a 4 GB NVIDIA card that says 3,911 MB', computer({ vramMb: 3_911 })],
    ['a 4 GB NVIDIA card beside 64 GB', computer({ vramMb: 4 * GB }, 64 * GB)],
    ['an 8 GB NVIDIA card', computer({ vramMb: 8 * GB })],
    ['two 2 GB NVIDIA cards that hold a model together', computer({ vramMb: 2 * GB, poolVramMb: 4 * GB })],
    ['a 2 GB NVIDIA card in an 8 GB computer', computer({ vramMb: 2 * GB }, 8 * GB)],
    ['a 2 GB AMD card', computer({ vendor: 'amd', vramMb: 2 * GB })],
    ['an 8 GB Arc', computer({ vendor: 'intel', vramMb: 8 * GB })],
    ['a 4 GB Arc in an 8 GB computer', computer({ vendor: 'intel', vramMb: 4 * GB }, 8 * GB)],
  ])('keeps models on %s', (_name, hardware) => {
    expect(modelPoolFor(hardware)).toBe('vram');
  });
});

describe('cardTooSmallForModels', () => {
  // A container without the driver can read the card's address window (256 MB) as its size.
  it('does not judge a card by a size no card has', () => {
    expect(cardTooSmallForModels(computer({ vramMb: 256 }))).toBe(false);
    expect(cardTooSmallForModels(computer({ vramMb: 512 }))).toBe(true);
  });
});
