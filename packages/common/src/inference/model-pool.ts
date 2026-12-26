import type { HardwareProfile, InferenceBackendType } from '../types/inference.js';

/** What of a {@link HardwareProfile} says where its models go. */
export type ModelHardware = {
  gpu: Pick<HardwareProfile['gpu'], 'available' | 'vendor' | 'unifiedMemory' | 'vramMb' | 'poolVramMb'>;
  ram: Pick<HardwareProfile['ram'], 'totalMb'>;
};

/**
 * systeminformation can return the PCIe BAR/framebuffer size (e.g. 32 MB) instead of actual GDDR VRAM when GPU
 * device passthrough is unavailable inside a container. Any reading below this is unreliable for a discrete GPU.
 */
export const MIN_PLAUSIBLE_DISCRETE_VRAM_MB = 512;
/**
 * A tier rung is a card size. A driver keeps a few MB of the card for itself: nvidia-smi says 8188 MiB for an 8 GB
 * RTX A1000 and 24564 for a 24 GB RTX 4090. A card this close under a rung is on it. Card sizes sit gigabytes
 * apart, so no smaller card is lifted by it.
 */
export const VRAM_TIER_SLACK_MB = 256;
/**
 * A computer sold with 16 GB usually reports a little under 16,384 MB, because the firmware and the graphics chip
 * keep some of it. An ordinary Intel laptop says about 16,077, so from 15 GB up it counts as 16 GB.
 */
export const SIXTEEN_GB_COMPUTER_MIN_RAM_MB = 15 * 1024;

/**
 * Whether models run on this computer's graphics card (`vram`) or in its ordinary memory (`ram`). The suggestions,
 * the window apps are handed, and the download and load checks all size a model against the answer.
 *
 * Ordinary memory is the answer without a card, on unified memory, beside a card too small for a useful model
 * ({@link cardTooSmallForModels}), and for a card whose size is unknown ({@link discreteVramUnknown}).
 */
export function modelPoolFor(hardware: ModelHardware): 'vram' | 'ram' {
  const { gpu } = hardware;
  return gpu.unifiedMemory || !gpu.available || discreteVramUnknown(hardware) || cardTooSmallForModels(hardware) ? 'ram' : 'vram';
}

/**
 * The smallest card models are sized against in a computer with 16 GB of memory or more, by vendor. A vendor that isn't
 * listed has no smallest.
 *
 * - NVIDIA: what fits a smaller card is far weaker than what fits the memory. A 2 GB card started a laptop on DeepSeek R1
 *   1.5B, and the same laptop without the card starts on Qwen3.5 4B. A 4 GB card holds a 4B model itself and runs it
 *   faster, so its models stay on the card.
 * - Intel: the suggestions never count an Intel card, so beside 32 GB of memory they name Gemma 4 12B. A 4 GB Arc has no
 *   room for it, and the Hub refused to download it. From 8 GB up it downloads everything it suggests.
 */
const SMALLEST_CARD_FOR_MODELS_MB: Partial<Record<ModelHardware['gpu']['vendor'], number>> = { nvidia: 4096, intel: 8192 };

/**
 * A card too small for models ({@link SMALLEST_CARD_FOR_MODELS_MB}) in a computer with 16 GB of memory or more.
 *
 * Ollama still puts what it can of each model on the small card. It does so whether or not Docker can use the card,
 * because it runs on the computer itself and reaches the card through the driver. So Docker is not asked here.
 */
export function cardTooSmallForModels({ gpu, ram }: ModelHardware): boolean {
  const vramMb = gpu.poolVramMb ?? gpu.vramMb;
  const smallestMb = SMALLEST_CARD_FOR_MODELS_MB[gpu.vendor];
  return (
    gpu.available &&
    smallestMb !== undefined &&
    !gpu.unifiedMemory &&
    vramMb >= MIN_PLAUSIBLE_DISCRETE_VRAM_MB &&
    vramMb < smallestMb - VRAM_TIER_SLACK_MB &&
    ram.totalMb >= SIXTEEN_GB_COMPUTER_MIN_RAM_MB
  );
}

/**
 * A discrete card the Hub found but could not size: no nvidia-smi figure in the container and no host probe
 * (`nvidia.json`), which a missing driver, a driver update without a reboot, or any nvidia-smi failure leaves missing.
 * Budgeted on its 0 MB it refused every load ("needs 1348 MB but only 0 MB is free") and every download, while Ollama,
 * which places what the card cannot take in RAM, could have served the model. The AI tab says "VRAM Unknown", and pins
 * are refused.
 */
export function discreteVramUnknown({ gpu }: Pick<ModelHardware, 'gpu'>): boolean {
  return gpu.available && !gpu.unifiedMemory && !(gpu.vramMb > 0) && !((gpu.poolVramMb ?? 0) > 0);
}

/**
 * A Ryzen AI Max, by the name of its processor or of its graphics (Radeon 8060S). Its graphics (gfx1151) are the only ones
 * in an AMD processor that Ollama uses unless OLLAMA_IGPU_ENABLE is set. With any other it runs models on the processor, in
 * ordinary memory.
 */
export function isRyzenAiMax({ gpu, cpu }: { gpu: { model: string }; cpu: { model: string } }): boolean {
  return /ryzen ai max/i.test(cpu.model) || /radeon 80\d0s/i.test(gpu.model);
}

/**
 * The most an engine's models can take where the graphics share the computer's memory, in MB: what the graphics can
 * address (`vramMb`), which on an AMD APU is the driver's carve-out plus GTT. No limit without such graphics or without a
 * figure.
 *
 * Nor for Ollama where it leaves the graphics out ({@link isRyzenAiMax}). Their figure is half of the memory, or 3 GB up to
 * Linux 5.15, and by it the Hub refused to load models it had suggested itself.
 */
export function sharedGraphicsLimitMb(hardware: Pick<HardwareProfile, 'gpu' | 'cpu'>, engine: InferenceBackendType): number {
  const { gpu } = hardware;
  const leftOut = engine === 'ollama' && gpu.vendor === 'amd' && !isRyzenAiMax(hardware);
  return gpu.available && gpu.unifiedMemory && gpu.vramMb > 0 && !leftOut ? gpu.vramMb : Number.POSITIVE_INFINITY;
}
