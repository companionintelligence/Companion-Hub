import { describe, expect, it } from 'vitest';
import { isArchitectureSupported } from './architecture-support';

describe('isArchitectureSupported', () => {
  it('goes by the processors the app lists', () => {
    expect(isArchitectureSupported(['amd64'], 'amd64')).toBe(true);
    expect(isArchitectureSupported(['amd64', 'arm64'], 'arm64')).toBe(true);
    expect(isArchitectureSupported(['amd64'], 'arm64')).toBe(false);
  });

  it('lets an app through when its listing or the Hub names no processor', () => {
    expect(isArchitectureSupported(undefined, 'arm64')).toBe(true);
    expect(isArchitectureSupported([], 'arm64')).toBe(true);
    expect(isArchitectureSupported(['amd64'], undefined)).toBe(true);
  });
});
