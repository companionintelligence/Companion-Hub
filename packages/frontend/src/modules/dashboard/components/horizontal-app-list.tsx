import { SimpleAppTile } from './simple-app-tile';
import { Link } from 'react-router';
import { Boxes, ArrowRight, ChevronRight, CircleCheck, LayoutGrid, List, Search, X } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { fieldStyles } from '@/components/ui/field-styles';
import { cn } from '@/lib/utils';
import { InstallRetryButton } from '@/modules/app/components/install-retry-button/install-retry-button';
import { portExposeOpenTo } from '@/modules/app/helpers/port-expose-open-to';
import type { AppInfo, AppStatus } from '@/types/app.types';
import { CATALOG_PAGE_SIZE } from '@/lib/catalog-page-size';
import { useTranslation } from 'react-i18next';

interface InstalledApp {
  info: Pick<AppInfo, 'urn' | 'name' | 'kind'>;
  app: {
    id: number;
    status: AppStatus;
    config?: Record<string, unknown>;
    pendingRestart?: boolean;
    exposureMode?: string | null;
    domain?: string;
    publicDomain?: string;
    customDomain?: string;
    localSubdomain?: string;
  };
}

interface HorizontalAppListProps {
  apps: InstalledApp[];
  isLoading?: boolean;
  /** Batch actions apply to the entire installation, even during a search. */
  actions?: ReactNode;
  /**
   * URN to the custom domain that stays dark until that app restarts. Keyed rather
   * than carried on the app row because it is the narrowed diagnostic, not the raw
   * `pendingRestart` flag every settings change raises.
   */
  customDomainsAwaitingRestart?: Record<string, string>;
}

const SKELETON_KEYS = Array.from({ length: CATALOG_PAGE_SIZE }, (_, i) => `installed-skeleton-${i}`);

/** The guest dashboard keeps its wider tiles with descriptions and address menus. */
export const APP_GRID_STYLE = {
  gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))',
  overflowX: 'auto',
  scrollBehavior: 'smooth',
  scrollbarWidth: 'none',
  alignContent: 'start',
} as const;

const GRID = 'grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5';
const VIEWS = [
  { id: 'grid', label: 'DASHBOARD_APPS_GRID', icon: LayoutGrid },
  { id: 'list', label: 'DASHBOARD_APPS_LIST', icon: List },
] as const;

