import { describe, expect, it } from 'vitest';

import { applyColorway, COLORWAYS, parseColorway } from './colorways';

describe('colorways', () => {
  it('offers Slate, Phthalo, Walnut and Cocoa', () => {
    expect(COLORWAYS.map((colorway) => colorway.id).sort()).toEqual(['cocoa', 'phthalo', 'slate', 'walnut']);
  });

  it('falls back to Phthalo for nothing and for an unknown name', () => {
    expect(parseColorway(null)).toBe('phthalo');
    expect(parseColorway('discovery')).toBe('phthalo');
    expect(parseColorway('walnut')).toBe('walnut');
  });

  it('sets an attribute for every scheme but Phthalo', () => {
    const root = document.createElement('html');

    applyColorway(root, 'cocoa');
    expect(root.getAttribute('data-colorway')).toBe('cocoa');
    applyColorway(root, 'phthalo');
    expect(root.hasAttribute('data-colorway')).toBe(false);
  });
});
