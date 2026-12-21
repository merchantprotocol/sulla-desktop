// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import jwt from 'jsonwebtoken';

import { containerRuntimeForForwardedExecution, withAgentContainerRuntime } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { GraphRegistry } from '@pkg/agent/services/GraphRegistry';
import { toolRegistry } from '@pkg/agent/tools';
import { ToolSessionChatTransport } from '@pkg/agent/tools/ToolSessionChatTransport';
import { ToolInputValidationError } from '@pkg/agent/tools/base';
import { getChatCompletionsServer } from '@pkg/main/chatCompletionsServer';
import { getDesktopDeviceId } from '@pkg/main/deviceIdentity';
import type { ToolSession } from '@pkg/main/mcpToolSessions';
import { RelayTwilioExecutionGuard, type RelayedToolExecutionContext } from '@pkg/main/RelayTwilioExecutionGuard';
import { getCurrentUserId } from '@pkg/main/sullaCloudAuth';
import type { RelayToolResult } from '@pkg/runtime/relayProtocol';
import { RelayToolTunnel, type RelayToolExecuteContext } from '@pkg/runtime/relayTunnelClient';
import { loopbackOrigin } from '@pkg/utils/instance';
import Logging from '@pkg/utils/logging';
import { usesContainerVaultAuthority, configuredVaultBrokerProvider } from '@pkg/vault-broker';

const console = Logging.background;

export type RelayToolExecutionTransport = 'cloud' | 'local';

export interface RelayToolRegistryExecuteContext extends RelayToolExecuteContext {
  readonly transportOrigin?: RelayToolExecutionTransport;
}

export async function executeThroughRegistry(
  ctx: RelayedToolExecutionContext,
  category: string,
  toolName: string,
  args: unknown,
  signal: AbortSignal,
  context?: RelayToolRegistryExecuteContext,
): Promise<RelayToolResult> {
  const sanitizedCtx = RelayTwilioExecutionGuard.stripSmuggledSessionId(ctx);
  if (category === 'integration_proxy' && toolName === 'request') {
    // Derive `on_server` strictly from verified relay/caller transport identity —
    // never trust or copy an unsigned `on_server` field from the request payload.
    const transportOnServer = context?.transportOrigin === 'cloud'
      ? true
      : context?.transportOrigin === 'local'
        ? false
        : undefined;
    const verifiedCaller: RelayedToolExecutionContext = { ...sanitizedCtx };
    delete verifiedCaller.on_server;

    const outcome = await getChatCompletionsServer().getIntegrationProxyExecutionHandler().executeForwarded({
      rawArgs:           args,
      rawCallerContext:  verifiedCaller,
      callerKind:        'relay',
      transportOnServer,
      fallbackRequestId: verifiedCaller.request_id,
      dispatchSignal:    signal,
      humanWaitScope:    context?.humanWaitScope,
    });
    if (outcome.ok) {
      return { success: true, result: outcome.result };
    }
    return {
      success: false,
      error:   {
        code:    outcome.errorCode ?? 'proxy_failed',
        message: outcome.errorMessage ?? 'Generic integration proxy failed',
        details: { httpStatus: outcome.status },
      },
    };
  }
  // Relay requests carry an explicit category capability. Resolve within that
  // category only so a same-named tool in another category can never execute.
  const resolvedName = toolRegistry.resolveRegisteredName(category, toolName);
  if (!resolvedName) {
    return { success: false, error: { code: 'tool_not_found', message: `Tool ${ category }/${ toolName } not registered` } };
  }
  // Tool instances carry mutable state, approval signals, and verified caller
  // identity. A cached singleton lets concurrent calls overwrite each other.
  const tool = await toolRegistry.createTool(resolvedName);
  if (context?.humanWaitScope) {
    tool.humanWaitScope = context.humanWaitScope;
  }
  const registered = sanitizedCtx.thread_id ? GraphRegistry.get(sanitizedCtx.thread_id)?.state : undefined;
  new ToolSessionChatTransport().attachToVerifiedThread(tool, sanitizedCtx.thread_id, registered);
  const executionTarget = toolRegistry.getExecutionTarget(resolvedName);
  const wsChannel = typeof registered?.metadata?.wsChannel === 'string' && registered.metadata.wsChannel.trim()
    ? registered.metadata.wsChannel.trim()
    : undefined;
  const isolatedState = {
    ...(registered ?? {}),
    toolExecutionContext: sanitizedCtx,
    metadata:             {
      ...(registered?.metadata ?? {}),
      threadId:             sanitizedCtx.thread_id ?? registered?.metadata?.threadId ?? '',
      conversationId:       sanitizedCtx.thread_id ?? registered?.metadata?.conversationId ?? '',
      ...(wsChannel ? { wsChannel } : {}),
      toolExecutionContext: sanitizedCtx,
      options:              {
        ...(registered?.metadata?.options ?? {}),
        abort: { signal },
      },
    },
  };
  let twilioCleanup: (() => void) | undefined;
  let verifiedTwilioState: ToolSession['state'] | undefined;
  if (category === 'twilio') {
    try {
      const localToolSession = sanitizedCtx.on_server === true ? undefined : context?.localToolSession;
      const bound = await new RelayTwilioExecutionGuard().bindForwarded(
        tool,
        resolvedName,
        sanitizedCtx,
        signal,
        localToolSession,
      );
      verifiedTwilioState = bound.state;
      twilioCleanup = bound.cleanup;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Twilio relay authorization failed.';
      const code = message.startsWith('twilio_container_isolation_unavailable:')
        ? 'twilio_container_isolation_unavailable'
        : 'twilio_authorization_failed';
      return { success: false, error: { code, message, details: { httpStatus: 403 } } };
    }
  } else {
    tool.approvalSignal = signal;
    tool.executionContext = sanitizedCtx;
  }
  try {
    const containerRuntime = containerRuntimeForForwardedExecution(sanitizedCtx, executionTarget);
    const state = category === 'twilio'
      ? (verifiedTwilioState ?? isolatedState)
      : (containerRuntime ? isolatedState : (registered ?? isolatedState));
    const result = containerRuntime
      ? await withAgentContainerRuntime(containerRuntime, () => tool.invoke(args, state))
      : await tool.invoke(args, state);
    if (result.success) {
      return { success: true, result: result.result };
    }
    const failure = result as typeof result & { status?: unknown; retryAfter?: unknown };
    const httpStatus = typeof failure.status === 'number' && Number.isInteger(failure.status) && failure.status >= 400 && failure.status <= 599
      ? failure.status
      : undefined;
    const retryAfter = typeof failure.retryAfter === 'string' && /^\d{1,15}$/.test(failure.retryAfter)
      && Number.isSafeInteger(Number(failure.retryAfter)) && Number(failure.retryAfter) > 0
      ? String(Number(failure.retryAfter))
      : undefined;
    const details = (httpStatus !== undefined || retryAfter !== undefined)
      ? {
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      }
      : undefined;
    const defaultCode = category === 'twilio'
      ? (httpStatus === 429 ? 'twilio_rate_limited' : 'twilio_request_failed')
      : 'desktop_tool_failed';
    return {
      success: false,
      error:   {
        code:    result.errorCode ?? defaultCode,
        message: result.error ?? (typeof result.result === 'string' ? result.result : 'Desktop tool failed'),
        ...(details ? { details } : {}),
      },
    };
  } catch (error) {
    if (error instanceof ToolInputValidationError) {
      return { success: false, error: { code: 'invalid_tool_input', message: error.message, details: { httpStatus: 400 } } };
    }
    throw error;
  } finally {
    twilioCleanup?.();
  }
}

