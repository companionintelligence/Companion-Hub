import { HttpStatus } from '@nestjs/common';
import { ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AppUrn } from '@ci-hub/common/types';
import { TranslatableError } from '@/common/error/translatable-error';
import { SETTINGS_READ_ACTION } from '@/core/portal/app-read-actions';
import type { HubAction } from '@/core/portal/hub-actions';
import type { ActorCheckContext, LifecycleActor } from '@/core/portal/lifecycle-actor';
import { assertHubManageAllowed } from '@/core/portal/hub-manage-verdict';
import type { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { ApiKeyCapability } from '@/modules/api-keys/api-key.capabilities';
import type { ApiKeyContext } from '@/modules/api-keys/api-key.service';
import type { AppLifecycleService } from '@/modules/app-lifecycle/app-lifecycle.service';
import { formatToolError, formatToolSuccess } from './mcp-error.handler';
import { isMarkedCallToolResult, toWireCallToolResult } from './mcp-call-tool-result';
import { mcpAdminCallContext, mcpCallContext } from './mcp-call-context';
import { McpToolNotFoundError, McpToolRegistry } from './mcp-tool-registry.service';

/** Capability of the authenticated key for the in-flight MCP request. Fails closed to read-only. */
export function mcpCallerCapability(): ApiKeyCapability {
  return mcpCallContext.getStore()?.capability ?? 'read';
}

/**
 * Whether the in-flight tool call is a signed-in operator's run from the Hub UI's tool runner
 * (`/api/mcp-admin`), rather than an agent's key. Fails closed: anything that did not come through
 * that route — a key of any capability, or a call whose context was lost — is not an operator.
 */
export function mcpCallerIsOperator(): boolean {
  return mcpAdminCallContext.getStore() !== undefined;
}

/**
 * Who a lifecycle tool acts as for `action`, in the in-flight call: the signed-in person behind an
 * `/api/mcp-admin` run, or the `/api/mcp` key — which, when it is a managed one, may do anything on its
 * own app and on the others as far as its capability reaches (`AppLifecycleService.actorMay`), and acts
 * as the person who created it when it is not. The capability is the one this request's key was
 * resolved with, so a change made in Settings applies from the next call.
 *
 * A call that names neither is refused, the way {@link mcpCallerCapability} fails closed. Reading "no
 * key" as an unmanaged key is how the admin runner, which never has one, reached every app with no
 * grant check (CI-Hub#1397).
 */
/**
 * Whether the in-flight caller may read the values a person typed into `appUrn`: its install form
 * (the stored `app.config`) and its own env and compose overrides. Those hold passwords and API keys.
 *
 * An app's own MCP key reads its own app's. Another app's key may look after an app (start it, read
 * its logs) without them, so it needs `full`, which only an organization owner or admin gives. A key a
 * person made acts as that person, and the operator console is a person: both keep what their grant
 * lets them read.
 */
export function mcpCallerMayReadSettingValues(appUrn: AppUrn): boolean {
  if (mcpAdminCallContext.getStore() !== undefined) {
    return true;
  }
  const key = mcpCallContext.getStore();
  if (!key || key.ownerAppUrn === null) {
    return true;
  }
  return key.ownerAppUrn === appUrn || key.capability === 'full';
}

export function mcpCallerLifecycleActor(action: HubAction): LifecycleActor {
  const actorFor = mcpAdminCallContext.getStore();

  if (actorFor) {
    return actorFor(action);
  }

  const key = mcpCallContext.getStore();

  if (key) {
    return { kind: 'mcp', ownerAppUrn: key.ownerAppUrn, createdByUserId: key.createdByUserId, capability: key.capability };
  }

  throw new TranslatableError('APP_ACTION_GRANT_DENIED', { action }, HttpStatus.FORBIDDEN);
}

/**
 * Refuse the in-flight caller `action` on `appUrn` unless the lifecycle's actor gate admits it.
 *
 * For a tool on one app whose own service cannot ask that gate: a service the lifecycle module
 * itself depends on, or one serving app routes that assert no grant, where a required actor would
 * change what those routes allow. Such a tool asks here, first, before it reads or changes anything.
 * `context` marks what the check is for where the verb cannot say, as `assertActorMay` takes it.
 */
export async function assertMcpCallerMay(
  lifecycle: Pick<AppLifecycleService, 'assertActorMay'>,
  appUrn: AppUrn,
  action: HubAction,
  context?: ActorCheckContext,
): Promise<void> {
  await lifecycle.assertActorMay(mcpCallerLifecycleActor(action), appUrn, action, context);
}

/**
 * Whether the in-flight caller gets `appUrn`'s setting values: they may read values at all
 * ({@link mcpCallerMayReadSettingValues}) and, when the caller is a person, may change its settings.
 */
export async function mcpCallerGetsSettingValues(lifecycle: Pick<AppLifecycleService, 'assertActorMay'>, appUrn: AppUrn): Promise<boolean> {
  return (
    mcpCallerMayReadSettingValues(appUrn) &&
    (await assertMcpCallerMay(lifecycle, appUrn, SETTINGS_READ_ACTION).then(
      () => true,
      () => false,
    ))
  );
}

/**
 * Refuse the in-flight `/api/mcp` key `toolName`, a Hub-wide tool, unless the person who created the key
 * may change what applies to the whole Hub. It is the question `HubManagerGuard` asks of a request, asked
 * about the key's creator on every call (`MarketplaceWhoIsService.hubManageVerdictFor`), with the same
 * refusals: 403 for a member, 503 when the Portal can't say.
 *
 * A managed app key or a key nobody is recorded as creating (minted by the CLI or before v0.2.70)
 * has nobody whose role can be checked. They get a code of their own, `HUB_MANAGE_KEY_REISSUE_REQUIRED`:
 * only a key an owner or admin creates can reach these tools.
 */
export async function assertMcpKeyMayManageHub(whois: Pick<MarketplaceWhoIsService, 'hubManageVerdictFor'>, toolName: string): Promise<void> {
  const key = mcpCallContext.getStore();
  const intlParams = { tool: toolName };

  // No key means the request context was lost; that is nobody, as for `mcpCallerCapability`.
  if (!key) {
    throw new TranslatableError('HUB_MANAGE_ROLE_REQUIRED', intlParams, HttpStatus.FORBIDDEN);
  }
  const creator = keyCreator(key);
  if (creator === null) {
    throw new TranslatableError('HUB_MANAGE_KEY_REISSUE_REQUIRED', intlParams, HttpStatus.FORBIDDEN);
  }

  assertHubManageAllowed(await whois.hubManageVerdictFor(creator), intlParams);
}

/**
 * The person whose role decides a key's Hub-wide tools, or `null` when there is none. A managed key acts
 * for its app, so it has none even if a creator were recorded on it. `ApiKeyService.resolve` already
 * drops one, but this gate doesn't lean on that.
 */
function keyCreator(key: Pick<ApiKeyContext, 'ownerAppUrn' | 'createdByUserId'>): number | null {
  return key.ownerAppUrn === null ? key.createdByUserId : null;
}

/**
 * Whether `tools/list` keeps the Hub-wide tools for the in-flight `/api/mcp` key. Answered from the Hub's
 * own records (`MarketplaceWhoIsService.storedHubManageVerdictFor`), never the Portal, so listing doesn't
 * wait on it or fail while it is down: when those records can't tell, the tools are listed and the call
 * asks the Portal, answering 503 if it still can't say.
 */
export async function mcpKeyMayListHubWide(whois: Pick<MarketplaceWhoIsService, 'storedHubManageVerdictFor'>): Promise<boolean> {
  const key = mcpCallContext.getStore();
  const creator = key ? keyCreator(key) : null;

  if (creator === null) {
    return false;
  }

  return (await whois.storedHubManageVerdictFor(creator)) !== 'refused';
}

/** Shared tools/call path for v1 and v2 Hub MCP servers. */
export async function invokeRegistryTool(
  registry: McpToolRegistry,
  logger: LoggerService,
  whois: Pick<MarketplaceWhoIsService, 'hubManageVerdictFor'>,
  toolName: string,
  toolArgs: Record<string, unknown>,
): Promise<CallToolResult> {
  const start = Date.now();
  try {
    const result = await registry.callTool(toolName, toolArgs, {
      capability: mcpCallerCapability(),
      assertMayManageHub: (tool) => assertMcpKeyMayManageHub(whois, tool),
    });
    // An app tool's own result (hub_call_app_tool) keeps its content items and isError.
    const wire = isMarkedCallToolResult(result) ? toWireCallToolResult(result) : (formatToolSuccess(result) as CallToolResult);
    logger.info('MCP tool call', toolName, `${Date.now() - start}ms`, wire.isError ? 'isError' : 'ok');
    return wire;
  } catch (error) {
    const durationMs = Date.now() - start;
    if (error instanceof McpToolNotFoundError) {
      logger.warn('MCP tool call rejected (unknown tool)', toolName, `${durationMs}ms`);
      throw new McpError(ErrorCode.InvalidParams, error.message);
    }
    logger.warn('MCP tool call failed', toolName, `${durationMs}ms`);
    const appUrn = toolArgs.appUrn as string | undefined;
    return formatToolError(error, appUrn) as CallToolResult;
  }
}
