import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAppContext } from '@/context/app-context';
import { UpdateDot } from '@/components/update-dot/update-dot';
import { useHubAccess } from '@/lib/hooks/use-hub-access';
import { useWaitingUpdate } from '@/lib/hooks/use-waiting-update';
import { cn } from '@/lib/utils';
import { Suspense, lazy, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigationType, useSearchParams } from 'react-router';
import { AppStoresContainer } from '../containers/app-stores-container';

const UserSettingsContainer = lazy(() => import('../containers/user-settings').then((module) => ({ default: module.UserSettingsContainer })));
const SecurityContainer = lazy(() => import('../containers/security').then((module) => ({ default: module.SecurityContainer })));
const LogsContainer = lazy(() => import('../containers/logs').then((module) => ({ default: module.LogsContainer })));
const NetworkSettingsContainer = lazy(() =>
  import('../containers/network-settings').then((module) => ({ default: module.NetworkSettingsContainer })),
);
const SystemInspectorContainer = lazy(() =>
  import('../containers/system-inspector').then((module) => ({ default: module.SystemInspectorContainer })),
);
const GeneralActionsContainer = lazy(() => import('../containers/general-actions').then((module) => ({ default: module.GeneralActionsContainer })));
const AiSettingsContainer = lazy(() => import('../containers/ai-settings').then((module) => ({ default: module.AiSettingsContainer })));
const McpSettingsContainer = lazy(() => import('../containers/mcp-settings').then((module) => ({ default: module.McpSettingsContainer })));

/**
 * The tabs a member sees. A member is view-only across the Hub: App stores, Network, AI and MCP are
 * all controls that change the whole Hub, and Logs is the Hub's own log, so those tabs are an owner's
 * or admin's. Settings keeps the member's own language and Advanced mode, Security their own account,
 * and System the read-only inspector.
 */
const MEMBER_TABS: ReadonlySet<string> = new Set(['settings', 'security', 'system']);

