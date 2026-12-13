import type { CuratedModel } from '@ci-hub/common/types';

/**
 * Whether a row is a build somebody edited to remove the model's refusals (`metadata.provenance`). Such a row is in the
 * catalog so the Hub can size, track and download it when a person names it, and it is never chosen for anyone who named
 * nothing. Every place that picks a model on its own asks this first: the recommender, the vision default, `auto`, an app's
 * default model and a utility model. The tier lists behind the pickers leave it out as well
 * (`ModelRegistryService.getModelsForTier`).
 */
export function isRefusalAblated(model: Pick<CuratedModel, 'metadata'> | undefined): boolean {
  return model?.metadata?.provenance?.modification === 'refusal-ablated';
}
