import { describe, expect, it } from 'vitest';
import { DEFAULT_MEMBER_ACTIONS } from '../hub-actions';
import { BACKUPS_READ_ACTION, SETTINGS_READ_ACTION } from '../app-read-actions';

describe('the verbs that reading settings and backups takes', () => {
  it('are none that a member has by default', () => {
    expect(DEFAULT_MEMBER_ACTIONS).not.toContain(SETTINGS_READ_ACTION);
    expect(DEFAULT_MEMBER_ACTIONS).not.toContain(BACKUPS_READ_ACTION);
  });
});
