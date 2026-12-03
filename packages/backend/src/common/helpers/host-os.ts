/**
 * Whatever can tell the Portal check-in which operating system this Hub's host runs.
 *
 * `HardwareInspectorService` is the only implementation and lives in `InferenceModule`, which
 * reaches `RegistrationModule` through `SystemModule`. The check-in therefore resolves this token
 * through `ModuleRef` with `strict: false`, the lazy-lookup shape `POOL_CONTAINER_SAMPLER` already
 * uses, instead of importing its way back up that chain.
 *
 * The token and the interface live in a leaf helper with no imports, so the registration service
 * names them without loading the inspector's module graph (systeminformation, `child_process`).
 */
export const HOST_OS_READER = 'HOST_OS_READER';

export interface HostOsReader {
  /**
   * The host's operating system, or `null` when this process has no answer that describes the host.
   *
   * Must never probe: it is read on every check-in, and an absent answer costs nothing because
   * Portal keeps what it has.
   */
  knownHostOs(): { platform: string; name: string; version: string } | null;
}
