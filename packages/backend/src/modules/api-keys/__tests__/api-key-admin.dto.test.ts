import { OPERATOR_MINTABLE_SCOPES as SHARED_OPERATOR_MINTABLE_SCOPES } from '@ci-hub/common/types';
import { describe, expect, it } from 'vitest';
import { CreateApiKeyBody } from '../api-key-admin.dto';
import { API_KEY_SCOPES, OPERATOR_MINTABLE_SCOPES } from '../api-key.scopes';

describe('the scopes an operator may mint', () => {
  it.each(['mcp', 'inference'])('takes %s', (scope) => {
    expect(CreateApiKeyBody.schema.safeParse({ name: 'laptop', scope }).success).toBe(true);
  });

  it.each(['pool', 'portal', 'app', 'qa:read', 'admin'])('refuses %s, which the Hub issues itself or an operator has no use for', (scope) => {
    expect(CreateApiKeyBody.schema.safeParse({ name: 'laptop', scope }).success).toBe(false);
  });

  it('names no scope an organization member is given, in the list the Settings screen also reads', () => {
    expect(OPERATOR_MINTABLE_SCOPES).toBe(SHARED_OPERATOR_MINTABLE_SCOPES);
    expect(OPERATOR_MINTABLE_SCOPES).not.toContain('pool');
    expect(API_KEY_SCOPES).toContain('pool');
  });
});
