import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAppContext } from '@/context/app-context';
import { UpdateDot } from '@/components/update-dot/update-dot';
import { useHubAccess } from '@/lib/hooks/use-hub-access';
import { useWaitingUpdate } from '@/lib/hooks/use-waiting-update';
import { cn } from '@/lib/utils';
import { Bot, Cable, FileText, Monitor, Network, Settings, ShieldCheck, Store } from 'lucide-react';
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

const SETTINGS_TABS = [
  { value: 'settings', label: 'COMMON_SETTINGS', icon: Settings },
  { value: 'security', label: 'COMMON_SECURITY', icon: ShieldCheck },
  { value: 'appstores', label: 'COMMON_APP_STORES', icon: Store },
  { value: 'network', label: 'COMMON_NETWORK', icon: Network },
  { value: 'ai', label: 'COMMON_AI', icon: Bot },
  { value: 'mcp', label: 'COMMON_MCP', icon: Cable },
  { value: 'system', label: 'COMMON_SYSTEM', icon: Monitor },
  { value: 'logs', label: 'COMMON_LOGS', icon: FileText },
] as const;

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
          <div ref={tabListRef} className="flex min-w-0 justify-center px-1 pt-2">
            {/* Safe centering keeps both ends reachable when translated labels overflow the strip. */}
            <TabsList
              aria-label={t('COMMON_SETTINGS')}
              className="h-auto w-full min-w-0 max-w-5xl justify-center-safe gap-1 overflow-x-auto rounded-lg border border-hairline bg-card shadow-sm max-lg:[scrollbar-width:none] max-lg:[&::-webkit-scrollbar]:hidden"
            >
              {SETTINGS_TABS.filter(({ value }) => showsTab(value)).map(({ value, icon: Icon, label }) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  className="relative min-h-10 shrink-0 gap-ci-icon-gap rounded-md px-3 font-semibold hover:bg-primary/10 focus-visible:ring-offset-0 data-[state=active]:bg-button-primary data-[state=active]:text-button-primary-foreground"
                >
                  <Icon className="size-ci-icon-size shrink-0" aria-hidden />
                  {t(label)}
                  {value === 'system' && waitingUpdate && <UpdateDot version={waitingUpdate} className="right-1 top-1" />}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <div
            className={cn(
              'page-scroller-edge-1 relative min-h-0 min-w-0 flex-1 overflow-x-hidden py-ci-section-gap ps-1',
              isLogsTab ? 'overflow-hidden' : 'overflow-y-auto',
            )}
            data-testid="settings-scroll-container"
            data-page-scroller="settings"
          >
            <div className={cn('mx-auto w-full min-w-0 [&>[role=tabpanel]]:mt-0', isLogsTab ? 'h-full max-w-none' : 'max-w-5xl')}>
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
