import { Injectable, type OnModuleInit } from '@nestjs/common';
import { AppLifecycleService } from '@/modules/app-lifecycle/app-lifecycle.service';
import { castAppUrn } from '@/common/helpers/app-helpers';
import { MAX_PUBLIC_PATHS } from '@ci-hub/common/schemas';
import { mcpCallerLifecycleActor } from '../mcp-tool-call';
import { McpToolRegistry } from '../mcp-tool-registry.service';

const urnProp = { type: 'string', description: 'App identifier in appName:storeSlug format' } as const;

/**
 * The Hub's own fields of an app's install and settings form (`appFormSchema`), named so an agent can
 * see them. The app's own settings are keyed by the `env_variable` of its form fields, so the schema
 * stays open for them.
 */
const appFormProperties = {
  port: { type: 'integer', minimum: 1024, maximum: 65535, description: 'Host port the app is published on' },
  exposureMode: {
    type: 'string',
    enum: ['local', 'cloudflare', 'tailscale'],
    description: 'Where the app is reachable: local is This machine only, cloudflare is Public web, tailscale is the Private VPN',
  },
  openPort: { type: 'boolean', description: 'Also publish the host port (always on for local)' },
  portOnNetwork: { type: 'boolean', description: 'Publish the host ports on every network interface, not only 127.0.0.1' },
  enableAuth: { type: 'boolean', description: 'Put the Hub login in front of the app (on unless turned off)' },
  publicPaths: {
    type: 'array',
    maxItems: MAX_PUBLIC_PATHS,
    items: { type: 'string', maxLength: 128, pattern: '^(?:/[A-Za-z0-9._~-]+)+/?$' },
    description: 'Paths served without the Hub login, such as "/webhook"',
  },
  localSubdomain: { type: 'string', pattern: '^[a-zA-Z0-9-]{1,63}$', description: 'Subdomain the app is served under' },
  publicDomain: { type: 'string', description: 'Domain the app is served under on Public web' },
  isVisibleOnGuestDashboard: { type: 'boolean', description: 'Show the app on the guest dashboard' },
  maxBackups: { type: 'integer', minimum: 0, maximum: 100, description: 'Backups to keep for this app' },
  cpuLimit: { type: 'string', description: 'CPU limit, such as "1.5"' },
  memoryLimit: { type: 'string', description: 'Memory limit, such as "2g"' },
  autoRestartOnDomainChange: { type: 'boolean', description: 'Restart the app when its custom domain connects' },
  customDomain: {
    type: 'string',
    description:
      "One of the organization's custom domains to serve the app on, or an empty string for the platform address. " +
      'Leave it out unless you are changing the custom domain.',
  },
  customDomainTakeover: {
    type: 'boolean',
    description: 'With customDomain, take the custom domain off whatever app serves it now. Leave it out otherwise.',
  },
  customDomainExpected: {
    type: 'string',
    description:
      'With customDomain set to an empty string, the custom domain the app is served on now (app.customDomain from hub_get_app). ' +
      'A release that names another, or none, is refused.',
  },
} as const;

/** Why a form naming a custom domain needs more than a 'write' key. */
const customDomainRule =
  "Naming a customDomain or customDomainTakeover makes the call destructive and requires a 'full'-capability key; " +
  'changing which custom domain the app uses also takes an organization owner or admin, so an agent key is refused for that.';

/**
 * R2-HUBHOSTESCAPE-6: whether this call reaches for one of the organization's custom domains.
 *
 * `customDomain` retargets a customer-facing hostname at this app — including one a sibling Hub in
 * the organization is currently serving — and `''` is the equally consequential other direction,
 * "park it back on the platform hostname", which takes a domain off whatever app has it. Both are
 * `!== undefined`, which is also exactly how the service reads the field: absent means "said
 * nothing", anything present is an instruction.
 *
 * `customDomainTakeover` trips the gate on its own, even though `customDomainColumns` drops an
 * unaccompanied one today. What this predicate answers is which authority the CALL is reaching for,
 * and that answer must not depend on a parsing rule three modules away staying true.
 *
 * Why the gate lives here as well as in the service: `AppLifecycleService` gates every call on its
 * named actor (CI-Hub#1397). There an unmanaged key acts with the grants and role of the person who
 * created it, a key nobody is recorded as creating keeps its per-app reach on every app, and a
 * managed key may change only its own app and operate the others. The service refuses any form that
 * CHANGES which custom domain the app serves unless the person behind the call is an organization
 * owner or admin (R2-HUBDOMAINS-1); a form that names the field and moves nothing still reaches it.
 * So a form carrying either field stays destructive here: it still takes a 'full' key or an operator
 * confirmation.
 */