export default () => {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get('tab');
  const location = useLocation();
  const navigationType = useNavigationType();
  // Back and Forward put the page where that entry was left (`usePageScrollRestoration`), so only a
  // followed link or the first page of a fresh load jumps to the card the address names.
  const linkedSection = navigationType !== 'POP' || location.key === 'default' ? searchParams.get('section') : null;
  const { userSettings, user } = useAppContext();
  const { manageHub, isPending: hubAccessPending } = useHubAccess();
  const waitingUpdate = useWaitingUpdate();
  const showsTab = (value: string) => manageHub || MEMBER_TABS.has(value);

  const publicHubHostname = useMemo(() => {
    const domain = userSettings?.domain?.trim();
    const org = userSettings?.ciHubOrganizationSlug?.trim();
    const dev = userSettings?.ciHubDeviceSlug?.trim();
    if (!domain || !org || !dev) return '';
    return `hub-${dev}-${org}.${domain}`;
  }, [userSettings?.domain, userSettings?.ciHubOrganizationSlug, userSettings?.ciHubDeviceSlug]);

  // A tab this person can't see (an old link, a bookmark) opens Settings instead.
  const currentTab = tab && showsTab(tab) ? tab : 'settings';
  const isLogsTab = currentTab === 'logs';
  const tabListRef = useRef<HTMLDivElement>(null);

  // Runs again when the access answer arrives: the strip doesn't exist while it loads, and a link to a tab
  // a member also sees (`?tab=system`) leaves `currentTab` unchanged once it renders.
  useEffect(() => {
    if (hubAccessPending) {
      return;
    }
    const active = tabListRef.current?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    if (currentTab && typeof active?.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [currentTab, hubAccessPending]);

  const handleTabChange = (newTab: string) => {
    setSearchParams({ tab: newTab });
  };

  // Wait for the answer rather than flash an owner's tabs at a member, or a member's at an owner.
  if (hubAccessPending) {
    return <div>{t('SETTINGS_NETWORK_LOADING')}</div>;
  }

  return (
    <div className="flex h-full min-w-0 flex-col">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Tabs value={currentTab} onValueChange={handleTabChange} className="flex h-full min-h-0 min-w-0 w-full flex-1 flex-col">
          <div ref={tabListRef} className="mx-auto flex w-full min-w-0 max-w-5xl justify-center">
            {/* One strip, not six tabs plus a "More" dropdown. The dropdown hid the
                active tab, lied to the tablist about how many tabs exist, and stopped
                arrow-key focus. The eight labels fit this column, so they stay centered
                and do not scroll: overflow-x-auto painted a scrollbar for the active
                tab's shadow and shifted the row off center. Below the md breakpoint the
                same labels are wider than a phone, so that pane still scrolls inside
                the strip instead of widening the page. */}
            <TabsList className="w-full min-w-0 max-w-full justify-center overflow-x-hidden border border-border/50 bg-card/50 max-md:justify-start max-md:overflow-x-auto max-md:[scrollbar-width:none] max-md:[&::-webkit-scrollbar]:hidden">
              <TabsTrigger value="settings">{t('COMMON_SETTINGS')}</TabsTrigger>
              <TabsTrigger value="security">{t('COMMON_SECURITY')}</TabsTrigger>
              {manageHub && <TabsTrigger value="appstores">{t('COMMON_APP_STORES')}</TabsTrigger>}
              {manageHub && <TabsTrigger value="network">{t('COMMON_NETWORK')}</TabsTrigger>}
              {manageHub && <TabsTrigger value="ai">{t('COMMON_AI')}</TabsTrigger>}
              {manageHub && <TabsTrigger value="mcp">{t('COMMON_MCP')}</TabsTrigger>}
              <TabsTrigger value="system" className="relative">
                {t('COMMON_SYSTEM')}
                {waitingUpdate && <UpdateDot version={waitingUpdate} className="right-1 top-1" />}
              </TabsTrigger>
              {manageHub && <TabsTrigger value="logs">{t('COMMON_LOGS')}</TabsTrigger>}
            </TabsList>
          </div>
          <div
            className={cn(
              'page-scroller-edge-3 relative min-h-0 min-w-0 flex-1 overflow-x-hidden py-3 pl-3',
              isLogsTab ? 'overflow-hidden' : 'overflow-y-auto',
            )}
            data-testid="settings-scroll-container"
            data-page-scroller="settings"
          >
            <div className={cn('mx-auto w-full min-w-0', isLogsTab ? 'h-full max-w-none' : 'max-w-5xl')}>
              <TabsContent value="settings">
                {currentTab === 'settings' && (
                  <Suspense fallback={<div>{t('SETTINGS_NETWORK_LOADING')}</div>}>
                    <UserSettingsContainer initialValues={userSettings} publicHubHostname={publicHubHostname} manageHub={manageHub} />
                  </Suspense>
                )}
              </TabsContent>
              <TabsContent value="security">
                {currentTab === 'security' && (
                  <Suspense fallback={<div>{t('SETTINGS_NETWORK_LOADING')}</div>}>
                    <SecurityContainer totpEnabled={Boolean(user.totpEnabled)} username={user.username} manageHub={manageHub} />
                  </Suspense>
                )}
              </TabsContent>
              <TabsContent value="appstores">
                {currentTab === 'appstores' && (
                  <Suspense fallback={<div>{t('SETTINGS_NETWORK_LOADING')}</div>}>
                    <AppStoresContainer />
                  </Suspense>
                )}
              </TabsContent>
              <TabsContent value="network">
                {currentTab === 'network' && (
                  <Suspense fallback={<div>{t('SETTINGS_NETWORK_LOADING')}</div>}>
                    <NetworkSettingsContainer section={linkedSection} />
                  </Suspense>
                )}
              </TabsContent>
              <TabsContent value="ai">
                {currentTab === 'ai' && (
                  <Suspense fallback={<div>{t('SETTINGS_NETWORK_LOADING')}</div>}>
                    <AiSettingsContainer />
                  </Suspense>
                )}
              </TabsContent>
              <TabsContent value="mcp">
                {currentTab === 'mcp' && (
                  <Suspense fallback={<div>{t('SETTINGS_NETWORK_LOADING')}</div>}>
                    <McpSettingsContainer />
                  </Suspense>
                )}
              </TabsContent>
              <TabsContent value="system">
                {currentTab === 'system' && (
                  <Suspense fallback={<div>{t('SETTINGS_NETWORK_LOADING')}</div>}>
                    <GeneralActionsContainer manageHub={manageHub} />
                    <div className="mt-6">
                      <SystemInspectorContainer />
                    </div>
                  </Suspense>
                )}
              </TabsContent>
              <TabsContent value="logs" className="mt-0 h-full">
                {currentTab === 'logs' && (
                  <Suspense fallback={<div>{t('SETTINGS_NETWORK_LOADING')}</div>}>
                    <LogsContainer />
                  </Suspense>
                )}
              </TabsContent>
            </div>
          </div>
        </Tabs>
      </div>
    </div>
  );
};
