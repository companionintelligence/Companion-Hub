import { Link, NavLink, useLocation, useNavigate } from 'react-router';
import { LogOut, Home, Settings, Store, Menu, LogIn, Sun, Moon, Monitor, Activity, HelpCircle, Loader2 } from 'lucide-react';
import { clsx } from 'clsx';
import { useTranslation } from 'react-i18next';
import { Button, buttonVariants } from '@/components/ui/Button';
import { ModeToggle } from '@/components/mode-toggle';
import { type Theme, useTheme } from '@/components/providers/theme/theme-provider';
import { useUserContext } from '@/context/user-context';
import { useMutation } from '@tanstack/react-query';
import { clearClientHubState } from '@/lib/clear-client-hub-state';
import { logoutMutation } from '@/api-client/@tanstack/react-query.gen';
import { useAppStoreState } from '@/stores/app-store';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppContext } from '@/context/app-context';
import { UpdateDot } from '@/components/update-dot/update-dot';
import { useWaitingUpdate } from '@/lib/hooks/use-waiting-update';
import { UPDATE_SETTINGS_PATH } from '@/lib/update-service';
import { isMobileClient } from '@/lib/mobile-connection';
import { GETTING_HELP_URL } from '@/lib/docs-links';

type HeaderProps = {
  isLoggedIn?: boolean;
  /** Scrolls the page under the header to the top. Called when the empty header band is tapped on the mobile app. */
  onScrollToTop?: () => void;
};

// Controls in the header that handle the tap themselves.
const HEADER_CONTROLS = 'a,button,input,[role="menu"]';

export const Header = (props: HeaderProps) => {
  const userContext = useUserContext();
  const { userSettings } = useAppContext();
  const { setTheme } = useTheme();
  const { resetBrowseToFeatured } = useAppStoreState();
  // Prefer context for authentication state
  const isLoggedIn = props.isLoggedIn ?? userContext.isLoggedIn;
  const { onScrollToTop } = props;
  const headerRef = useRef<HTMLElement>(null);
  const waitingUpdate = useWaitingUpdate();

  const navigate = useNavigate();
  const { t } = useTranslation();

  const logout = useMutation({
    ...logoutMutation(),
    onSuccess: () => {
      clearClientHubState();
      window.location.reload();
    },
  });

  const handleLogout = () => {
    if (logout.isPending) return;
    logout.mutate({});
  };

  const openStoreWithFeaturedDefaults = useCallback(() => {
    resetBrowseToFeatured();
    navigate('/store?category=featured');
  }, [resetBrowseToFeatured, navigate]);

  const deviceName = useMemo(() => {
    const source = userSettings?.ciHubDeviceSlug?.trim();
    if (!source) return 'Companion Hub';
    return source.replace(/[-_]+/g, ' ');
  }, [userSettings?.ciHubDeviceSlug]);

  const navButtonBase = 'cursor-pointer text-foreground/80 hover:bg-accent hover:text-accent-foreground';
  const navButtonActive = 'bg-accent text-accent-foreground shadow-sm';

  // On iOS a status-bar tap scrolls only the web view, but the pages scroll <main> or their own
  // panes, so it does nothing. On the mobile app the header band under the status bar does it
  // instead (#1879). A native listener, so taps in the menu's scrim (portaled to <body>) never
  // reach it through React's tree.
  useEffect(() => {
    const header = headerRef.current;
    if (!header || !onScrollToTop) return;
    const onClick = (event: MouseEvent) => {
      if (!isMobileClient()) return;
      if (event.target instanceof Element && event.target.closest(HEADER_CONTROLS)) return;
      onScrollToTop();
    };
    header.addEventListener('click', onClick);
    return () => header.removeEventListener('click', onClick);
  }, [onScrollToTop]);

  // Common NavLink classes logic
  const getNavLinkClass = ({ isActive }: { isActive: boolean }) =>
    clsx(buttonVariants({ variant: 'ghost', size: 'sm' }), navButtonBase, isActive ? clsx(navButtonActive, 'btn-active') : '');

  return (
    <header
      ref={headerRef}
      data-testid="app-header"
      className="fixed left-0 top-0 z-50 flex w-full items-center gap-2 border-b bg-background/90 px-4 shadow-sm backdrop-blur-md"
      style={{
        top: 'var(--titlebar-height, 0px)',
        paddingTop: 'var(--safe-area-top, 0px)',
        height: 'var(--header-offset)',
      }}
    >
      {/* Logo (Left) */}
      <div className="flex items-center justify-start">
        <Link to="/home" className="flex items-center gap-2">
          <img src="/logo.svg" alt="" className="h-8 w-8 object-contain" />
          <span className="max-w-48 truncate text-sm font-medium text-foreground">{deviceName}</span>
        </Link>
      </div>

      {/* Navigation (Center) — aligned with CI Portal (absolute center, lg+ only) */}
      {isLoggedIn && (
        <nav aria-label={t('HEADER_MAIN_NAVIGATION')} className="absolute left-1/2 -translate-x-1/2 hidden lg:flex items-center justify-center gap-2">
          <NavLink to="/home" className={getNavLinkClass}>
            <Home className="mr-2 size-4" />
            {t('COMMON_HOME')}
          </NavLink>
          <NavLink to="/store" className={getNavLinkClass} onClick={openStoreWithFeaturedDefaults}>
            <Store className="mr-2 size-4" />
            {t('COMMON_APP_STORE')}
          </NavLink>
          <NavLink to="/resource-monitor" className={getNavLinkClass}>
            <Activity className="mr-2 size-4" />
            {t('RESOURCE_MONITOR_NAV')}
          </NavLink>
        </nav>
      )}

      {/* User Actions (Right) - Desktop */}
      <div className="hidden lg:flex items-center justify-end gap-2 ml-auto">
        <ModeToggle />

        {/* Outside the signed-in part, so guests have it too. */}
        <a
          href={GETTING_HELP_URL}
          target="_blank"
          rel="noopener noreferrer"
          title={t('HEADER_HELP')}
          className={clsx(buttonVariants({ variant: 'ghost', size: 'icon' }), navButtonBase)}
        >
          <HelpCircle className="size-4" />
          <span className="sr-only">{t('HEADER_HELP')}</span>
        </a>

        {!isLoggedIn && (
          <Button variant="ghost" size="sm" onClick={() => navigate('/login')}>
            {t('COMMON_LOGIN')}
            <LogIn className="ml-2 size-4" />
          </Button>
        )}

        {isLoggedIn && (
          <>
            {/* Settings Link */}
            <NavLink
              to={waitingUpdate ? UPDATE_SETTINGS_PATH : '/settings'}
              title={waitingUpdate ? t('SETTINGS_ACTIONS_UPDATE_AVAILABLE', { version: waitingUpdate }) : t('COMMON_SETTINGS', 'Settings')}
              className={({ isActive }) =>
                clsx(
                  buttonVariants({ variant: 'ghost', size: 'icon' }),
                  navButtonBase,
                  'relative',
                  isActive ? clsx(navButtonActive, 'btn-active') : '',
                )
              }
            >
              <Settings className="size-4" />
              <span className="sr-only">{t('COMMON_SETTINGS', 'Settings')}</span>
              {waitingUpdate && <UpdateDot version={waitingUpdate} className="right-1.5 top-1.5" />}
            </NavLink>

            <Button
              variant="ghost"
              size="icon"
              title={logout.isPending ? t('HEADER_LOGGING_OUT') : t('HEADER_LOGOUT', 'Logout')}
              onClick={handleLogout}
              loading={logout.isPending}
              className="text-foreground/80 hover:bg-accent hover:text-accent-foreground"
            >
              <LogOut className="size-4" />
              <span className="sr-only">{logout.isPending ? t('HEADER_LOGGING_OUT') : t('HEADER_LOGOUT', 'Logout')}</span>
            </Button>
          </>
        )}
      </div>

      <MobileAppMenu
        isLoggedIn={isLoggedIn}
        waitingUpdate={waitingUpdate}
        loggingOut={logout.isPending}
        onLogout={handleLogout}
        onOpenStore={openStoreWithFeaturedDefaults}
        onLogin={() => navigate('/login')}
        setTheme={setTheme}
      />
    </header>
  );
};

