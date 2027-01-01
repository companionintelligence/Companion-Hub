import { afterEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { LoggerService } from '@/core/logger/logger.service';
import { assertMinimumHubVersion } from '../minimum-hub-version';

describe('minimum Hub version', () => {
  const logger = mock<LoggerService>();
  const check = (minimum: unknown, declared = '0.3.30') => assertMinimumHubVersion('ci-memory:ci-marketplace', minimum, declared, logger);

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('uses the declared version only when the image has no stamped version', () => {
    vi.stubEnv('CI_HUB_BUILD_VERSION', undefined);
    expect(() => check('v0.3.31')).toThrow('APP_ERROR_MIN_HUB_VERSION');
    expect(() => check('v0.3.31', '0.3.31')).not.toThrow();
    expect(() => check('0.3.31', 'dev')).toThrow('APP_ERROR_UNKNOWN_HUB_VERSION');
  });

  it('accepts a manifest without a requirement even if the running version is unavailable', () => {
    vi.stubEnv('CI_HUB_BUILD_VERSION', 'unknown');
    expect(() => check(undefined)).not.toThrow();
    expect(() => check(null)).not.toThrow();
  });

  it.each(['', '0.3', 'v4.x', 2])('rejects a malformed requirement %j', (minimum) => {
    expect(() => check(minimum)).toThrow('APP_ERROR_INVALID_MIN_HUB_VERSION');
  });

  it.each(['dev', 'nightly', 'staging'])('warns on an unnumbered %s image without borrowing the env file version', (channel) => {
    vi.stubEnv('CI_HUB_BUILD_VERSION', channel);
    expect(() => check('v0.3.31')).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('v0.3.31'));
  });
});
