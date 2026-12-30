import type { AppInfo } from '@ci-hub/common/schemas';
import { isOfficialStoreApp } from '@/modules/apps/official-store.predicate';

/**
 * Whether an app may manage the models on this Hub, not only use them: it is then given the AI
 * engine's own address as its native Ollama host, where models can be downloaded, deleted, copied
 * and unloaded. Every other app gets this Hub's proxy, which only runs models.
 *
 * Both halves, as with the operator's cloud keys (`cloudKeyProvidersFor`): any store can write the
 * field, so the store the Hub recorded at install decides whether it counts.
 */
export function mayManageModels(info: Pick<AppInfo, 'urn' | 'hub_integration'>): boolean {
  return isOfficialStoreApp(info) && info.hub_integration?.manage_models === true;
}
