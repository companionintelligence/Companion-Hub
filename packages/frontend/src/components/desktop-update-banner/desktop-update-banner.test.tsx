import { act, render, screen, userEvent } from '@/tests/test-utils';
import type { DesktopPlatform, UpdateInfo } from '@/lib/update-service';
import { useDesktopUpdateStore } from '@/stores/desktop-update-store';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopUpdateBanner } from './desktop-update-banner';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: { version: string }) => (values ? `${key} ${values.version}` : key) }),
}));

const found = (latestVersion: string, platform: DesktopPlatform = 'windows'): UpdateInfo => ({
  currentVersion: '0.3.26',
  latestVersion,
  downloadUrl: `https://dl.ci.computer/v${latestVersion}/hub.exe`,
  updateAvailable: true,
  platform,
  manualDownload: true,
});

const renderBanner = (at = '/home') =>
  render(
    <MemoryRouter initialEntries={[at]}>
      <DesktopUpdateBanner />
    </MemoryRouter>,
  );

describe('DesktopUpdateBanner', () => {
  beforeEach(() => {
    localStorage.clear();
    useDesktopUpdateStore.setState({ update: null });
  });

  it('offers the update on Windows and leads to the card that installs it', () => {
    useDesktopUpdateStore.setState({ update: found('0.3.27') });
    renderBanner();

    expect(screen.getByRole('status')).toHaveTextContent('UPDATE_TOAST_AVAILABLE 0.3.27');
    expect(screen.getByRole('link', { name: 'UPDATE_TOAST_OPEN_SETTINGS' })).toHaveAttribute('href', '/settings?tab=system');
  });

  it('goes when the update is installed', () => {
    useDesktopUpdateStore.setState({ update: found('0.3.27') });
    renderBanner();

    act(() => useDesktopUpdateStore.setState({ update: null }));

    expect(screen.queryByTestId('desktop-update-banner')).not.toBeInTheDocument();
  });

  it('leaves someone who chose Later alone until the next version', async () => {
    useDesktopUpdateStore.setState({ update: found('0.3.27') });
    const view = renderBanner();

    await userEvent.click(screen.getByRole('button', { name: 'UPDATE_TOAST_LATER' }));
    expect(screen.queryByTestId('desktop-update-banner')).not.toBeInTheDocument();

    view.unmount();
    renderBanner();
    expect(screen.queryByTestId('desktop-update-banner')).not.toBeInTheDocument();

    act(() => useDesktopUpdateStore.setState({ update: found('0.3.28') }));
    expect(screen.getByRole('status')).toHaveTextContent('UPDATE_TOAST_AVAILABLE 0.3.28');
  });

  it('stays off the page it leads to, which has the same offer', () => {
    useDesktopUpdateStore.setState({ update: found('0.3.27') });
    renderBanner('/settings?tab=system');

    expect(screen.queryByTestId('desktop-update-banner')).not.toBeInTheDocument();
  });

  // There the Hub installs its own updates, and the desktop app has its short notice and the dot on Settings.
  it.each(['macos', 'linux'] as const)('makes no offer on %s', (platform) => {
    useDesktopUpdateStore.setState({ update: found('0.3.27', platform) });
    renderBanner();

    expect(screen.queryByTestId('desktop-update-banner')).not.toBeInTheDocument();
  });
});
