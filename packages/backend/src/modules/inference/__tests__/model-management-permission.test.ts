import type { AppInfo } from '@ci-hub/common/schemas';
import { describe, expect, it } from 'vitest';
import { mayManageModels } from '../model-management-permission';

const listing = (urn: string, manage_models?: unknown) => ({ urn, hub_integration: { manage_models } }) as unknown as AppInfo;

describe('mayManageModels', () => {
  it('is what an official listing says, and false when it says nothing', () => {
    expect(mayManageModels(listing('project-nomad:ci-marketplace', true))).toBe(true);
    expect(mayManageModels(listing('project-nomad:ci-marketplace', false))).toBe(false);
    expect(mayManageModels(listing('project-nomad:ci-marketplace'))).toBe(false);
    expect(mayManageModels({ urn: 'project-nomad:ci-marketplace' } as unknown as AppInfo)).toBe(false);
  });

  it.each(['project-nomad:someone-else', 'project-nomad:_user', ''])('is false for %s, whatever its listing says', (urn) => {
    expect(mayManageModels(listing(urn, true))).toBe(false);
  });
});
