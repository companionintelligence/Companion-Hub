import { describe, expect, it } from 'vitest';
import { APP_STORE_NAME_MAX_LENGTH, appStoreNameSchema } from '../app-store-name.js';

describe('appStoreNameSchema', () => {
  it.each([
    ['G', 'G'],
    ['Garden Shelf', 'Garden Shelf'],
    ['x'.repeat(APP_STORE_NAME_MAX_LENGTH), 'x'.repeat(APP_STORE_NAME_MAX_LENGTH)],
    [`  ${'x'.repeat(APP_STORE_NAME_MAX_LENGTH)}  `, 'x'.repeat(APP_STORE_NAME_MAX_LENGTH)],
  ])('saves %j as %j', (typed, saved) => {
    expect(appStoreNameSchema.parse(typed)).toBe(saved);
  });

  it.each(['', '   ', 'x'.repeat(APP_STORE_NAME_MAX_LENGTH + 1), undefined])('refuses %j', (typed) => {
    expect(appStoreNameSchema.safeParse(typed).success).toBe(false);
  });
});
