/**
 * Whatever can tell the Portal check-in how busy this Hub's host is: its CPU, its storage and its
 * GPU, so Portal's Home can draw a small meter for each beside the device's health.
 *
 * `HostResourcesService` is the only implementation and lives in `InferenceModule`, which holds the
 * GPU's profile and the memory its models use, and reaches `RegistrationModule` through
 * `SystemModule`. The check-in resolves this token through `ModuleRef` with `strict: false`, as it
 * does `HOST_OS_READER`, instead of importing its way back up that chain.
 *
 * A leaf helper with no imports, so naming the token loads nothing.
 */
export const HOST_RESOURCES_READER = 'HOST_RESOURCES_READER';

/**
 * One reading of the host, in the Hub's own words. Every part is optional, and absent means it could
 * not be read this time, never that it is empty.
 */
export interface HostResources {
  /** How busy the CPU is, 0-100, across `cores` cores, the figure the Hub's own dashboard shows. */
  cpu?: { loadPercent: number; cores: number; model: string };
  /** The host's disk where the Hub keeps its data, in GB. */
  storage?: { usedGb: number; totalGb: number };
  /**
   * The GPU and the memory models hold on it, in MB. `null` IS AN ANSWER: the Hub found no GPU. An
   * absent `gpu` is no answer. `memoryTotalMb` or `memoryUsedMb` is `null` when it cannot be measured.
   * On a unified-memory GPU (Apple silicon, an AMD APU) the memory is the system's own, shared.
   */
  gpu?: { name: string; memoryTotalMb: number | null; memoryUsedMb: number | null; unifiedMemory: boolean } | null;
}

export interface HostResourcesReader {
  /**
   * Measures the host now. Each part fails alone: a GPU that cannot be read still leaves the CPU and
   * storage figures. The check-in waits for this a short while and then goes without it, because
   * Portal keeps nothing it was not told and a missed reading costs one check-in's meters.
   */
  readHostResources(): Promise<HostResources>;
}
