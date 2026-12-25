import { render, screen, waitFor } from '@testing-library/react';
import ja from '@ci-hub/common/i18n/translations/ja-JP.json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from './i18n-provider';

describe('I18nProvider', () => {
  it('renders children immediately instead of a Loading… gate', () => {
    render(
      <I18nProvider>
        <span>ready-child</span>
      </I18nProvider>,
    );

    expect(screen.getByText('ready-child')).toBeInTheDocument();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
  });
});

describe('a page in Japanese', () => {
  afterEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it('shows the Japanese it fetched, and English with English counts for the rest', async () => {
    localStorage.setItem('i18nextLng', 'ja-JP');
    vi.resetModules();
    const fetch = vi.fn(async (_url: RequestInfo | URL) => Response.json(ja));
    (await import('@/lib/runtime-fetch')).setActiveFetch(fetch);

    const { default: i18next } = await import('i18next');
    await import('./i18n-provider');

    await waitFor(() => expect(i18next.t('RESTORE_APPS_ACTION_INSTALL')).toBe(ja.RESTORE_APPS_ACTION_INSTALL));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/i18n/locales/translation/ja-JP.json']);
    expect(i18next.t('RESOURCES_CORES', { count: 1 })).toBe('1 core');
    expect(i18next.t('RESOURCES_CORES', { count: 2 })).toBe('2 cores');
  });
});