const menuItemClass = 'flex min-h-[44px] w-full items-center rounded-sm px-2 text-sm text-foreground';

function MobileAppMenu({
  isLoggedIn,
  waitingUpdate,
  loggingOut,
  onLogout,
  onOpenStore,
  onLogin,
  setTheme,
}: {
  isLoggedIn: boolean;
  waitingUpdate: string | null;
  loggingOut: boolean;
  onLogout: () => void;
  onOpenStore: () => void;
  onLogin: () => void;
  setTheme: (theme: Theme) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);

  // The header outlives the page. Without this, the logo link or a back gesture loads the next
  // page dimmed under a menu nobody asked for.
  const { pathname } = useLocation();
  const [menuPath, setMenuPath] = useState(pathname);
  if (menuPath !== pathname) {
    setMenuPath(pathname);
    setOpen(false);
  }

  const closeAndRefocus = useCallback(() => {
    setOpen(false);
    toggleRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeAndRefocus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, closeAndRefocus]);

  // At Tailwind's `lg` the wrapper and the scrim are hidden by CSS, but the menu would stay open
  // and come back over a dimmed page when the window narrows again. Close it there.
  useEffect(() => {
    if (!open || typeof window.matchMedia !== 'function') return;
    const fullHeader = window.matchMedia('(min-width: 64rem)');
    const onChange = (event: { matches: boolean }) => {
      if (event.matches) setOpen(false);
    };
    fullHeader.addEventListener('change', onChange);
    return () => fullHeader.removeEventListener('change', onChange);
  }, [open]);

  // The page stays where it is, so the focus goes back to the menu button, as with Escape.
  const helpItem = (
    <a role="menuitem" href={GETTING_HELP_URL} target="_blank" rel="noopener noreferrer" className={menuItemClass} onClick={closeAndRefocus}>
      <HelpCircle className="mr-2 size-4" />
      {t('HEADER_HELP')}
    </a>
  );

  return (
    <div className="relative ml-auto flex justify-end lg:hidden">
      <Button
        ref={toggleRef}
        type="button"
        variant="ghost"
        size="icon"
        aria-expanded={open}
        aria-haspopup="menu"
        data-testid="mobile-app-menu-btn"
        className="relative min-h-[44px] min-w-[44px] text-foreground"
        loading={loggingOut}
        onClick={() => setOpen((current) => !current)}
      >
        <Menu className="size-5" />
        <span className="sr-only">{t('HEADER_OPEN_MENU')}</span>
        {isLoggedIn && waitingUpdate && <UpdateDot version={waitingUpdate} className="right-2 top-2" />}
      </Button>
      {open ? (
        <>
          {/*
           * On document.body, not in the header: the header's backdrop blur makes it the containing
           * block of a fixed child, which sized the scrim to the bar and left it 0px tall. From the
           * body it covers the page from the header's bottom edge down. `lg:hidden` matches the menu's
           * wrapper, which no longer hides it, so widening the window does not leave the page dimmed.
           */}
          {createPortal(
            <button
              type="button"
              aria-label={t('COMMON_CLOSE')}
              data-testid="mobile-app-menu-scrim"
              tabIndex={-1}
              className="fixed inset-x-0 bottom-0 z-40 bg-black/25 lg:hidden"
              style={{ top: 'calc(var(--titlebar-height, 0px) + var(--header-offset))' }}
              onClick={closeAndRefocus}
            />,
            document.body,
          )}
          <div
            ref={menuRef}
            role="menu"
            data-testid="mobile-app-menu"
            className="absolute right-0 top-full z-50 mt-2 max-h-[calc(100dvh-var(--titlebar-height,0px)-var(--header-offset)-1rem)] w-56 origin-top-right animate-in overflow-y-auto fade-in-0 zoom-in-95 slide-in-from-top-2 rounded-md border bg-popover p-1 text-popover-foreground shadow-md duration-200 motion-reduce:animate-none"
          >
            {isLoggedIn ? (
              <>
                <Link role="menuitem" to="/home" className={menuItemClass} onClick={() => setOpen(false)}>
                  <Home className="mr-2 size-4" />
                  {t('COMMON_HOME')}
                </Link>
                <Link
                  role="menuitem"
                  to="/store"
                  className={menuItemClass}
                  onClick={() => {
                    setOpen(false);
                    onOpenStore();
                  }}
                >
                  <Store className="mr-2 size-4" />
                  {t('COMMON_APP_STORE')}
                </Link>
                <Link role="menuitem" to="/resource-monitor" className={menuItemClass} onClick={() => setOpen(false)}>
                  <Activity className="mr-2 size-4" />
                  {t('RESOURCE_MONITOR_NAV')}
                </Link>
                <Link
                  role="menuitem"
                  to={waitingUpdate ? UPDATE_SETTINGS_PATH : '/settings'}
                  className={`${menuItemClass} relative`}
                  onClick={() => setOpen(false)}
                >
                  <Settings className="mr-2 size-4" />
                  {t('COMMON_SETTINGS', 'Settings')}
                  {waitingUpdate && <UpdateDot version={waitingUpdate} className="right-3" />}
                </Link>
                {helpItem}
                <div className="my-1 h-px bg-muted" />
                <p className="px-2 py-1 text-xs text-muted-foreground">{t('HEADER_THEME')}</p>
                <button type="button" role="menuitem" className={menuItemClass} onClick={() => setTheme('light')}>
                  <Sun className="mr-2 size-4" />
                  {t('THEME_LIGHT')}
                </button>
                <button type="button" role="menuitem" className={menuItemClass} onClick={() => setTheme('dark')}>
                  <Moon className="mr-2 size-4" />
                  {t('THEME_DARK')}
                </button>
                <button type="button" role="menuitem" className={menuItemClass} onClick={() => setTheme('system')}>
                  <Monitor className="mr-2 size-4" />
                  {t('COMMON_SYSTEM')}
                </button>
                <div className="my-1 h-px bg-muted" />
                <button
                  type="button"
                  role="menuitem"
                  className={`${menuItemClass} text-red-600`}
                  disabled={loggingOut}
                  aria-busy={loggingOut || undefined}
                  onClick={() => {
                    setOpen(false);
                    onLogout();
                  }}
                >
                  {loggingOut ? <Loader2 className="mr-2 size-4 animate-spin" /> : <LogOut className="mr-2 size-4" />}
                  {loggingOut ? t('HEADER_LOGGING_OUT') : t('HEADER_LOGOUT', 'Logout')}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className={menuItemClass}
                  onClick={() => {
                    setOpen(false);
                    onLogin();
                  }}
                >
                  <LogIn className="mr-2 size-4" />
                  {t('COMMON_LOGIN')}
                </button>
                {helpItem}
              </>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
