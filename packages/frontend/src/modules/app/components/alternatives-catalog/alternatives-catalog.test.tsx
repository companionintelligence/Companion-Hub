import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import type { AltAlternative } from '@/modules/onboarding/helpers/types';
import { AlternativesCatalog } from './alternatives-catalog';

const hub = vi.hoisted(() => ({ architecture: 'arm64', isLoading: false, loadFailed: false }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => hub }));

const renderCatalog = (alternative: Partial<AltAlternative> = {}, installedAppUrns = new Set<string>()) =>
  render(
    <MemoryRouter>
      <AlternativesCatalog
        marketplaceSlug="ci-marketplace"
        installedAppUrns={installedAppUrns}
        alternatives={{
          data: [
            {
              proprietary: [{ name: 'Dropbox', icon: '', url: null }],
              alternatives: [{ name: 'Nextcloud', icon: '', url: 'https://nextcloud.com', appSlug: 'nextcloud', ...alternative }],
            },
          ],
        }}
      />
    </MemoryRouter>,
  );

describe('AlternativesCatalog', () => {
  it('colors the section icon with a real class and translates the heading', () => {
    const { container } = renderCatalog();

    expect(screen.getByRole('heading', { name: 'Data' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'data' })).not.toBeInTheDocument();
    expect(container.querySelector('svg')).toHaveClass('text-green-600');
  });

  it('says with the name that an app has no build for the processor of this Hub', () => {
    renderCatalog({ supported_architectures: ['amd64'] });

    expect(screen.getByRole('link', { name: "Nextcloud Not available for this Hub's computer" })).toHaveAttribute(
      'href',
      '/store/ci-marketplace/nextcloud',
    );
  });

  it.each([
    ['has a build for it', { supported_architectures: ['amd64', 'arm64'] }, undefined],
    ['names no processors', {}, undefined],
    ['is installed', { supported_architectures: ['amd64'] }, new Set(['nextcloud:ci-marketplace'])],
  ])('shows only the name of an app that %s', (_case, alternative, installedAppUrns) => {
    renderCatalog(alternative, installedAppUrns);

    expect(screen.getByRole('link', { name: 'Nextcloud' }).textContent).toBe('Nextcloud');
  });
});
