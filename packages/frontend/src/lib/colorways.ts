/**
 * The colour schemes a person can pick, each with a light and a dark mode. Phthalo is the Hub's
 * own (the canon) and sets no attribute; the others are `data-colorway` values in
 * `styles/ci-colorways.css`, vendored from CI Common.
 */
export const COLORWAYS = [
  { id: 'phthalo', label: 'Phthalo' },
  { id: 'slate', label: 'Slate' },
  { id: 'walnut', label: 'Walnut' },
  { id: 'cocoa', label: 'Cocoa' },
] as const;

export type Colorway = (typeof COLORWAYS)[number]['id'];

export const DEFAULT_COLORWAY: Colorway = 'phthalo';
export const COLORWAY_STORAGE_KEY = 'ci-hub-colorway';

/** What was stored, or Phthalo for nothing and for a name that is no longer offered. */
export function parseColorway(value: string | null | undefined): Colorway {
  return COLORWAYS.find((colorway) => colorway.id === value)?.id ?? DEFAULT_COLORWAY;
}

/** Put a scheme on the page. Phthalo is the canon and carries no attribute. */
export function applyColorway(root: HTMLElement, colorway: Colorway): void {
  if (colorway === DEFAULT_COLORWAY) {
    root.removeAttribute('data-colorway');
  } else {
    root.setAttribute('data-colorway', colorway);
  }
}
