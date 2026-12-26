import { fetchDnsAvailability, fetchPublicWebDiagnostics, PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY, repairPublicWebRouting } from '@/lib/cloudflare-api';
import type { PublicWebDiagnosticsApp } from '@/lib/cloudflare-api';
import { formatApiError } from '@/lib/format-api-error';
import { portalConfigQueryOptions } from '@/lib/portal-config';
import type { AvailableCustomDomainsResponseDto, GetRandomPortResponse } from '@/api-client';
import { getRandomPortMutation, getDomainsOptions, getCustomDomainsOptions } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/DropdownMenu';
import { Input } from '@/components/ui/Input';
import { Switch } from '@/components/ui/Switch';
import { useAppContext } from '@/context/app-context';
import type { AppInfo, AppStatus, FormField } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Download, History, Upload } from 'lucide-react';
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { Trans, useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { Tooltip } from 'react-tooltip';
import { HintMarker } from '@/components/ui/field-hint/field-hint';
import type { AvailableDomain } from '@ci-hub/common/types';
import { buildPublicWebIdentity, sanitizeAppSubdomain, selectOfferedDomains, servedExposureMode } from '@ci-hub/common/types';
import { resolveExposureMode } from '@/modules/onboarding/helpers/agent-onboarding';
import { saveBlobAsFile, splitSavedPath } from '@/lib/save-file';
import {
  gatewayHostNameSchema,
  hostPortStaysOnLoopback,
  LAN_HOST_SUFFIXES,
  MAX_GATEWAY_HOST_NAMES,
  MAX_PUBLIC_PATHS,
  publicPathSchema,
  requiresHubLogin,
  servedOpenPort,
} from '@ci-hub/common/schemas';
import { isMemoryProviderUrn } from '@/modules/app/helpers/memory-provider';
import { isMcpOptionalOnlyInstall } from '@ci-hub/common/validation';
import {
  type LastUsedInstallConfig,
  installConfigFilename,
  parseInstallConfigJson,
  readLastUsedConfigs,
  recordLastUsedConfig,
  serializeInstallConfig,
} from '@/modules/app/lib/install-config-storage';
import { asLegacyTranslate } from '@/lib/i18n/legacy-translate';
import { isInstallFormValid, mergeFormFieldDefaults, validateAppConfig } from './form-validators';
import { HIDDEN_FIELD_TYPES } from '@ci-hub/common/validation';
import { CloudflareSubdomainField } from './cloudflare-subdomain-field';
import { domainListNoteFor } from './domain-list-note';
import { CustomDomainField } from './custom-domain-field';
import { HostnamePreviewCard } from './hostname-preview-card';
import { InstallFormField } from './install-form-field';
import { keepsPublishedDomain, preselectedPublicDomain, publicDomainToUse } from './preselected-public-domain';
import { useDnsAvailability } from './use-dns-availability';
import { McpAccessPicker } from '@/components/capability-badge/mcp-access-picker';
import { useCanGrantFull } from '@/lib/hooks/use-can-grant-full';
import { useHubAccess } from '@/lib/hooks/use-hub-access';
import type { McpAccessChoice } from '@ci-hub/common/types';

/**
 * The expected URL to warn about, or `null` when this app needs no repair.
 *
 * `action`, not `envMismatch`: a freshly bound custom domain deliberately leaves the
 * env behind until the restart the user was asked for, and that window reports
 * `envMismatch: true, action: 'ok'`. Warning on it told the operator a healthy app was
 * broken and pointed them at a repair that (now correctly) declines to touch it.
 */
const publicWebDriftUrl = (entry?: PublicWebDiagnosticsApp): string | null => {
  if (!entry) return null;
  const needsRepair = entry.action ? entry.action === 'repair' : entry.envMismatch;
  return needsRepair ? entry.computedPublicUrl : null;
};

const isHiddenFieldType = (type: FormField['type']) => HIDDEN_FIELD_TYPES.includes(type as (typeof HIDDEN_FIELD_TYPES)[number]);
const typeFilter = (field: FormField) => !isHiddenFieldType(field.type);

interface IProps {
  formFields?: FormField[];
  onSubmit: (values: FormValues) => void;
  initialValues?: { [key: string]: unknown };
  info: AppInfo;
  loading?: boolean;
  formId: string;
  appStatus?: AppStatus;
  onValidityChange?: (isValid: boolean) => void;
  /** True while the operator has changed a field away from the value the form opened with. */
  onDirtyChange?: (hasEdits: boolean) => void;
  /**
   * True from the click on the submit button until the form either shows its errors or hands its
   * values to `onSubmit`. On Public Web that includes a last DNS check, which can take seconds on a
   * slow link, so the dialog's button shows its spinner from the click instead of from the request.
   */
  onSubmittingChange?: (submitting: boolean) => void;
  editingAppUrn?: string;
  /**
   * The form edits an app that is already installed (the settings dialog), rather
   * than a new install. Such an app, when served on the Web, already has its public
   * address, so the form never swaps its domain for the one Companion Portal would
   * preselect now. See `preselectedPublicDomain`.
   */
  isEdit?: boolean;
}

export type FormValues = {
  port?: string;
  exposed: boolean;
  exposedLocal: boolean;
  exposureMode: 'local' | 'cloudflare' | 'tailscale';
  openPort: boolean;
  domain?: string;
  localSubdomain?: string;
  publicDomain?: string;
  /**
   * A connected custom domain to serve this app on, or `''` for the platform
   * address. Recorded as an intent and wired by Companion Portal after the app registers
   * — never written into the app's env directly.
   */
  customDomain?: string;
  /**
   * The operator confirmed that `customDomain` may be taken off whatever is
   * serving it now. Set only by the picker, and only after it has asked.
   */
  customDomainTakeover?: boolean;
  autoRestartOnDomainChange?: boolean;
  /**
   * The answer to the app's request for the Hub's MCP tools (`hub_integration.mcp_client`), asked on
   * install only. Later changes go through the app's Hub access section, never a settings save.
   */
  mcpAccess?: McpAccessChoice;
  /**
   * What this app was being served on when the dialog was drawn — the
   * compare-and-swap half of `customDomain: ''` (R2-HUBDOMAINS-3).
   *
   * Seeded from the row and never edited, so a release acts on the state the
   * operator was SHOWN: the dialog's `''` is submitted on every save, and a
   * domain bound in the Portal while the dialog sat open would otherwise be
   * released by a save that never mentioned it. The Hub refuses the save when
   * this no longer matches the row.
   */
  customDomainExpected?: string;
  isVisibleOnGuestDashboard?: boolean;
  enableAuth: boolean;
  /** Publish the app's host ports on every interface, with no Hub login (`publishesHostPortsOnNetwork`). */
  portOnNetwork?: boolean;
  /** Paths served without the Hub login. Edited as `publicPathsText`, which is never submitted. */
  publicPaths?: string[];
  /** More names Companion Memory answers to. Edited as `gatewayHostNamesText`, which is never submitted. */
  gatewayHostNames?: string[];
  maxBackups?: number;
  cpuLimit?: string;
  [key: string]: unknown;
};

const EMPTY_AVAILABLE_DOMAINS: AvailableDomain[] = [];
const EMPTY_CUSTOM_DOMAINS: AvailableCustomDomainsResponseDto['domains'] = [];

/** The paths in what the public-paths field holds: its raw text while edited, a list once saved. */
function publicPathList(value: unknown): string[] {
  const parts = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : [];
  return [...new Set(parts.map((part) => String(part).trim()).filter(Boolean))];
}

/** The names in what the Memory names field holds: its raw text while edited, a list once saved. */
function hostNameList(value: unknown): string[] {
  return [...new Set(publicPathList(value).map((name) => name.toLowerCase()))];
}

function buildTailscalePortHost(nodeFqdn?: string | null, port?: number | null): string | null {
  const cleanNodeFqdn = nodeFqdn?.trim();
  if (!cleanNodeFqdn || !port) {
    return null;
  }

  return `${cleanNodeFqdn}:${port}`;
}

/** Compares a form value with its stored one, treating empty as equal and `9000` as `'9000'`. */
const isSameFormValue = (a: unknown, b: unknown) => {
  const isEmpty = (v: unknown) => v === undefined || v === null || v === '';
  if (isEmpty(a) || isEmpty(b)) return isEmpty(a) && isEmpty(b);
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return String(a) === String(b);
};

export const InstallForm: React.FC<IProps> = ({
  formFields = [],
  info,
  onSubmit,
  initialValues,
  loading,
  formId,
  appStatus,
  onValidityChange,
  onDirtyChange,
  onSubmittingChange,
  editingAppUrn,
  isEdit = false,
}) => {
  const { t } = useTranslation();
  const { userSettings, isProduction, user, cloudflareAvailable, tailscaleAvailable, tailscaleNodeFqdn, tailscaleHttpsEnabled } = useAppContext();
  const { guestDashboard, maxBackups: globalMaxBackups, ciHubOrganizationSlug, ciHubDeviceSlug, domain } = userSettings;
  const globalCpuLimit = userSettings.defaultAppCpuLimit ?? '';
  const isAdvancedMode = user.advancedMode;

  const orgSlug = ciHubOrganizationSlug ? ciHubOrganizationSlug.toLowerCase().replace(/\s+/g, '-') : undefined;
  const defaultAppSubdomain = info.urn.split(':')[0] ?? info.urn;
  /*
   * The subdomain this app ROUTES on when the Local Subdomain field is empty,
   * which is not `defaultAppSubdomain`, the name a new public address starts from.
   *
   * ⚠ THE TWO DIFFER, AND ONLY THIS ONE MAY BE COMPARED AGAINST CI-CLOUD.
   * `resolveRoutingSubdomain` on the backend falls back to
   * `<appName>-<appStoreSlug>`, and that is what the bind sends and what comes
   * back as `boundAppSlug`. `defaultAppSubdomain` is the bare app name. Comparing
   * it against CI-Cloud's answer makes every app whose `localSubdomain`
   * is null (an API, MCP or restore install) read as somebody else's: the
   * picker asks the operator to confirm moving the app's own domain away from
   * itself, and drops the hint that says the save will stop serving it.
   */
  const [urnAppName = info.urn, urnAppStoreSlug = ''] = info.urn.split(':');
  const routingAppSubdomain = urnAppStoreSlug ? `${urnAppName}-${urnAppStoreSlug}` : urnAppName;

  const {
    register,
    handleSubmit,
    formState: { errors, isDirty, dirtyFields, isSubmitting },
    setValue,
    watch,
    getValues,
    setError,
    clearErrors,
    control,
    resetField,
  } = useForm<FormValues>({});
  const _watchExposed = watch('exposed', false);
  const _watchOpenPort = watch('openPort', !info.force_expose);
  const _watchExposedLocal = watch('exposedLocal', false);
  const watchLocalSubdomain = watch('localSubdomain', '');
  const watchExposureMode = watch('exposureMode');
  const watchPort = watch('port', info.port ? info.port.toString() : '');
  const watchPublicDomainRaw = watch('publicDomain');

  // Only an edit has one. An installed app stays in the mode it runs in until somebody picks another,
  // even while that mode's transport is down. `resolveExposureMode` would move a Private VPN app to
  // Public Web. It would also give a form that names no mode whatever a new install gets.
  // An app that is not exposable has no mode to keep: whatever its stored form names, a save sends it local.
  const savedExposureMode = isEdit && info.exposable ? servedExposureMode({ config: initialValues }) : undefined;
  // The app asks for the Hub's MCP tools; only an install asks back (see `mcpAccess`).
  const asksForMcpAccess = !isEdit && Boolean(info.hub_integration?.mcp_client);
  const { manageHub } = useHubAccess({ enabled: asksForMcpAccess });
  const canGrantFull = useCanGrantFull({ enabled: asksForMcpAccess && manageHub });
  const keepsPublished = keepsPublishedDomain(isEdit, savedExposureMode);
  // What an empty Subdomain field stands for. An app already on the web with no subdomain stored (API,
  // MCP, restore and older installs) is served on its routing name. Filling the field with the bare app
  // name showed a different address from the app's page and moved the app on any save (#2272).
  const fallbackSubdomain = keepsPublished ? sanitizeAppSubdomain(routingAppSubdomain) : defaultAppSubdomain;
  // Whether a value is that routing name on an app with none stored. A save sends no name for it, so what
  // stays published is `routingAppSubdomain`. The Portal keeps the underscore in a custom app's `<app>-_user`.
  const holdsRoutingName = (subdomain?: string) => keepsPublished && !initialValues?.localSubdomain && subdomain === fallbackSubdomain;
  const subdomainToCheck = (subdomain: string) => (holdsRoutingName(subdomain) ? routingAppSubdomain : subdomain);

  const availableDomainsQuery = useQuery(getDomainsOptions());
  const availableDomainsData = availableDomainsQuery.data;
  // An app on the Web keeps its own domain listed even where Companion Portal no longer offers it
  // for a new name (`ci.computer`, a full zone): that is the name it serves from. A new name is
  // offered only what Companion Portal offers.
  const currentPublicSuffix = keepsPublished ? (typeof initialValues?.publicDomain === 'string' ? initialValues.publicDomain : domain) : undefined;
  const availableDomains = useMemo(
    () => selectOfferedDomains(availableDomainsData?.domains ?? EMPTY_AVAILABLE_DOMAINS, currentPublicSuffix),
    [availableDomainsData?.domains, currentPublicSuffix],
  );
  const domainListNote = domainListNoteFor(availableDomainsQuery);
  // What the form shows, checks and saves. `undefined` until Companion Portal's list gives a new
  // name a domain: never the Hub's own as a stand-in. See `publicDomainToUse`.
  const publicDomain = publicDomainToUse({
    chosen: watchPublicDomainRaw,
    hubDomain: domain,
    keepsPublished,
    availableDomains,
    listNote: domainListNote,
  });

  const publicWebPreview = useMemo(() => {
    if (watchExposureMode !== 'cloudflare' || !orgSlug) return null;
    const hubSubdomain = ciHubDeviceSlug ? `hub-${ciHubDeviceSlug}-${orgSlug}` : undefined;
    return buildPublicWebIdentity({
      appSubdomain: watchLocalSubdomain || fallbackSubdomain,
      hubSubdomain,
      orgSlug,
      // The root only fills out the name while no domain is known; the address built on it is shown
      // and prefilled only once one is (`publicDomain`).
      publicDomainRoot: publicDomain || domain || 'example.com',
    });
  }, [watchExposureMode, orgSlug, watchLocalSubdomain, fallbackSubdomain, ciHubDeviceSlug, publicDomain, domain]);

  const tailscalePreviewHost = useMemo(() => {
    if (watchExposureMode !== 'tailscale') return '';
    const requestedPort = Number.parseInt(watchPort || '', 10);
    return buildTailscalePortHost(tailscaleNodeFqdn, Number.isNaN(requestedPort) ? (info.port ?? null) : requestedPort) || '';
  }, [watchExposureMode, watchPort, tailscaleNodeFqdn, info.port]);

  const localPreviewHost = useMemo(() => {
    if (watchExposureMode !== 'local') return '';
    const requestedPort = Number.parseInt(watchPort || '', 10);
    const resolvedPort = Number.isNaN(requestedPort) ? info.port : requestedPort;
    return resolvedPort ? `localhost:${resolvedPort}` : 'localhost';
  }, [watchExposureMode, watchPort, info.port]);

  const suggestedAppBaseUrl = useMemo(() => {
    if (watchExposureMode === 'cloudflare') {
      return publicDomain && publicWebPreview?.publicUrl ? publicWebPreview.publicUrl.replace(/\/+$/, '') : '';
    }
    if (watchExposureMode === 'tailscale' && tailscalePreviewHost) {
      const scheme = tailscaleHttpsEnabled ? 'https' : 'http';
      return `${scheme}://${tailscalePreviewHost}`.replace(/\/+$/, '');
    }
    if (watchExposureMode === 'local' && localPreviewHost) {
      const host = localPreviewHost.startsWith('http') ? localPreviewHost : `http://${localPreviewHost}`;
      return host.replace(/\/+$/, '');
    }
    return publicWebPreview?.publicUrl?.replace(/\/+$/, '') ?? '';
  }, [watchExposureMode, publicDomain, publicWebPreview, tailscalePreviewHost, tailscaleHttpsEnabled, localPreviewHost]);

  /*
   * On the Private VPN, only the app's port on the Hub's tailnet node. With no node name (Tailscale
   * Serve turned off, or Tailscale down) or no port there is no address to show: a `tailnet:<port>`
   * stand-in or the bare node name read as one, with a copy button (CI-Hub#2654).
   */
  const previewHostname =
    watchExposureMode === 'cloudflare'
      ? (publicDomain && publicWebPreview?.hostname) || ''
      : watchExposureMode === 'tailscale'
        ? tailscalePreviewHost
        : localPreviewHost;

  /*
   * The organization's connected custom domains. Read unconditionally rather
   * than only for `exposureMode === 'cloudflare'`: the query is cached across
   * the dialog's lifetime and switching modes must not make the picker appear
   * with a request's worth of delay behind the rest of the section.
   */
  const { data: customDomainsData } = useQuery(getCustomDomainsOptions());
  const customDomains = useMemo(() => customDomainsData?.domains ?? EMPTY_CUSTOM_DOMAINS, [customDomainsData?.domains]);

  /*
   * The auto-restart switch shows only once the picker holds one of the organization's
   * domains, matched the way the picker marks one "no longer available". With no domain
   * in view it asked about nothing, and a domain connected later from the portal still
   * gets the default: a person confirms the restart. An app saved with the switch on
   * keeps it on screen, so a setting in force can always be turned off.
   */
  const savedAutoRestart = initialValues?.autoRestartOnDomainChange === true;
  const watchCustomDomain = watch('customDomain');
  const watchAutoRestart = watch('autoRestartOnDomainChange');
  const offerAutoRestart =
    watchExposureMode === 'cloudflare' &&
    customDomainsData?.supported === true &&
    (customDomains.some((entry) => entry.domain === watchCustomDomain) || savedAutoRestart);

  // A hidden switch never turns the restart on: turning it on and then clearing the
  // domain must not save a choice nobody can see any more.
  useEffect(() => {
    if (!offerAutoRestart && !savedAutoRestart && watchAutoRestart === true) {
      setValue('autoRestartOnDomainChange', false);
    }
  }, [offerAutoRestart, savedAutoRestart, watchAutoRestart, setValue]);

  /*
   * The portal's address, for the picker's link to where a domain another Hub
   * holds can be moved. Read alongside the listing rather than once such a
   * domain shows up, so the link does not arrive a request after its note.
   */
  const { data: portalConfig } = useQuery(portalConfigQueryOptions());

  const requiredFieldNames = formFields.filter((f) => f.required && !isHiddenFieldType(f.type)).map((f) => f.env_variable);
  const _watchedRequiredValues = watch(requiredFieldNames);

  // Track the previously-rendered app URN so the init effect can detect when
  // the form is reused for a different app and force-reset stale field values.
  const prevUrnRef = useRef<string | undefined>(undefined);
  const lastAutoPrefilledAppBaseUrl = useRef<Partial<Record<string, string>>>({});
  const [publicWebExpectedUrl, setPublicWebExpectedUrl] = useState<string | null>(null);
  const [isRepairingPublicWeb, setIsRepairingPublicWeb] = useState(false);
  const queryClient = useQueryClient();
  const [showAdvancedSettings, setShowAdvancedSettings] = useState(() => isMcpOptionalOnlyInstall(info));

  const mcpOptionalOnly = useMemo(() => isMcpOptionalOnlyInstall(info), [info]);
  // What the enable-auth switch shows, and submits, when the form holds no value: on. The Hub puts
  // its login in front of every route unless the operator switched it off (`requiresHubLogin`), so an
  // install, and a stored form that never decided, both have it. Only a stored `false` shows off.
  const enableAuthFallback = requiresHubLogin(undefined);
  // The host port a stored form is served on: a form with no `openPort` key (an API, MCP or onboarding
  // install) is replayed through the queue schema, which defaults it to open.
  const storedOpenPort = servedOpenPort(initialValues);
  const hasAuthSwitch = Boolean(info.exposable && info.dynamic_config);
  // The Hub login is off. Simple mode shows the "Enable authentication" switch for this too, however
  // the form got here (an import, a recently used config, the exposure buttons, or an app saved that
  // way), so nobody takes the login off an app without seeing it (#1984). Every mode counts: the login
  // guards Public Web, the local network and the Private VPN alike.
  const watchEnableAuth = watch('enableAuth');
  const loginOff = hasAuthSwitch && (watchEnableAuth ?? enableAuthFallback) === false;
  // Once shown that way the switch stays, so turning the login back on doesn't hide it.
  const [authSwitchRevealed, setAuthSwitchRevealed] = useState(false);
  useEffect(() => {
    if (loginOff) setAuthSwitchRevealed(true);
  }, [loginOff]);
  // Whether the switch is drawn. An import reads this too, to tell when it leads somewhere nobody saw.
  const authSwitchShown = hasAuthSwitch && (isAdvancedMode || showAdvancedSettings || loginOff || authSwitchRevealed);
  const watchedFormValues = watch();

  // Client-side install-config export/import + "recently used" list (no backend involved — see
  // packages/frontend/src/modules/app/lib/install-config-storage.ts for the sanitization rules).
  const importFileInputRef = useRef<HTMLInputElement>(null);
  const [recentConfigs, setRecentConfigs] = useState<LastUsedInstallConfig[]>(() => readLastUsedConfigs(info.id));

  useEffect(() => {
    setRecentConfigs(readLastUsedConfigs(info.id));
  }, [info.id]);

  /**
   * Sets the values. Returns true when they leave the app with the Hub login off while
   * the "Enable authentication" switch was hidden: the switch shows now (`loginOff`), and
   * the caller says why in its toast (#1984).
   */
  const applyImportedValues = useCallback(
    (values: Record<string, unknown>): boolean => {
      for (const [key, value] of Object.entries(values)) {
        setValue(key, value as string, { shouldDirty: true, shouldValidate: true });
      }
      return hasAuthSwitch && !authSwitchShown && (getValues('enableAuth') ?? enableAuthFallback) === false;
    },
    [setValue, getValues, enableAuthFallback, hasAuthSwitch, authSwitchShown],
  );

  // The mode a form asking for `requested` goes out on. An app that is not exposable or needs a public address offers no choice.
  const offeredExposureMode = useCallback(
    (requested: FormValues['exposureMode'] | undefined) => {
      if (!info.exposable) return 'local';
      if (info.force_expose) return 'cloudflare';
      return resolveExposureMode(requested, { cloudflareAvailable, tailscaleAvailable });
    },
    [info.exposable, info.force_expose, cloudflareAvailable, tailscaleAvailable],
  );

  /**
   * Leaves out the access settings this Hub does not offer. An exposure mode it lacks would be
   * submitted as the next mode `resolveExposureMode` finds, so a Private VPN config brought to a Hub
   * without Tailscale would go out on Public Web. A public domain Companion Portal does not list
   * for this Hub would stop the form from taking the one it preselects, and an app already on the
   * Web would save it as is.
   */
  const withoutUnofferedAccessSettings = useCallback(
    (values: Record<string, unknown>): { values: Record<string, unknown>; dropped: string[] } => {
      const { exposureMode, publicDomain } = values;
      const dropped: string[] = [];
      if (exposureMode !== undefined && offeredExposureMode(exposureMode as FormValues['exposureMode']) !== exposureMode) {
        dropped.push('exposureMode');
      }
      if (
        typeof publicDomain === 'string' &&
        availableDomains.length > 0 &&
        !availableDomains.some((entry) => entry.domain.toLowerCase() === publicDomain.trim().toLowerCase())
      ) {
        dropped.push('publicDomain');
      }
      return { values: Object.fromEntries(Object.entries(values).filter(([key]) => !dropped.includes(key))), dropped };
    },
    [offeredExposureMode, availableDomains],
  );

  const handleExportConfig = useCallback(async () => {
    const values = getValues();
    // As a save works it out: the form seeds `exposedLocal` true whatever the mode says.
    const json = serializeInstallConfig(
      info.id,
      values.exposureMode ? { ...values, exposedLocal: Boolean(info.exposable) && values.exposureMode === 'cloudflare' } : values,
      formFields,
    );
    const blob = new Blob([json], { type: 'application/json' });
    try {
      // Only the desktop app reports a path; a browser shows its own download UI.
      const savedPath = await saveBlobAsFile(installConfigFilename(info.id), blob);
      if (savedPath) {
        const { folder, file } = splitSavedPath(savedPath);
        // Sonner wraps a long path inside the card (overflow-wrap: anywhere), and the Toaster
        // keeps the \n, so the file and its folder land on separate lines.
        toast.success(t('APP_INSTALL_FORM_EXPORT_CONFIG_SAVED', { file, folder, defaultValue: 'Saved {{file}}\nto {{folder}}' }));
      }
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : t('APP_INSTALL_FORM_EXPORT_CONFIG_ERROR', { defaultValue: 'Could not save the install config.' }),
      );
    }
  }, [getValues, formFields, info.id, info.exposable, t]);

  const handleImportButtonClick = useCallback(() => {
    importFileInputRef.current?.click();
  }, []);

  const handleImportFileChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;

      let text: string;
      try {
        text = await file.text();
      } catch {
        toast.error(t('APP_INSTALL_FORM_IMPORT_CONFIG_ERROR', { defaultValue: 'Could not read that file.' }));
        return;
      }

      const result = parseInstallConfigJson(text, formFields, info.id);
      if (!result.ok) {
        toast.error(t('APP_INSTALL_FORM_IMPORT_CONFIG_ERROR', { defaultValue: 'That file is not a valid install config.' }));
        return;
      }

      const { values, dropped } = withoutUnofferedAccessSettings(result.values);
      const revealsLoginOff = applyImportedValues(values);

      const unrecognizedKeys = [...result.unrecognizedKeys, ...dropped];
      if (unrecognizedKeys.length > 0) {
        toast.error(
          t('APP_INSTALL_FORM_IMPORT_CONFIG_UNRECOGNIZED', {
            defaultValue: `Ignored ${unrecognizedKeys.length} field(s) that don't apply to this app: ${unrecognizedKeys.join(', ')}`,
            count: unrecognizedKeys.length,
            fields: unrecognizedKeys.join(', '),
          }),
        );
      }
      if (revealsLoginOff) {
        toast.warning(t('APP_INSTALL_FORM_IMPORT_CONFIG_AUTH_OFF'), { duration: 8000 });
      } else if (unrecognizedKeys.length === 0) {
        toast.success(t('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS', { defaultValue: 'Config imported.' }));
      }
    },
    [formFields, info.id, withoutUnofferedAccessSettings, applyImportedValues, t],
  );

  const handleApplyRecentConfig = useCallback(
    (entry: LastUsedInstallConfig) => {
      if (applyImportedValues(withoutUnofferedAccessSettings(entry.values).values)) {
        toast.warning(t('APP_INSTALL_FORM_RECENTLY_USED_APPLIED_AUTH_OFF'), { duration: 8000 });
      } else {
        toast.success(t('APP_INSTALL_FORM_RECENTLY_USED_APPLIED', { defaultValue: 'Applied recently used config.' }));
      }
    },
    [withoutUnofferedAccessSettings, applyImportedValues, t],
  );

  const checkDnsAvailability = useCallback(
    async (subdomain: string, selectedDomain?: string) => {
      return fetchDnsAvailability(subdomain, {
        domain: selectedDomain,
        appUrn: editingAppUrn,
      });
    },
    [editingAppUrn],
  );

  /**
   * Re-apply the app's Public Web routing without touching its configuration.
   * The drift banner used to point at Save, but nothing on the form is dirty when
   * routing alone is out of sync, so the Update button it named was greyed out and
   * the only remedies left were the CLI or a throwaway config edit (#1208).
   */
  const handleRepairPublicWeb = async () => {
    setIsRepairingPublicWeb(true);
    try {
      /*
       * Re-read the verdict before acting on it. The banner is drawn from a snapshot
       * taken when the dialog opened, and the server repairs a NAMED app on
       * `envMismatch` alone — deliberately overriding the `action: 'ok'` window that a
       * freshly bound custom domain opens. That override is meant for an operator
       * typing the app on a command line; a click on a banner that has since gone stale
       * is not the same intent, and would force the very restart the bind deferred.
       */
      const current = await fetchPublicWebDiagnostics();
      if (!current) {
        toast.error(t('APP_PUBLIC_WEB_REPAIR_ERROR'));
        return;
      }
      // `info.urn`, not `editingAppUrn`: the banner is raised from the diagnostics entry
      // matched on `info.urn`, so targeting anything else could repair a different app
      // than the one the operator is being warned about.
      const stillDrifted = publicWebDriftUrl(current.apps.find((app) => app.appUrn === info.urn));
      if (!stillDrifted) {
        setPublicWebExpectedUrl(null);
        void queryClient.invalidateQueries({ queryKey: PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY });
        toast.success(t('APP_PUBLIC_WEB_REPAIR_ALREADY_SYNCED'));
        return;
      }

      const results = await repairPublicWebRouting(info.urn);
      const outcome = results.find((result) => result.appUrn === info.urn);
      if (outcome && !outcome.success) {
        toast.error(t('APP_PUBLIC_WEB_REPAIR_ERROR'));
        return;
      }
      // No entry at all is NOT a failure: the Hub returns one per app it found drifted,
      // so an empty result means this app is already in sync — someone else repaired it,
      // or the diagnostics the banner was raised from went stale. Reporting that as an
      // error would leave a banner up that is asserting something no longer true. It is
      // not a repair either, though, so it does not get to claim one: nothing was
      // rewritten and nothing restarted.
      setPublicWebExpectedUrl(null);
      // The Public Web report is shared with the dashboard banner and the tile badge
      // under `PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY`. Without this they keep asking for a
      // restart this click already performed, for as long as the dashboard stays open.
      // Only that key: the app's own queries are refreshed by the restart's SSE event.
      void queryClient.invalidateQueries({ queryKey: PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY });
      toast.success(t(outcome ? 'APP_PUBLIC_WEB_REPAIR_SUCCESS' : 'APP_PUBLIC_WEB_REPAIR_ALREADY_SYNCED'));
    } catch (error) {
      // `formatApiError`, not a fixed string: a repair the operator has no grant for
      // comes back as APP_ACTION_GRANT_DENIED, and "check the Hub logs" would send
      // them looking for a fault that is not there.
      toast.error(formatApiError(error, asLegacyTranslate(t)));
    } finally {
      setIsRepairingPublicWeb(false);
    }
  };

  const copyToClipboard = async (text: string) => {
    const value = text.trim();
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('SETTINGS_NETWORK_COPIED'));
    } catch {
      toast.error(t('SETTINGS_GENERAL_COPY_FAILED'));
    }
  };

  // Track form validity for parent components — mirrors submit validation (defaults + field rules).
  useEffect(() => {
    if (!onValidityChange) return;

    if (info.exposable && info.dynamic_config && !watchExposureMode) {
      onValidityChange(false);
      return;
    }

    // These apps keep the name they first start with. With no domain known yet the form would save none,
    // and Companion Portal could move the app to another after that first start (`publicDomainToUse`).
    if (info.force_expose && (watchExposureMode !== 'cloudflare' || !cloudflareAvailable || !publicDomain)) {
      onValidityChange(false);
      return;
    }

    const withDefaults = mergeFormFieldDefaults(watchedFormValues as Record<string, unknown>, formFields);
    const formValues = {
      ...withDefaults,
      exposureMode: watchExposureMode,
      exposedLocal: info.exposable && watchExposureMode === 'cloudflare',
      port: watchPort || (info.port ? info.port.toString() : undefined),
    };

    if (isProduction && info.exposable && formValues.exposedLocal && info.dynamic_config && !formValues.port) {
      onValidityChange(false);
      return;
    }

    onValidityChange(isInstallFormValid(formValues, formFields, { requirePortWhenExposedLocal: isProduction }));
  }, [
    onValidityChange,
    info.exposable,
    info.dynamic_config,
    info.force_expose,
    info.port,
    cloudflareAvailable,
    publicDomain,
    watchExposureMode,
    watchPort,
    formFields,
    watchedFormValues,
    isProduction,
  ]);

  // Only fields the operator changed, and only while they differ from what the form opened with.
  // Not `isDirty`: the form has no defaultValues (the seeding effect fills it with setValue), so
  // react-hook-form compares every loaded value against an empty baseline and reports an untouched
  // settings dialog as edited — its "changes will apply" banner showed on open and Update was never
  // disabled. Derived during render: `dirtyFields` is mutated in place, so an effect keyed on it
  // alone never re-runs.
  // The routing name is what a field with nothing stored opened on, and a save sends none for it.
  // The paths box edits `publicPaths` as text, so it is compared as that list: an emptied box was
  // compared with a stored `publicPathsText` that never exists, read as unchanged, and kept Update off.
  const hasEdits = Object.keys(dirtyFields).some((key) => {
    if (key === 'publicPathsText') {
      return !isSameFormValue(publicPathList(watchedFormValues.publicPathsText), publicPathList(initialValues?.publicPaths));
    }
    if (key === 'gatewayHostNamesText') {
      return !isSameFormValue(hostNameList(watchedFormValues.gatewayHostNamesText), hostNameList(initialValues?.gatewayHostNames));
    }
    return (
      !(key === 'localSubdomain' && holdsRoutingName(watchedFormValues.localSubdomain)) &&
      !isSameFormValue(watchedFormValues[key], initialValues?.[key])
    );
  });

  useEffect(() => {
    onDirtyChange?.(hasEdits);
  }, [hasEdits, onDirtyChange]);

  useEffect(() => {
    onSubmittingChange?.(isSubmitting);
  }, [isSubmitting, onSubmittingChange]);

  useEffect(() => {
    // Detect when the form is reused for a different app so we can force-reset
    // stale values (e.g. publicDomain left over from the previous app).
    const appChanged = prevUrnRef.current !== undefined && prevUrnRef.current !== info.urn;
    prevUrnRef.current = info.urn;

    // Whether this pass may (re)seed the form. Untouched forms seed normally. A DIRTY form does
    // not — this effect depends on isDirty, so re-seeding would re-assert defaults over what the
    // operator just typed and make their input bounce back. The exception is `appChanged`: the
    // dialog reuses one form instance across apps, and edits made against the PREVIOUS app are
    // stale by definition, so a switch reseeds as if freshly rendered. Every field in this effect
    // shares the one condition — seeding some (the exposure mode) while skipping others (port,
    // openPort, enableAuth) would leave a switched-to app wearing half of its predecessor's config.
    const shouldSeed = !isDirty || appChanged;

    // A switch clears the name the previous app left, as it does the domain below. The effect after
    // this one fills in this app's own.
    if (appChanged && !initialValues?.localSubdomain) {
      resetField('localSubdomain');
    }

    if (initialValues && shouldSeed) {
      // `HIDDEN_FIELD_TYPES` fields (currently `type: 'random'`, e.g. an app's auto-generated DB
      // password) are never rendered or editable by this form — the defaults loop right below
      // and the field renderer both skip them for that reason. `initialValues` on the Edit
      // Settings flow is the app's live config (`update-settings-dialog.tsx` passes the real
      // env values), so seeding one of these into RHF state would put a live secret into
      // getValues() and therefore into Export config / the "recently used" cache, even though
      // stripSecretFields() strips it again downstream. Skipping it here means it never enters
      // form state at all — see CI-Hub #972.
      const hiddenEnvVars = new Set(formFields.filter((field) => isHiddenFieldType(field.type)).map((field) => field.env_variable));
      for (const [key, value] of Object.entries(initialValues)) {
        if (hiddenEnvVars.has(key)) continue;
        setValue(key, value as string);
      }
    }
    // A stored form can still name a route on an app that is not exposable. What watches the mode, such
    // as the suggested base URL, has to read what a save will send.
    if (shouldSeed && !info.exposable && getValues('exposureMode') && getValues('exposureMode') !== 'local') {
      setValue('exposureMode', 'local');
    }
    // Seed catalog form_field defaults into RHF so empty installs submit working env values
    // (uncontrolled defaultValue alone is easy to miss on validate/submit).
    if (shouldSeed) {
      for (const field of formFields) {
        if (isHiddenFieldType(field.type)) continue;
        if (field.default === undefined || field.default === null || String(field.default) === '') continue;
        const current = getValues(field.env_variable);
        if (current !== undefined && current !== null && current !== '') continue;
        if (initialValues?.[field.env_variable] !== undefined) continue;
        setValue(field.env_variable, field.default as string | boolean | number);
      }
    }
    if (info.force_expose) {
      setValue('openPort', false);
    }
    // Set default exposure mode and port for exposable apps
    if (info.exposable && info.dynamic_config) {
      // A new install auto-selects the first available mode: cloudflare > tailscale > local
      const defaultMode = savedExposureMode ?? offeredExposureMode(initialValues?.exposureMode as FormValues['exposureMode'] | undefined);
      if (shouldSeed) {
        setValue('exposureMode', defaultMode);
        setValue('exposedLocal', true); // backward compat
      }
      // Defaults, not overrides. These run AFTER initialValues have been applied above, so writing
      // unconditionally discarded the operator's choice — on an EDIT it reverted the stored value,
      // which is what `initialValues?.X === undefined` still guards. `shouldSeed` covers the other
      // half: without it this effect re-asserted the default the moment the form went dirty, so a
      // first attempt to turn auth off, or to set a custom port, appeared to bounce back.
      // On an EDIT the form the Hub is serving has no `openPort` key, so it is served open (see
      // `servedOpenPort`); writing the install default (closed unless local) would close the port
      // on the first save that touched anything else.
      if (shouldSeed && initialValues?.openPort === undefined) {
        setValue('openPort', isEdit ? storedOpenPort : defaultMode === 'local');
      }
      if (shouldSeed && initialValues?.enableAuth === undefined) {
        setValue('enableAuth', enableAuthFallback);
      }
      if (shouldSeed && info.port && initialValues?.port === undefined) {
        setValue('port', info.port.toString());
      }
      // An app already on the Web serves from the Hub's own domain when it saved none, so the field
      // holds it; otherwise only write it when the field hasn't been customised yet. A new name
      // waits for Companion Portal's list instead (`publicDomainToUse`): the Hub's domain is never
      // its stand-in. Either way, switching apps (appChanged) clears what the previous app left.
      const currentPD = getValues('publicDomain');
      if (!initialValues?.publicDomain) {
        if (keepsPublished) {
          if (domain && (appChanged || !currentPD || currentPD === domain)) {
            setValue('publicDomain', domain);
          }
        } else if (appChanged && currentPD) {
          resetField('publicDomain');
        }
      }
    }
  }, [
    initialValues,
    isDirty,
    getValues,
    setValue,
    formFields,
    info.urn,
    info.force_expose,
    info.exposable,
    info.dynamic_config,
    info.port,
    initialValues?.publicDomain,
    keepsPublished,
    resetField,
    offeredExposureMode,
    domain,
    enableAuthFallback,
    isEdit,
    savedExposureMode,
    storedOpenPort,
  ]);

  // Separate effect: only responsible for setting the default localSubdomain.
  // Isolated from the initialisation effect above so that typing in the
  // subdomain field does not re-run that effect and clobber user choices such
  // as exposureMode, openPort, or enableAuth.
  useEffect(() => {
    if (watchExposureMode === 'cloudflare' && info.exposable && info.dynamic_config && !watchLocalSubdomain) {
      setValue('localSubdomain', fallbackSubdomain);
    }
  }, [watchExposureMode, info.exposable, info.dynamic_config, fallbackSubdomain, watchLocalSubdomain, setValue]);

  useEffect(() => {
    if (!suggestedAppBaseUrl) return;

    for (const field of formFields) {
      if (field.type !== 'app_base_url') continue;
      if (dirtyFields[field.env_variable]) continue;

      const initialValue = initialValues?.[field.env_variable];
      if (initialValue !== undefined && initialValue !== null && initialValue !== '') continue;

      const envVar = field.env_variable;
      const currentValue = getValues(envVar) as string | undefined;
      const lastPrefilled = lastAutoPrefilledAppBaseUrl.current[envVar];
      if (currentValue && currentValue !== lastPrefilled) continue;

      if (currentValue === suggestedAppBaseUrl) continue;

      setValue(envVar, suggestedAppBaseUrl, { shouldDirty: false });
      lastAutoPrefilledAppBaseUrl.current[envVar] = suggestedAppBaseUrl;
    }
  }, [suggestedAppBaseUrl, formFields, dirtyFields, getValues, setValue, initialValues]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: info.urn is a deliberate re-run trigger — the dialog reuses one form across apps, and a switch clears the field above.
  useEffect(() => {
    if (watchExposureMode !== 'cloudflare' || availableDomains.length === 0) {
      return;
    }

    // See `preselectedPublicDomain`: a new install takes what Companion Portal
    // preselects; an installed app served on the Web, and a domain the operator
    // picked, never do.
    const next = preselectedPublicDomain({
      availableDomains,
      currentPublicDomain: getValues('publicDomain'),
      hubDomain: domain,
      dirty: Boolean(dirtyFields.publicDomain),
      isEdit,
      initialExposureMode: savedExposureMode,
    });

    if (next) {
      setValue('publicDomain', next);
    }
  }, [availableDomains, dirtyFields.publicDomain, domain, getValues, savedExposureMode, isEdit, setValue, watchExposureMode, info.urn]);

  useEffect(() => {
    if (appStatus !== 'running' || watchExposureMode !== 'cloudflare') {
      setPublicWebExpectedUrl(null);
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const data = await fetchPublicWebDiagnostics();
        if (!data) return;
        const entry = data.apps.find((app) => app.appUrn === info.urn);
        if (cancelled) return;
        setPublicWebExpectedUrl(publicWebDriftUrl(entry));
      } catch {
        if (!cancelled) setPublicWebExpectedUrl(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [appStatus, watchExposureMode, info.urn]);

  const _randomPortMutation = useMutation({
    ...getRandomPortMutation(),
    onError: (e: TranslatableError) => {
      toast.error(t(e.message, e.intlParams ?? {}));
    },
    onSuccess: (data: GetRandomPortResponse) => {
      setValue('port', data.port.toString(), { shouldDirty: true });
    },
  });

  const { isCheckingDns, dnsAvailabilityError, domainAvailabilityError } = useDnsAvailability({
    // Only once there is a domain to ask about: none while Companion Portal's list is on its way.
    enabled: info.exposable && isProduction && watchExposureMode === 'cloudflare' && Boolean(publicDomain),
    subdomain: subdomainToCheck(watchLocalSubdomain || fallbackSubdomain),
    selectedDomain: publicDomain,
    checkDnsAvailability,
    setError,
    clearErrors,
    t: asLegacyTranslate(t),
  });

  const renderField = (field: FormField) => {
    const resolvedField =
      field.type === 'app_base_url' && suggestedAppBaseUrl && !field.placeholder ? { ...field, placeholder: suggestedAppBaseUrl } : field;

    return (
      <InstallFormField
        loading={loading}
        initialValue={(initialValues ? initialValues[field.env_variable] : field.default) as string}
        register={register}
        field={resolvedField}
        control={control}
        key={field.env_variable}
        error={errors[field.env_variable]?.message}
      />
    );
  };

  const renderExposeForm = () => {
    // Hide "expose to internet" option - all apps are published via Traefik + Cloudflare Tunnel
    return null;
  };

  const renderExposureModeSelector = () => {
    const transitionalStatuses = ['installing', 'starting', 'stopping', 'updating', 'restarting', 'backing_up'];
    const isTransitional = appStatus ? transitionalStatuses.includes(appStatus) : false;

    if (!info.exposable) return null;

    return (
      <div className="mb-3">
        <span className="block text-sm font-medium mb-1">{t('APP_INSTALL_FORM_EXPOSURE_MODE')}</span>
        <Controller
          control={control}
          name="exposureMode"
          defaultValue="cloudflare"
          render={({ field: { onChange, value } }) => (
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  {
                    key: 'local',
                    label: t('APP_INSTALL_FORM_EXPOSURE_LOCAL'),
                    available: !info.force_expose,
                    tooltip: t('APP_INSTALL_FORM_EXPOSURE_PUBLIC_WEB_ONLY'),
                  },
                  {
                    key: 'tailscale',
                    label: t('COMMON_PRIVATE_VPN'),
                    available: tailscaleAvailable && !info.force_expose,
                    tooltip: info.force_expose
                      ? t('APP_INSTALL_FORM_EXPOSURE_PUBLIC_WEB_ONLY')
                      : t('APP_INSTALL_FORM_EXPOSURE_TAILSCALE_UNAVAILABLE'),
                  },
                  {
                    key: 'cloudflare',
                    label: t('APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE'),
                    available: cloudflareAvailable,
                    tooltip: t('APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE_UNAVAILABLE'),
                  },
                ] as const
              ).map((option) => {
                const isDisabled = loading || !option.available || isTransitional;
                return (
                  <div key={option.key} className="relative">
                    <button
                      type="button"
                      disabled={isDisabled}
                      data-tooltip-id={`exposure-tooltip-${option.key}`}
                      data-tooltip-content={option.available ? undefined : option.tooltip}
                      onClick={() => option.available && onChange(option.key)}
                      className={clsx(
                        'flex h-full w-full items-center justify-center rounded-md border px-3 py-2 text-sm font-medium transition-colors',
                        value === option.key
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700',
                        isDisabled && 'opacity-50 cursor-not-allowed hover:bg-white dark:hover:bg-gray-800',
                      )}
                    >
                      {option.label}
                    </button>
                    {!option.available && <Tooltip id={`exposure-tooltip-${option.key}`} className="tooltip" />}
                  </div>
                );
              })}
            </div>
          )}
        />
        {info.force_expose && <p className="mt-2 text-xs text-muted-foreground">{t('APP_INSTALL_FORM_EXPOSURE_PUBLIC_WEB_ONLY')}</p>}
        {/* Not during setup: until it is finished every other page leads back there, which closes the form and loses the answers. */}
        {!tailscaleAvailable && user.hasCompletedOnboarding && info.exposable && info.dynamic_config && !info.force_expose && (
          <p className="mt-2 text-xs text-muted-foreground">
            <Link to="/settings?tab=network" className="text-primary underline-offset-2 hover:underline">
              {t('APP_INSTALL_FORM_EXPOSURE_TAILSCALE_SETUP_LINK')}
            </Link>
          </p>
        )}
        {watchExposureMode === 'tailscale' && tailscaleAvailable && !tailscaleHttpsEnabled && (
          <p className="mt-2 text-xs text-warning">
            <Trans
              i18nKey="APP_INSTALL_FORM_EXPOSURE_TAILSCALE_HTTPS_DISABLED"
              components={{
                enableLink: (
                  // biome-ignore lint/a11y/useAnchorContent: link text is injected by Trans at runtime
                  <a
                    href="https://login.tailscale.com/admin/dns"
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium underline underline-offset-2"
                  />
                ),
              }}
            />
          </p>
        )}
      </div>
    );
  };

  const renderHostnameSettings = () => {
    if (!info.exposable) return null;

    const cloudflareSuffix = publicWebPreview
      ? publicWebPreview.hostname
          .slice(0, publicWebPreview.hostname.indexOf('.'))
          .slice(sanitizeAppSubdomain(watchLocalSubdomain || fallbackSubdomain).length + 1)
      : (orgSlug ?? domain);

    return (
      <>
        {publicWebExpectedUrl && (
          <div
            className="mb-3 rounded-md border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm text-warning"
            data-testid="public-web-drift-banner"
          >
            <p className="mb-2">{t('APP_PUBLIC_WEB_DRIFT_HINT', { url: publicWebExpectedUrl })}</p>
            {/* `type="button"`: this sits inside the config form, and a bare button
                would submit it — the one thing the drifted app does not need. */}
            <Button
              type="button"
              size="sm"
              intent="warning"
              loading={isRepairingPublicWeb}
              onClick={handleRepairPublicWeb}
              data-testid="public-web-repair-button"
            >
              {t('APP_PUBLIC_WEB_REPAIR_ACTION')}
            </Button>
          </div>
        )}
        {watchExposureMode === 'cloudflare' ? (
          <CloudflareSubdomainField
            control={control}
            availableDomains={availableDomains}
            shownDomain={publicDomain}
            cloudflareSuffix={cloudflareSuffix}
            register={register}
            loading={loading}
            localSubdomainError={errors.localSubdomain?.message || dnsAvailabilityError || undefined}
            publicDomainError={errors.publicDomain?.message || domainAvailabilityError || undefined}
            placeholder={fallbackSubdomain}
            isCheckingDns={isCheckingDns}
            domainListNote={domainListNote}
            onRetryDomainList={() => void availableDomainsQuery.refetch()}
            t={t}
          />
        ) : null}
        {/*
         * Directly under the subdomain that composes it, and ABOVE the custom
         * domain picker. This card shows the PLATFORM hostname — the address the
         * subdomain field builds — so sitting below the picker read as though it
         * were previewing the chosen custom domain, which it never is.
         */}
        {watchExposureMode === 'tailscale' && !previewHostname ? null : (
          <HostnamePreviewCard hostname={previewHostname} onCopy={copyToClipboard} title={t('COMMON_HOSTNAME')} />
        )}
        {/*
         * Only under Cloudflare exposure. A custom domain is delivered by cloning
         * this app's tunnel ingress rule, so an app that publishes no public
         * route has nothing for one to alias — offering the choice there would be
         * offering something that cannot be honoured.
         */}
        {watchExposureMode === 'cloudflare' ? (
          <CustomDomainField
            control={control}
            domains={customDomains}
            supported={customDomainsData?.supported === true}
            platformHostname={publicWebPreview?.hostname}
            /*
             * The same value the bind sends as `appSlug`, so a domain already
             * serving THIS app is recognised instead of warned about.
             *
             * ⚠ TRIMMED, because the value being compared against is. CI-Cloud's
             * `boundAppSlug` mirrors the subdomain the Hub SYNCS, which is
             * trimmed on the way out; the raw field value is not. While somebody
             * is typing in the Local Subdomain box, an untrimmed value stops
             * matching and the app's own domain briefly reads as another app's —
             * warning about a move that is not one, and dropping the
             * irreversible-release hint for a domain that is still being served.
             */
            currentAppSlug={watchLocalSubdomain?.trim() || routingAppSubdomain}
            portalUrl={portalConfig?.portalUrl}
            onTakeoverChange={(confirmed) => setValue('customDomainTakeover', confirmed)}
            loading={loading}
            t={asLegacyTranslate(t)}
          />
        ) : null}
        {/*
         * Beside the picker because it answers the question the picker raises: when a
         * domain is connected, who chooses the moment the app restarts to pick it up.
         * OFF by default — the restart makes the app briefly unavailable, so a person
         * confirms it. `offerAutoRestart` says when it is asked at all.
         */}
        {offerAutoRestart ? (
          <Controller
            control={control}
            name="autoRestartOnDomainChange"
            defaultValue={false}
            render={({ field: { onChange, value, ref, ...props } }) => (
              <Switch
                {...props}
                className="mb-3"
                ref={ref}
                checked={value ?? false}
                onCheckedChange={onChange}
                label={
                  <>
                    {t('APP_INSTALL_FORM_AUTO_RESTART_ON_DOMAIN_CHANGE')}
                    <HintMarker anchorClass="auto-restart-domain-hint" hint={t('APP_INSTALL_FORM_AUTO_RESTART_ON_DOMAIN_CHANGE_HINT')} />
                  </>
                }
              />
            )}
          />
        ) : null}
      </>
    );
  };

  const renderPortOnNetworkSwitch = () => {
    // An app that must stay on loopback gets nothing from it (`hostPortStaysOnLoopback`).
    if (hostPortStaysOnLoopback(info)) return null;
    if (!(isAdvancedMode || showAdvancedSettings || watch('portOnNetwork') === true)) return null;
    // On Private VPN the app's own port stays on 127.0.0.1 (`publishesMainPortOnNetwork`), so the label must not name it:
    // only the other ports the listing publishes (`addPorts`) open.
    const privateVpn = watchExposureMode === 'tailscale';
    let label = t('APP_INSTALL_FORM_PORT_ON_NETWORK');
    if (privateVpn) {
      label = t('APP_INSTALL_FORM_PORT_ON_NETWORK_PRIVATE_VPN');
    } else if (watchPort) {
      label = t('APP_INSTALL_FORM_PORT_ON_NETWORK_WITH_PORT', { port: watchPort });
    }

    return (
      <Controller
        control={control}
        name="portOnNetwork"
        defaultValue={false}
        render={({ field: { onChange, value, ref, ...props } }) => (
          <Switch
            {...props}
            className="mb-3"
            ref={ref}
            checked={value ?? false}
            onCheckedChange={onChange}
            label={
              <>
                {label}
                <HintMarker
                  anchorClass="port-on-network-hint"
                  hint={t(privateVpn ? 'APP_INSTALL_FORM_PORT_ON_NETWORK_HINT_PRIVATE_VPN' : 'APP_INSTALL_FORM_PORT_ON_NETWORK_HINT')}
                />
              </>
            }
          />
        )}
      />
    );
  };

  const suggestedPublicPaths = info.hub_integration?.edge_auth?.suggested_public_paths ?? [];

  const renderPublicPathsField = () => {
    // Only while the login is on: with it off, every path is already open.
    if (!hasAuthSwitch || (watchEnableAuth ?? enableAuthFallback) === false) return null;
    const current = publicPathList(watch('publicPathsText') ?? initialValues?.publicPaths);
    if (!(isAdvancedMode || showAdvancedSettings || suggestedPublicPaths.length > 0 || current.length > 0)) return null;

    return (
      <div className="mb-3">
        {suggestedPublicPaths.map((path) => (
          <Switch
            key={path}
            className="mb-2"
            checked={current.includes(path)}
            onCheckedChange={(on) => {
              const next = on ? [...current, path] : current.filter((existing) => existing !== path);
              setValue('publicPathsText', next.join(', '), { shouldDirty: true, shouldValidate: true });
            }}
            label={
              <>
                {t('APP_INSTALL_FORM_PUBLIC_PATH_SUGGESTED', { path })}
                <HintMarker anchorClass="public-path-suggested-hint" hint={t('APP_INSTALL_FORM_PUBLIC_PATH_SUGGESTED_HINT', { path })} />
              </>
            }
          />
        ))}
        <Controller
          control={control}
          name="publicPathsText"
          defaultValue={publicPathList(initialValues?.publicPaths).join(', ')}
          rules={{
            validate: (value) => {
              const paths = publicPathList(value);
              if (paths.length > MAX_PUBLIC_PATHS) return t('APP_INSTALL_FORM_PUBLIC_PATHS_TOO_MANY', { max: MAX_PUBLIC_PATHS });
              const bad = paths.find((path) => !publicPathSchema.safeParse(path).success);
              return bad ? t('APP_INSTALL_FORM_PUBLIC_PATHS_INVALID', { path: bad }) : true;
            },
          }}
          render={({ field: { onChange, value, ref, ...props } }) => (
            <Input
              {...props}
              ref={ref}
              value={typeof value === 'string' ? value : ''}
              onChange={(event) => onChange(event.target.value)}
              placeholder="/webhook, /api/events"
              label={
                <>
                  {t('APP_INSTALL_FORM_PUBLIC_PATHS')}
                  <HintMarker anchorClass="public-paths-hint" hint={t('APP_INSTALL_FORM_PUBLIC_PATHS_HINT')} />
                </>
              }
              error={typeof errors.publicPathsText?.message === 'string' ? errors.publicPathsText.message : undefined}
            />
          )}
        />
      </div>
    );
  };

  // First-party Companion Memory's gateway answers only to the names it is given (HUB_GATEWAY_ALLOWED_HOSTS,
  // which only its listing reads). Shown whatever the advanced switch says: its refusal page sends people here.
  const renderGatewayHostNamesField = () => {
    if (!isMemoryProviderUrn(info.urn)) return null;

    return (
      <div className="mb-3">
        <Controller
          control={control}
          name="gatewayHostNamesText"
          defaultValue={hostNameList(initialValues?.gatewayHostNames).join(', ')}
          rules={{
            validate: (value) => {
              const names = hostNameList(value);
              if (names.length > MAX_GATEWAY_HOST_NAMES) return t('APP_INSTALL_FORM_GATEWAY_HOST_NAMES_TOO_MANY', { max: MAX_GATEWAY_HOST_NAMES });
              for (const name of names) {
                if (gatewayHostNameSchema.safeParse(name).success) continue;
                const oneLabelSuffix = /^\.[a-z0-9-]+$/.test(name) && !LAN_HOST_SUFFIXES.includes(name);
                return t(oneLabelSuffix ? 'APP_INSTALL_FORM_GATEWAY_HOST_NAMES_TOO_WIDE' : 'APP_INSTALL_FORM_GATEWAY_HOST_NAMES_INVALID', { name });
              }
              return true;
            },
          }}
          render={({ field: { onChange, value, ref, ...props } }) => (
            <Input
              {...props}
              ref={ref}
              value={typeof value === 'string' ? value : ''}
              onChange={(event) => onChange(event.target.value)}
              placeholder="kyle-pc.fritz.box, .example.lan"
              label={
                <>
                  {t('APP_INSTALL_FORM_GATEWAY_HOST_NAMES')}
                  <HintMarker anchorClass="gateway-host-names-hint" hint={t('APP_INSTALL_FORM_GATEWAY_HOST_NAMES_HINT')} />
                </>
              }
              error={typeof errors.gatewayHostNamesText?.message === 'string' ? errors.gatewayHostNamesText.message : undefined}
            />
          )}
        />
      </div>
    );
  };

  const renderAdvancedExposureOptions = () => {
    if (!authSwitchShown) {
      return (
        <>
          {renderPublicPathsField()}
          {renderPortOnNetworkSwitch()}
          {renderGatewayHostNamesField()}
        </>
      );
    }

    return (
      <>
        <Controller
          control={control}
          name="enableAuth"
          defaultValue={enableAuthFallback}
          render={({ field: { onChange, value, ref, ...props } }) => (
            <Switch
              {...props}
              className="mb-3"
              ref={ref}
              checked={value ?? enableAuthFallback}
              onCheckedChange={onChange}
              label={
                <>
                  {t('APP_INSTALL_FORM_ENABLE_AUTH')}
                  <HintMarker anchorClass="enable-auth-hint" hint={t('APP_INSTALL_FORM_ENABLE_AUTH_HINT')} />
                  {info.hub_integration?.edge_auth?.default ? (
                    <span className="ms-2 text-sm text-muted-foreground">{t('APP_INSTALL_FORM_ENABLE_AUTH_RECOMMENDED')}</span>
                  ) : null}
                </>
              }
            />
          )}
        />
        {renderPublicPathsField()}
        {renderPortOnNetworkSwitch()}
        {renderGatewayHostNamesField()}
      </>
    );
  };

  const validate = async (values: FormValues) => {
    const exposureMode = savedExposureMode ? (values.exposureMode ?? savedExposureMode) : offeredExposureMode(values.exposureMode);
    // A setting left as it was is neither filled in nor checked again: the app already runs on it. A Hub that
    // shortened what was entered can have left it empty or below the field's minimum, and another password
    // would lock the app out of its data.
    const keepsItsValue = ({ env_variable: key }: FormField) =>
      isEdit && initialValues?.[key] !== undefined && initialValues[key] !== null && isSameFormValue(values[key], initialValues[key]);
    const withFieldDefaults: FormValues = { ...values };
    for (const field of formFields) {
      if (isHiddenFieldType(field.type) || keepsItsValue(field)) continue;
      if (field.default === undefined || field.default === null || String(field.default) === '') continue;
      const current = withFieldDefaults[field.env_variable];
      if (current === undefined || current === null || current === '') {
        withFieldDefaults[field.env_variable] = field.default;
      }
    }
    // The text the paths were typed in is not part of the form the Hub takes: it goes in as the list.
    const { publicPathsText, gatewayHostNamesText, ...withoutPathsText } = withFieldDefaults;
    const formValues = {
      ...withoutPathsText,
      exposureMode,
      exposedLocal: info.exposable && exposureMode === 'cloudflare', // backward compat
      enableAuth: withFieldDefaults.enableAuth ?? enableAuthFallback,
      // Edited as text; saved as the list it names. A form that never showed the field leaves it out.
      ...(publicPathsText === undefined ? {} : { publicPaths: publicPathList(publicPathsText) }),
      ...(gatewayHostNamesText === undefined ? {} : { gatewayHostNames: hostNameList(gatewayHostNamesText) }),
      port: withFieldDefaults.port || (info.port ? info.port.toString() : undefined),
    };

    // Set default subdomain if not provided and app is exposable
    if (info.exposable && formValues.exposureMode === 'cloudflare' && !formValues.localSubdomain) {
      formValues.localSubdomain = fallbackSubdomain;
    }

    // The domain the form shows. None while Companion Portal's list has not given one: the app then
    // names none, and Companion Portal places it, as it does any app that names none.
    if (formValues.exposureMode === 'cloudflare') {
      formValues.publicDomain = publicDomain;
    }

    const fieldsToCheck = formFields.filter((field) => !keepsItsValue(field));
    const validationErrors = validateAppConfig(formValues, fieldsToCheck, { requirePortWhenExposedLocal: isProduction });

    // In production, require port when publishing to internet (legacy path when exposedLocal set without port)
    if (isProduction && info.exposable && formValues.exposedLocal && info.dynamic_config && !formValues.port) {
      validationErrors.port = { messageKey: 'APP_INSTALL_FORM_ERROR_REQUIRED', params: { label: t('COMMON_PORT') } };
    }

    const showValidationErrors = () => {
      for (const [key, value] of Object.entries(validationErrors)) {
        if (value) {
          setError(key, { message: t(value.messageKey, value.params ?? {}) });
        }
      }

      const failingLabels = formFields
        .filter((f) => validationErrors[f.env_variable])
        .map((f) => f.label)
        .join(', ');
      toast.error(
        failingLabels
          ? t('APP_INSTALL_FORM_ERROR_INVALID_FIELDS', { fields: failingLabels, defaultValue: `Fix these fields: ${failingLabels}` })
          : t('APP_INSTALL_FORM_ERROR_INVALID'),
      );
    };

    // What the form can tell by itself it says at once. The DNS check below goes to Companion Portal
    // and takes seconds on a slow link, and its answer cannot make an invalid form valid.
    if (Object.keys(validationErrors).length > 0) {
      showValidationErrors();
      return;
    }

    // Check DNS availability synchronously if in production and exposable
    if (
      isProduction &&
      info.exposable &&
      formValues.exposureMode === 'cloudflare' &&
      formValues.exposedLocal &&
      formValues.localSubdomain &&
      formValues.publicDomain
    ) {
      if (isCheckingDns) {
        // Wait a bit for DNS check to complete
        await new Promise((resolve) => setTimeout(resolve, 600));
      }

      // If DNS check found an error, prevent submission
      if (domainAvailabilityError) {
        setError('publicDomain', { message: domainAvailabilityError });
        toast.error(domainAvailabilityError);
        return;
      }

      if (dnsAvailabilityError) {
        setError('localSubdomain', { message: dnsAvailabilityError });
        toast.error(dnsAvailabilityError);
        return;
      }
      // Perform a final DNS check before submission
      try {
        const response = await checkDnsAvailability(subdomainToCheck(formValues.localSubdomain), formValues.publicDomain);

        if (response.ok) {
          const data = await response.json();
          if (!data.available) {
            if (data.reason === 'zone_unreachable') {
              const message = typeof data.message === 'string' && data.message ? data.message : t('APP_INSTALL_FORM_ERROR_DOMAIN_UNAVAILABLE');
              setError('publicDomain', { message });
              toast.error(message);
              return;
            }

            if (typeof data.message === 'string' && data.message) {
              setError('localSubdomain', { message: data.message });
              toast.error(data.message);
              return;
            }

            validationErrors.localSubdomain = {
              messageKey: 'APP_INSTALL_FORM_ERROR_DNS_NOT_AVAILABLE',
              params: { name: formValues.localSubdomain },
            };
          }
        }
      } catch (error) {
        // If DNS check fails, allow submission (graceful degradation)
        console.warn('DNS check failed during validation, allowing submission:', error);
      }
    }

    // The DNS check can still find the subdomain taken.
    if (Object.keys(validationErrors).length > 0) {
      showValidationErrors();
      return;
    }

    // An app on the Web with no subdomain stored keeps none while the field holds its routing name. The
    // Portal publishes `<app>-_user` as it is and this name has no underscore, so sending it would move the app.
    const submitted = holdsRoutingName(formValues.localSubdomain) ? { ...formValues, localSubdomain: undefined } : formValues;

    // Client-side "recently used" cache — mirrors community-scripts.org/generator's "Last used"
    // list. Recorded at submission time (not after a backend round-trip), same as its export/copy
    // actions. Secrets are stripped inside recordLastUsedConfig before anything touches storage.
    setRecentConfigs(recordLastUsedConfig(info.id, submitted, formFields));
    onSubmit(submitted);
  };

  const onInvalid = () => {
    toast.error(t('APP_INSTALL_FORM_ERROR_INVALID'));
  };

  const hasOptionalFields = formFields.some((field) => !field.required && typeFilter(field));
  const hasAdvancedSimpleModeOptions = hasOptionalFields || (info.exposable && info.dynamic_config);
  const shouldShowAdvancedSettingsToggle = !isAdvancedMode && hasAdvancedSimpleModeOptions && !mcpOptionalOnly;
  const visibleFields =
    isAdvancedMode || showAdvancedSettings || mcpOptionalOnly
      ? formFields.filter(typeFilter)
      : formFields.filter((field) => field.required && typeFilter(field));
  const hasConfigSection =
    visibleFields.length > 0 ||
    shouldShowAdvancedSettingsToggle ||
    (guestDashboard && isAdvancedMode) ||
    isAdvancedMode ||
    isMemoryProviderUrn(info.urn);

  return (
    <form className="flex flex-col" onSubmit={handleSubmit(validate, onInvalid)} id={formId}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        {recentConfigs.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="sm">
                <History className="me-1.5 size-3.5" />
                {t('APP_INSTALL_FORM_RECENTLY_USED', { defaultValue: 'Recently used' })}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel>{t('APP_INSTALL_FORM_RECENTLY_USED', { defaultValue: 'Recently used' })}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {recentConfigs.map((entry) => (
                <DropdownMenuItem key={entry.id} onSelect={() => handleApplyRecentConfig(entry)}>
                  {new Date(entry.savedAt).toLocaleString()}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-2">
          <input ref={importFileInputRef} type="file" accept="application/json" className="hidden" onChange={handleImportFileChange} />
          <Button type="button" variant="outline" size="sm" onClick={handleImportButtonClick}>
            <Upload className="me-1.5 size-3.5" />
            {t('APP_INSTALL_FORM_IMPORT_CONFIG', { defaultValue: 'Import config' })}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={handleExportConfig}>
            <Download className="me-1.5 size-3.5" />
            {t('APP_INSTALL_FORM_EXPORT_CONFIG', { defaultValue: 'Export config' })}
          </Button>
        </div>
      </div>

      {/* Exposure mode selector — always shown when applicable, even in simple mode */}
      {info.exposable && info.dynamic_config && renderExposureModeSelector()}
      {renderHostnameSettings()}

      {/* Asked on install, outside the advanced settings: what the app's own key may do to the apps
          beside it is no detail to leave behind a toggle. "No access" is the default, so clicking
          through grants nothing. Changing it later is the app's Hub access section. */}
      {asksForMcpAccess && (
        <div className="mb-4 rounded-md border border-border/60 p-3" data-testid="install-form-mcp-section">
          <p className="text-sm font-medium">{t('APP_MCP_ACCESS_TITLE')}</p>
          <p className="mb-2 text-xs text-muted-foreground">{t('APP_MCP_ACCESS_DESC')}</p>
          <Controller
            control={control}
            name="mcpAccess"
            defaultValue="none"
            render={({ field: { onChange, value } }) => (
              <McpAccessPicker
                name="install-form"
                value={value ?? 'none'}
                onChange={onChange}
                disabled={loading || !manageHub}
                unavailable={canGrantFull ? [] : ['full']}
                unavailableHint={t('APP_MCP_ACCESS_FULL_ROLE_REQUIRED')}
              />
            )}
          />
          {!manageHub && <p className="mt-2 text-xs text-muted-foreground">{t('APP_MCP_ACCESS_MANAGER_REQUIRED')}</p>}
        </div>
      )}

      {/* Configuration section. No scroll container of its own: both dialogs that host this form
          already scroll their body, and a nested fixed-height one showed a second scrollbar. */}
      {hasConfigSection && (
        <div>
          {visibleFields.length > 0 && <h3 className="text-base font-medium  text-foreground mb-3">{t('COMMON_SETTINGS')}</h3>}
          {shouldShowAdvancedSettingsToggle && (
            <Switch
              className="mb-3"
              checked={showAdvancedSettings}
              onCheckedChange={setShowAdvancedSettings}
              label={t('APP_INSTALL_FORM_SHOW_ADVANCED_SETTINGS')}
            />
          )}
          {visibleFields.map(renderField)}
          {guestDashboard && isAdvancedMode && (
            <Controller
              control={control}
              name="isVisibleOnGuestDashboard"
              defaultValue={false}
              render={({ field: { onChange, value, ref, ...props } }) => (
                <Switch
                  className="mb-3"
                  ref={ref}
                  checked={value}
                  onCheckedChange={onChange}
                  {...props}
                  label={t('APP_INSTALL_FORM_DISPLAY_ON_GUEST_DASHBOARD')}
                />
              )}
            />
          )}
          {renderAdvancedExposureOptions()}
          {renderExposeForm()}
          {isAdvancedMode && (
            <div className="mb-3">
              <Input
                type="number"
                min={0}
                max={100}
                {...register('maxBackups', {
                  valueAsNumber: true,
                  setValueAs: (value) => (value === '' || value === null ? undefined : Number(value)),
                  min: { value: 0, message: t('APP_INSTALL_FORM_MAX_BACKUPS_ERROR_MIN') },
                  max: { value: 100, message: t('APP_INSTALL_FORM_MAX_BACKUPS_ERROR_MAX') },
                })}
                label={t('APP_INSTALL_FORM_MAX_BACKUPS')}
                error={errors.maxBackups?.message}
                placeholder={globalMaxBackups === 0 ? undefined : globalMaxBackups.toString()}
              />
              <span className="text-sm text-muted-foreground">{t('APP_INSTALL_FORM_MAX_BACKUPS_HINT', { value: globalMaxBackups })}</span>
            </div>
          )}
          {isAdvancedMode && (
            <div className="mb-3">
              <Input
                type="number"
                step="0.1"
                min="0.1"
                {...register('cpuLimit', {
                  setValueAs: (value) => (value === '' || value === null ? undefined : String(value)),
                })}
                label={t('APP_INSTALL_FORM_CPU_LIMIT')}
                error={errors.cpuLimit?.message}
                placeholder={globalCpuLimit || '1.0'}
              />
              <span className="text-sm text-muted-foreground">{t('APP_INSTALL_FORM_CPU_LIMIT_HINT')}</span>
            </div>
          )}
        </div>
      )}
    </form>
  );
};
