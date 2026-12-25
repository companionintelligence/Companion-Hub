import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';
import { useAppStoreState } from '@/stores/app-store';
import { AppStoreSidebar } from './app-store-sidebar';

const renderSidebar = (address = '/store') =>
  render(
    <MemoryRouter initialEntries={[address]}>
      <AppStoreSidebar />
    </MemoryRouter>,
  );

// Clicks and searches are tested with the store page, in `pages/__tests__/app-store-browsing.test.tsx`.
describe('AppStoreSidebar', () => {
  beforeEach(() => {
    useAppStoreState.setState({ category: undefined, search: '', storeId: undefined });
  });

  it.each([
    ['the view an app was opened from', '/store/ci-marketplace/notes?category=media&q=radio&store=ci-marketplace', 'Media', 'radio'],
    ['the last view for an app opened from elsewhere', '/store/ci-marketplace/notes', 'Alternatives', 'evernote'],
  ])("marks %s on the app's page", (_what, address, category, text) => {
    useAppStoreState.setState({ category: '__alternatives__', search: 'evernote', storeId: 'ci-marketplace' });

    renderSidebar(address);

    expect(screen.getByRole('button', { current: true })).toHaveTextContent(category);
    expect(screen.getByRole('searchbox')).toHaveValue(text);
  });

  it('keeps the desktop sidebar elevated and sized to the store row, not the viewport', () => {
    const { container } = renderSidebar();

    // The store pane scrolls beside the sidebar (AppStoreLayout), so the sidebar
    // stays in place without being sticky; a viewport-based max height would
    // overflow the row and cut off its bottom.
    expect(container.querySelector('aside')).toHaveClass('max-h-[calc(100%-1.5rem)]', 'shadow-sm', 'shadow-slate-300/70', 'bg-card/90');
  });

  it('shows the scrollbar of the category list', () => {
    const { container } = renderSidebar();

    // The list is taller than a maximised window. With its scrollbar hidden,
    // nothing showed that more categories sit below the last visible one.
    const list = container.querySelector('aside .overflow-y-auto');
    expect(list).toContainElement(screen.getByRole('button', { name: 'All' }));
    expect(list).not.toHaveClass('no-scrollbar');
  });
});