export const HorizontalAppList = ({ apps, isLoading = false, customDomainsAwaitingRestart, actions }: HorizontalAppListProps) => {
  const { t } = useTranslation();
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);

  // A urn identifies an installed app exactly once, so it — not `app.id` — is the tile's identity.
  // Optimistic rows carry a synthetic id, and the DB has no unique index on (app_name, app_store_slug),
  // so ids are the less trustworthy key of the two. Duplicate React keys are not a cosmetic problem:
  // React keeps one fiber per key, so a collision leaves the surplus fibers undeleted and their DOM
  // nodes stranded on screen — which is how N apps rendered as 2N-1 tiles after onboarding.
  const installed = useMemo(() => {
    const seen = new Set<string>();

    return apps.filter(({ info }) => {
      if (!info.urn || seen.has(info.urn)) return false;
      seen.add(info.urn);
      return true;
    });
  }, [apps]);

  const query = search.trim().toLowerCase();
  const visibleApps = useMemo(() => {
    if (!query) return installed;
    return installed.filter(({ info, app }) =>
      [info.name, info.urn, app.domain, app.publicDomain, app.customDomain, app.localSubdomain].some((field) => field?.toLowerCase().includes(query)),
    );
  }, [installed, query]);

  const [paintedCount, setPaintedCount] = useState(Math.min(visibleApps.length, CATALOG_PAGE_SIZE));

  useEffect(() => {
    setPaintedCount(Math.min(visibleApps.length, CATALOG_PAGE_SIZE));
    if (visibleApps.length <= CATALOG_PAGE_SIZE) {
      return;
    }

    const frame = requestAnimationFrame(() => {
      setPaintedCount(visibleApps.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [visibleApps]);

  if (isLoading) {
    return (
      <div className={GRID} aria-busy="true">
        {SKELETON_KEYS.map((key) => (
          <div key={key} data-testid="app-tile-skeleton" className="h-28 motion-safe:animate-pulse rounded-lg bg-muted/40 sm:h-36" />
        ))}
      </div>
    );
  }

  if (installed.length === 0) {
    return (
      <Link
        to="/store"
        className="flex w-full items-center justify-between gap-4 rounded-lg border border-dashed border-border bg-card px-5 py-4 no-underline transition-colors hover:border-foreground/20"
      >
        <h1 className="text-base font-medium text-foreground">{t('DASHBOARD_NO_APPS_MESSAGE', 'Install your first app')}</h1>
        <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </Link>
    );
  }

  const running = installed.filter(({ app }) => app.status === 'running').length;
  const clearSearch = () => {
    setSearch('');
    searchInput.current?.focus();
  };

  return (
    <section className="min-w-0 space-y-4" aria-label={t('RESOURCES_APPS')}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <h2 className="flex items-center gap-ci-icon-gap text-xl font-semibold tracking-tight">
            <Boxes className="size-ci-icon-size-lg text-primary" aria-hidden />
            {t('RESOURCES_APPS')}
          </h2>
          <span role="status" className="inline-flex items-center gap-1.5 text-sm tabular-nums text-muted-foreground">
            {!query && running === installed.length && <CircleCheck className="size-4 text-success" aria-hidden />}
            {query
              ? t('DASHBOARD_APPS_MATCHING', { matched: visibleApps.length, total: installed.length })
              : t('DASHBOARD_APPS_RUNNING', { running, total: installed.length })}
          </span>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 md:w-auto">
          <div className="relative min-w-28 flex-1 md:w-72 md:flex-none">
            <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              ref={searchInput}
              type="search"
              value={search}
              aria-label={t('APP_STORE_SEARCH_PLACEHOLDER')}
              placeholder={t('APP_STORE_SEARCH_PLACEHOLDER')}
              onChange={(event) => setSearch(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) clearSearch();
              }}
              className={cn(
                fieldStyles,
                'h-10 w-full rounded-md ps-9 text-base shadow-sm md:text-sm [&::-webkit-search-cancel-button]:hidden',
                search ? 'pe-10' : 'pe-1',
              )}
            />
            {search && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute end-0 top-0 size-10 [--ci-icon-button-size:2.5rem]"
                aria-label={t('DASHBOARD_APPS_CLEAR')}
                onClick={clearSearch}
              >
                <X className="size-4" aria-hidden />
              </Button>
            )}
          </div>
          <div className="inline-flex h-10 items-center rounded-md border border-input bg-ci-control-bg p-0.5 shadow-sm">
            {VIEWS.map(({ id, label, icon: Icon }) => (
              <Button
                key={id}
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t(label)}
                title={t(label)}
                aria-pressed={view === id}
                onClick={() => setView(id)}
                className="h-full w-9 rounded-sm [--ci-icon-button-size:2rem] text-muted-foreground aria-pressed:bg-button-primary aria-pressed:text-button-primary-foreground"
              >
                <Icon className="size-4" aria-hidden />
              </Button>
            ))}
          </div>
          {actions}
        </div>
      </div>
      {visibleApps.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">{t('APP_STORE_NO_RESULTS')}</p>
      ) : (
        <ul className={view === 'grid' ? GRID : 'divide-y divide-hairline rounded-lg border border-hairline bg-card'}>
          {visibleApps.slice(0, paintedCount).map(({ info, app }) => {
            const [appName, storeId] = info.urn.split(':');
            const retrySlug = app.status === 'install_failed' ? appName : undefined;
            return (
              <li className="relative min-w-0" key={info.urn}>
                <Link
                  to={`/apps/${storeId}/${appName}`}
                  className={cn(
                    'block h-full rounded-lg text-inherit no-underline transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    view === 'grid'
                      ? 'border border-hairline bg-card shadow-sm hover:border-primary/50 hover:bg-ci-card-hover'
                      : 'hover:bg-muted/50 sm:pe-11',
                    retrySlug && view === 'list' && 'pe-11',
                  )}
                >
                  <SimpleAppTile
                    view={view}
                    name={info.name}
                    urn={info.urn}
                    status={app.status}
                    isInstalling={app.status === 'installing'}
                    pendingRestart={app.pendingRestart}
                    customDomainAwaitingRestart={customDomainsAwaitingRestart?.[info.urn]}
                    openWithoutSignIn={portExposeOpenTo(app, info)}
                  />
                  {view === 'list' && !retrySlug && (
                    <ChevronRight
                      className="absolute end-4 top-1/2 hidden size-4 -translate-y-1/2 text-muted-foreground sm:block rtl:rotate-180"
                      aria-hidden
                    />
                  )}
                </Link>
                {/* Keep retry separate from the details link so keyboard activation never opens both. */}
                {retrySlug && (
                  <InstallRetryButton
                    urn={info.urn}
                    name={info.name}
                    slug={retrySlug}
                    config={app.config}
                    size="md"
                    className={cn(
                      'absolute end-1 flex size-10 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
                      view === 'grid' ? 'top-1' : 'top-1/2 -translate-y-1/2',
                    )}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};
