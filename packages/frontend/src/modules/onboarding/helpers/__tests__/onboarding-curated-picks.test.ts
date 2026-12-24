import { describe, expect, it } from 'vitest';
import { ONBOARDING_CURATED_PICKS, ONBOARDING_TOP_ALTERNATIVES } from '../onboarding-curated-picks';

describe('the apps setup suggests', () => {
  // The CI Marketplace pins Plane to the images its maker last pushed to `latest` on 10 October 2024. Later releases
  // went out under another tag, so a catalog refresh keeps the old build. Suggest it again once the store carries a
  // current one.
  it('leaves out Plane, whose store build dates from October 2024', () => {
    expect(ONBOARDING_TOP_ALTERNATIVES.map((pick) => pick.slug)).not.toContain('plane');
    expect(ONBOARDING_CURATED_PICKS.flatMap((pick) => pick.preferredSlugs)).not.toContain('plane');
  });

  it('names each app once', () => {
    const slugs = ONBOARDING_TOP_ALTERNATIVES.map((pick) => pick.slug);

    expect(new Set(slugs).size).toBe(slugs.length);
  });
});