function claimsCustomDomain(params: Record<string, unknown>): boolean {
  const form = params.form as Record<string, unknown> | undefined;
  return form?.customDomain !== undefined || form?.customDomainTakeover !== undefined;
}

@Injectable()
export class AppLifecycleTools implements OnModuleInit {
  constructor(
    private readonly appLifecycleService: AppLifecycleService,
    private readonly registry: McpToolRegistry,
  ) {}

  onModuleInit() {
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_install_app',
      access: 'write',
      // R2-HUBHOSTESCAPE-6: installing is an ordinary 'write', but an install form that names a
      // custom domain is a domain takeover wearing an install's clothes. See claimsCustomDomain.
      isDestructive: claimsCustomDomain,
      description: 'Install an app from a configured app store. Returns a requestId to track progress.',
      inputSchema: {
        type: 'object',
        properties: {
          appUrn: urnProp,
          form: {
            type: 'object',
            description: `Optional install config: the fields below and the app's own form fields, keyed by env_variable. ${customDomainRule}`,
            properties: appFormProperties,
            additionalProperties: true,
          },
        },
        required: ['appUrn'],
      },
      handler: (p) => this.installApp(p as { appUrn: string; form?: Record<string, unknown> }),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_start_app',
      access: 'write',
      description: 'Start a stopped app. Returns a requestId.',
      inputSchema: { type: 'object', properties: { appUrn: urnProp }, required: ['appUrn'] },
      handler: (p) => this.startApp(p as { appUrn: string }),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_stop_app',
      access: 'write',
      description: 'Stop a running app gracefully. Returns a requestId.',
      inputSchema: { type: 'object', properties: { appUrn: urnProp }, required: ['appUrn'] },
      handler: (p) => this.stopApp(p as { appUrn: string }),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_restart_app',
      access: 'write',
      description: 'Restart a running app. Returns a requestId.',
      inputSchema: { type: 'object', properties: { appUrn: urnProp }, required: ['appUrn'] },
      handler: (p) => this.restartApp(p as { appUrn: string }),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_uninstall_app',
      access: 'write',
      destructive: true, // ISSUE-MCP-2: removes the app and, with deleteAllData, deletes its data volumes.
      description:
        'Uninstall an app. Keeps its data unless deleteAllData is true. Returns a requestId. Uninstalling the shared CI Memory provider (ci-memory:ci-marketplace) is rejected with the list of still-connected apps unless force is true.',
      inputSchema: {
        type: 'object',
        properties: {
          appUrn: urnProp,
          deleteAllData: {
            type: 'boolean',
            description:
              "Delete Docker volumes, app data, the app's user config AND its stored backups (default false). With this set, a successful uninstall leaves nothing to restore from. Left out or false, the data, its user config and its backups stay for a reinstall.",
          },
          force: {
            type: 'boolean',
            description:
              'Required to uninstall the shared CI Memory provider while other apps are still connected. Forcing disconnects every consumer and, with deleteAllData, irrecoverably deletes the shared memory store. Default false.',
          },
        },
        required: ['appUrn'],
      },
      handler: (p) => this.uninstallApp(p as { appUrn: string; deleteAllData?: boolean; force?: boolean }),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_reset_app',
      access: 'write',
      destructive: true, // ISSUE-MCP-2: wipes all app data back to defaults.
      description:
        'Reset an app to its default state, removing all data. Returns a requestId. Resetting the shared CI Memory provider (ci-memory:ci-marketplace) is rejected with the list of still-connected apps unless force is true.',
      inputSchema: {
        type: 'object',
        properties: {
          appUrn: urnProp,
          force: {
            type: 'boolean',
            description:
              'Required to reset the shared CI Memory provider while other apps are still connected. Forcing disconnects every consumer and irrecoverably erases the shared memory store. Default false.',
          },
        },
        required: ['appUrn'],
      },
      handler: (p) => this.resetApp(p as { appUrn: string; force?: boolean }),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_update_app',
      access: 'write',
      destructive: true, // ISSUE-MCP-2: in-place upgrade (agent can skip the pre-update backup) → possible data loss.
      description: 'Update an app to the latest version. Optionally skip backup. Returns a requestId.',
      inputSchema: {
        type: 'object',
        properties: { appUrn: urnProp, performBackup: { type: 'boolean', description: 'Backup before updating (default true)' } },
        required: ['appUrn'],
      },
      handler: (p) => this.updateApp(p as { appUrn: string; performBackup?: boolean }),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_update_app_config',
      access: 'write',
      isDestructive: claimsCustomDomain, // R2-HUBHOSTESCAPE-6: the same form, on an app that already exists.
      description: 'Update an app configuration (port, domain, env vars). Returns a requestId.',
      inputSchema: {
        type: 'object',
        properties: {
          appUrn: urnProp,
          form: {
            type: 'object',
            description:
              "The app's settings: the fields below and the app's own form fields, keyed by env_variable. The form replaces the saved one, " +
              'so send the current values (hub_get_app returns them in app.config) with your changes. Left out, the port, exposure, login, ' +
              `guest dashboard and custom domain settings keep what the app has. ${customDomainRule}`,
            properties: appFormProperties,
            additionalProperties: true,
          },
        },
        required: ['appUrn', 'form'],
      },
      handler: (p) => this.updateAppConfig(p as { appUrn: string; form: Record<string, unknown> }),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_update_all_apps',
      access: 'write',
      destructive: true, // ISSUE-MCP-2: bulk mutation across every installed app.
      description: 'Update all installed apps to their latest versions.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: () => this.updateAllApps(),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_start_all_apps',
      access: 'write',
      description: 'Start all installed apps.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: () => this.startAllApps(),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_stop_all_apps',
      access: 'write',
      destructive: true, // ISSUE-MCP-2: bulk mutation — stops every running app at once.
      description: 'Stop all running apps.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: () => this.stopAllApps(),
    });
    this.registry.register({
      category: 'App Lifecycle',
      name: 'hub_restart_all_apps',
      access: 'write',
      destructive: true, // ISSUE-MCP-2: bulk mutation — restarts every running app at once.
      description: 'Restart all running apps.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: () => this.restartAllApps(),
    });
  }

  /*
   * Each lifecycle call below names its actor through `mcpCallerLifecycleActor` — the calling key, or
   * the signed-in person behind an admin-runner call — and the SERVICE decides what that admits
   * (CI-Hub#1397).
   */
  async installApp(params: { appUrn: string; form?: Record<string, unknown> }) {
    const appUrn = castAppUrn(params.appUrn);
    const actor = mcpCallerLifecycleActor('install');
    const form = params.form ?? {};
    const validation = await this.appLifecycleService.validateAppConfig(appUrn, form);
    if (!validation.valid) {
      return {
        error: true,
        message: `Install config invalid: ${validation.errors.map((e) => e.label).join(', ')}`,
        errors: validation.errors,
      };
    }
    return this.appLifecycleService.installApp({ appUrn, form, actor });
  }
  async startApp(params: { appUrn: string }) {
    return this.appLifecycleService.startApp({ appUrn: castAppUrn(params.appUrn), actor: mcpCallerLifecycleActor('start') });
  }
  async stopApp(params: { appUrn: string }) {
    return this.appLifecycleService.stopApp({ appUrn: castAppUrn(params.appUrn), actor: mcpCallerLifecycleActor('stop') });
  }
  async restartApp(params: { appUrn: string }) {
    return this.appLifecycleService.restartApp({ appUrn: castAppUrn(params.appUrn), actor: mcpCallerLifecycleActor('restart') });
  }
  async uninstallApp(params: { appUrn: string; deleteAllData?: boolean; force?: boolean }) {
    return this.appLifecycleService.uninstallApp({
      appUrn: castAppUrn(params.appUrn),
      deleteAllData: params.deleteAllData ?? false,
      force: params.force ?? false,
      actor: mcpCallerLifecycleActor('uninstall'),
    });
  }
  async resetApp(params: { appUrn: string; force?: boolean }) {
    return this.appLifecycleService.resetApp({
      appUrn: castAppUrn(params.appUrn),
      force: params.force ?? false,
      actor: mcpCallerLifecycleActor('reset'),
    });
  }
  async updateApp(params: { appUrn: string; performBackup?: boolean }) {
    return this.appLifecycleService.updateApp({
      appUrn: castAppUrn(params.appUrn),
      performBackup: params.performBackup ?? true,
      actor: mcpCallerLifecycleActor('update'),
    });
  }
  async updateAppConfig(params: { appUrn: string; form: Record<string, unknown> }) {
    return this.appLifecycleService.updateAppConfig({
      appUrn: castAppUrn(params.appUrn),
      form: params.form,
      actor: mcpCallerLifecycleActor('configure'),
    });
  }
  async updateAllApps() {
    return this.appLifecycleService.updateAllApps(mcpCallerLifecycleActor('update'));
  }
  async startAllApps() {
    return this.appLifecycleService.startAllApps(mcpCallerLifecycleActor('start'));
  }
  async stopAllApps() {
    return this.appLifecycleService.stopAllApps(mcpCallerLifecycleActor('stop'));
  }
  async restartAllApps() {
    return this.appLifecycleService.restartAllApps(mcpCallerLifecycleActor('restart'));
  }
}
