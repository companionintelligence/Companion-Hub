import { describe, expect, it } from 'vitest';
import { envSwitchValue } from '../env-switch';

describe('envSwitchValue', () => {
  it.each([
    ['true', 'true'],
    ['true      # leave the pool entirely; peers mark this node unreachable', 'true'],
    ['true#no space', 'true'],
    ['"true"', 'true'],
    ["'off' # issue no new keys", 'off'],
    ['  false ', 'false'],
    // Case is left alone: each switch decides for itself whether it matters.
    ['TRUE', 'TRUE'],
    ['', ''],
    ['# only a comment', ''],
  ])('reads %j as %j', (raw, expected) => {
    expect(envSwitchValue(raw)).toBe(expected);
  });

  it('leaves an unset variable unset', () => {
    expect(envSwitchValue(undefined)).toBeUndefined();
  });
});