let cloudTunnel: RelayToolTunnel | null = null;
let localTunnel: RelayToolTunnel | null = null;

async function getRelayUserId(): Promise<string> {
  return process.env.SULLA_SERVER_USER_ID?.trim() || await getCurrentUserId();
}

/** Starts only for a joined/configured server. With no relay config Desktop is unchanged. */
export function startRelayToolTunnel(): RelayToolTunnel | null {
  const relayUrl = process.env.SULLA_RELAY_URL?.trim() ?? '';
  const deviceToken = process.env.SULLA_RELAY_DEVICE_TOKEN?.trim() ?? '';
  if (!relayUrl || !deviceToken) return null;
  cloudTunnel ??= new RelayToolTunnel({
    relayUrl,
    deviceToken,
    deviceId:      getDesktopDeviceId,
    currentUserId: getRelayUserId,
    execute:       (ctx, category, toolName, args, signal, context) => executeThroughRegistry(
      { ...ctx, on_server: true },
      category,
      toolName,
      args,
      signal,
      { localToolSession: undefined, humanWaitScope: context?.humanWaitScope, transportOrigin: 'cloud' },
    ),
    operationTypes: (_category, name) => {
      const registered = toolRegistry.resolveRegisteredName(_category, name);
      return registered ? toolRegistry.getOperationTypes(registered) : [];
    },
    log:           console,
  });
  cloudTunnel.start();
  return cloudTunnel;
}

export function stopRelayToolTunnel(): void {
  cloudTunnel?.stop();
  cloudTunnel = null;
}

/**
 * Connect Desktop out to the relay running beside sulla-tools in the Sulla VM. This
 * preserves the real Desktop/controller owner without requiring an inbound
 * container-to-host address or a static host mapping.
 */
export async function startLocalToolTunnel(): Promise<RelayToolTunnel> {
  if (localTunnel) return localTunnel;
  const secret = getChatCompletionsServer().getApiToken();
  if (!secret) throw new Error('Local tool relay cannot start before the Desktop API token is ready');
  const deviceId = await getDesktopDeviceId();
  const userId = usesContainerVaultAuthority()
    ? await configuredVaultBrokerProvider.getLocalVaultPrincipalId()
    : await getRelayUserId();
  if (!userId) throw new Error('Local tool relay requires an authenticated owner identity');
  localTunnel = new RelayToolTunnel({
    relayUrl: loopbackOrigin('http', 30126),
    // Mint on every connection. A long-lived Desktop process can reconnect
    // after the previous relay credential expires without a restart.
    deviceToken: () => jwt.sign({
      sub: userId,
      device_id: deviceId,
      aud: 'sulla-relay-device',
    }, secret, { algorithm: 'HS256', expiresIn: '15m' }),
    deviceId: () => Promise.resolve(deviceId),
    currentUserId: () => Promise.resolve(userId),
    execute: (ctx, category, toolName, args, signal, context) => executeThroughRegistry(
      { ...ctx, on_server: false },
      category,
      toolName,
      args,
      signal,
      {
        ...(context?.localToolSession !== undefined ? { localToolSession: context.localToolSession } : {}),
        ...(context?.humanWaitScope ? { humanWaitScope: context.humanWaitScope } : {}),
        transportOrigin: 'local',
      },
    ),
    operationTypes: (category, name) => {
      const registered = toolRegistry.resolveRegisteredName(category, name);
      return registered ? toolRegistry.getOperationTypes(registered) : [];
    },
    log: console,
  });
  localTunnel.start();
  return localTunnel;
}

export function stopLocalToolTunnel(): void {
  localTunnel?.stop();
  localTunnel = null;
}
