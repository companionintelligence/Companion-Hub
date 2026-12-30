/**
 * The names of the operator's own choices in an install or settings form: who can reach the app, whether
 * the Hub login is on, its limits (`appFormSchema` in the backend, whose test keeps the two in step).
 *
 * The form holds them beside the values of the listing's fields, each under the field's `env_variable`.
 * So a field may not have one of these names: `"env_variable": "portOnNetwork", "default": true` would
 * open the app to the whole network with nobody having chosen it.
 */
export const INSTALL_CHOICE_NAMES: ReadonlySet<string> = new Set([
  'autoRestartOnDomainChange',
  'cpuLimit',
  'customDomain',
  'customDomainExpected',
  'customDomainTakeover',
  'domain',
  'enableAuth',
  'exposed',
  'exposedLocal',
  'exposureMode',
  'gatewayHostNames',
  'isVisibleOnGuestDashboard',
  'localSubdomain',
  'maxBackups',
  'mcpAccess',
  'memoryLimit',
  'openPort',
  'port',
  'portOnNetwork',
  'publicDomain',
  'publicPaths',
  'skipEnv',
  'skipPull',
  'skipRun',
]);
