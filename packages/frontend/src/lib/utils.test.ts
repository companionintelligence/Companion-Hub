import { describe, expect, it } from 'vitest';
import { cn } from './utils';

describe('CI Common utilities', () => {
  it('keeps the card title scale when setting its color, and lets a smaller title override it', () => {
    expect(cn('text-card-title', 'text-muted-foreground')).toBe('text-card-title text-muted-foreground');
    expect(cn('text-card-title', 'text-base')).toBe('text-base');
  });

  it('honors compact overrides and independent axes of panel spacing', () => {
    expect(cn('p-ci-panel-padding pb-4', 'p-3')).toBe('p-3');
    expect(cn('p-ci-panel-padding', 'pt-0')).toBe('p-ci-panel-padding pt-0');
    expect(cn('size-ci-icon-size-lg', 'size-4')).toBe('size-4');
    expect(cn('gap-ci-icon-gap', 'gap-0')).toBe('gap-0');
  });
});
