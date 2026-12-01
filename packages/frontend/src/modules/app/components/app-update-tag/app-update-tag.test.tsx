import { render, screen } from '@/tests/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { AppUpdateTag } from './app-update-tag';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: { version?: string }) => (values?.version ? `${key} ${values.version}` : key) }),
}));

const base = { updateAvailable: false, versionIsSkipped: false, canSkip: false, latestVersionName: '2026.11.26' };

describe('AppUpdateTag', () => {
  it('says the next version is ready while an update waits', () => {
    render(<AppUpdateTag state={{ ...base, updateAvailable: true, canSkip: true }} />);
    const tag = screen.getByTestId('app-update-tag');
    expect(tag).toHaveTextContent('APP_UPDATE_VERSION_READY 2026.11.26');
    expect(tag).toHaveAttribute('data-state', 'ready');
  });

  it('says which version was skipped', () => {
    render(<AppUpdateTag state={{ ...base, versionIsSkipped: true }} />);
    const tag = screen.getByTestId('app-update-tag');
    expect(tag).toHaveTextContent('APP_UPDATE_VERSION_SKIPPED 2026.11.26');
    expect(tag).toHaveAttribute('data-state', 'skipped');
  });

  it('falls back to plain words when the version has no name', () => {
    const { rerender } = render(<AppUpdateTag state={{ ...base, latestVersionName: null, updateAvailable: true }} />);
    expect(screen.getByTestId('app-update-tag')).toHaveTextContent('APP_UPDATE_READY');
    rerender(<AppUpdateTag state={{ ...base, latestVersionName: null, versionIsSkipped: true }} />);
    expect(screen.getByTestId('app-update-tag')).toHaveTextContent('APP_UPDATE_SKIPPED');
  });

  it('shows nothing when there is no update and nothing skipped', () => {
    render(<AppUpdateTag state={base} />);
    expect(screen.queryByTestId('app-update-tag')).toBeNull();
  });
});
