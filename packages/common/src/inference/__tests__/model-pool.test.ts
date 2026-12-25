import { describe, expect, it } from 'vitest';
import type { HardwareProfile } from '../../types/inference.js';
import { cardTooSmallForModels, type ModelHardware, modelPoolFor, sharedGraphicsLimitMb } from '../model-pool.js';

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

describe('sharedGraphicsLimitMb', () => {
  const sharing = (vramMb: number, cpu: string, gpu: Partial<HardwareProfile['gpu']> = {}): Pick<HardwareProfile, 'gpu' | 'cpu'> => ({
    gpu: {
      available: true,
      vendor: 'amd',
      model: 'AMD Radeon Graphics',
      vramMb,
      unifiedMemory: true,
      driverVersion: '',
      runtimeAvailable: true,
      ...gpu,
    },
    cpu: { arch: 'x86_64', cores: 16, model: cpu },
  });
  const RYZEN = 'AMD Ryzen 7 7840U w/ Radeon 780M Graphics';

  // Ollama leaves these graphics out and runs the model on the processor. Lemonade uses them.
  it('limits Lemonade and not Ollama on a Ryzen processor', () => {
    expect(sharedGraphicsLimitMb(sharing(16_092, RYZEN), 'ollama')).toBe(Number.POSITIVE_INFINITY);
    expect(sharedGraphicsLimitMb(sharing(16_092, RYZEN), 'lemonade')).toBe(16_092);
  });

  it.each([
    ['a Ryzen AI Max, by its processor', sharing(110_592, 'AMD RYZEN AI MAX+ 395 w/ Radeon 8060S')],
    ['a Ryzen AI Max, by its graphics', sharing(110_592, 'AMD Eng Sample', { model: 'Radeon 8060S' })],
    ['a Mac', sharing(110_592, 'Apple M4 Max', { vendor: 'apple', model: 'Apple M4 Max (Apple Silicon)' })],
  ])('limits every engine on %s', (_name, hardware) => {
    expect(sharedGraphicsLimitMb(hardware, 'ollama')).toBe(110_592);
    expect(sharedGraphicsLimitMb(hardware, 'lemonade')).toBe(110_592);
  });

  it.each([
    ['a driver that gives no figure', sharing(0, RYZEN)],
    ['a separate card', sharing(24_560, RYZEN, { unifiedMemory: false })],
    ['no graphics', sharing(16_092, RYZEN, { available: false })],
  ])('sets no limit with %s', (_name, hardware) => {
    expect(sharedGraphicsLimitMb(hardware, 'lemonade')).toBe(Number.POSITIVE_INFINITY);
  });
});
