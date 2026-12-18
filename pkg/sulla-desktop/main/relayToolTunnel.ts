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
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import type { TwilioWorker } from '@pkg/agent/tools/twilio/TwilioWorker';
import { getChatCompletionsServer } from '@pkg/main/chatCompletionsServer';
import { getDesktopDeviceId } from '@pkg/main/deviceIdentity';
import type { ToolSession } from '@pkg/main/mcpToolSessions';
import { getCurrentUserId } from '@pkg/main/sullaCloudAuth';
import type { RelayToolExecutionContext, RelayToolResult } from '@pkg/runtime/relayProtocol';
import { RelayToolTunnel } from '@pkg/runtime/relayTunnelClient';
import { loopbackOrigin } from '@pkg/utils/instance';
import Logging from '@pkg/utils/logging';
import { usesContainerVaultAuthority, configuredVaultBrokerProvider } from '@pkg/vault-broker';

type RelayedToolExecutionContext = RelayToolExecutionContext & {
  on_server?:               boolean;
  task_index?:              number;
  tool_session_generation?: string;
  tool_session_id?:         string;
};

interface BoundRelayedTwilioCall {
  readonly state:   ToolSession['state'] | undefined;
  readonly cleanup: () => void;
}

/** Enforces TwilioToolSessionResolver verification for remote relayed and local tunneled Twilio tool calls. */
class RelayTwilioExecutionGuard {
  async bindForwarded(
    tool: unknown,
    resolvedName: string,
    ctx: RelayedToolExecutionContext,
    signal: AbortSignal,
  ): Promise<BoundRelayedTwilioCall> {
    const [{ TWILIO_CONTAINER_DENIAL, TwilioToolSessionResolver }, { getMCPServerHost }, { AgentAwarenessPolicy }] =
      await Promise.all([
        import('@pkg/main/TwilioToolSessionResolver'),
        import('@pkg/main/MCPServerHost'),
        import('@pkg/agent/services/AgentAwarenessPolicy'),
      ]);

    const twilioWorker = tool as TwilioWorker;
    if (typeof twilioWorker?.bindTwilioCaller !== 'function') {
      throw new Error(`${ TWILIO_CONTAINER_DENIAL }: Twilio executor cannot verify its caller.`);
    }

    const isRemote = ctx?.on_server === true;
    const localSessionId = this.extractLocalSessionId(ctx);
    if (!isRemote && !localSessionId) {
      throw new Error(`${ TWILIO_CONTAINER_DENIAL }: local relayed Twilio calls require a verified Desktop container tool session.`);
    }

    const callController = new AbortController();
    const onParentAbort = () => callController.abort();
    if (signal.aborted) {
      callController.abort();
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const cleanup = () => {
      signal.removeEventListener('abort', onParentAbort);
      callController.abort();
    };

    try {
      const resolver = new TwilioToolSessionResolver(
        getMCPServerHost(),
        configuredVaultBrokerProvider,
        () => this.readApiToken(),
        new AgentAwarenessPolicy(),
      );
      const state = await resolver.bindForwarded(
        twilioWorker,
        resolvedName,
        isRemote ? undefined : localSessionId,
        ctx as ToolExecutionContext,
        callController.signal,
      );
      return { state, cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  private extractLocalSessionId(ctx: RelayedToolExecutionContext | undefined): string | undefined {
    const raw = ctx?.tool_session_id;
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 && trimmed === raw ? raw : undefined;
  }

  private readApiToken(): string | null {
    try {
      return getChatCompletionsServer().getApiToken();
    } catch {
      return null;
    }
  }
}

const console = Logging.background;
export async function executeThroughRegistry(
  ctx: RelayedToolExecutionContext,
  category: string,
  toolName: string,
  args: unknown,
  signal: AbortSignal,
): Promise<RelayToolResult> {
  // Relay requests carry an explicit category capability. Resolve within that
  // category only so a same-named tool in another category can never execute.
  const resolvedName = toolRegistry.resolveRegisteredName(category, toolName);
  if (!resolvedName) {
    return { success: false, error: { code: 'tool_not_found', message: `Tool ${ category }/${ toolName } not registered` } };
  }
  // Tool instances carry mutable state, approval signals, and verified caller
  // identity. A cached singleton lets concurrent calls overwrite each other.
  const tool = await toolRegistry.createTool(resolvedName);
  const registered = ctx.thread_id ? GraphRegistry.get(ctx.thread_id)?.state : undefined;
  new ToolSessionChatTransport().attachToVerifiedThread(tool, ctx.thread_id, registered);
  const executionTarget = toolRegistry.getExecutionTarget(resolvedName);
  const wsChannel = typeof registered?.metadata?.wsChannel === 'string' && registered.metadata.wsChannel.trim()
    ? registered.metadata.wsChannel.trim()
    : undefined;
  const isolatedState = {
    ...(registered ?? {}),
    toolExecutionContext: ctx,
    metadata:             {
      ...(registered?.metadata ?? {}),
      threadId:             ctx.thread_id ?? registered?.metadata?.threadId ?? '',
      conversationId:       ctx.thread_id ?? registered?.metadata?.conversationId ?? '',
      ...(wsChannel ? { wsChannel } : {}),
      toolExecutionContext: ctx,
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
      const bound = await new RelayTwilioExecutionGuard().bindForwarded(tool, resolvedName, ctx, signal);
      verifiedTwilioState = bound.state;
      twilioCleanup = bound.cleanup;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Twilio relay authorization failed.';
      const code = message.startsWith('twilio_container_isolation_unavailable:')
        ? 'twilio_container_isolation_unavailable'
        : 'twilio_authorization_failed';
      return { success: false, error: { code, message } };
    }
  } else {
    tool.approvalSignal = signal;
    tool.executionContext = ctx;
  }
  try {
    const containerRuntime = containerRuntimeForForwardedExecution(ctx, executionTarget);
    const state = category === 'twilio'
      ? (verifiedTwilioState ?? isolatedState)
      : (containerRuntime ? isolatedState : (registered ?? isolatedState));
    const result = containerRuntime
      ? await withAgentContainerRuntime(containerRuntime, () => tool.invoke(args, state))
      : await tool.invoke(args, state);
    return result.success
      ? { success: true, result: result.result }
      : {
        success: false,
        error:   {
          code:    result.errorCode ?? 'desktop_tool_failed',
          message: result.error ?? (typeof result.result === 'string' ? result.result : 'Desktop tool failed'),
        },
      };
  } catch (error) {
    if (error instanceof ToolInputValidationError) {
      return { success: false, error: { code: 'invalid_tool_input', message: error.message } };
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
    execute:       (ctx, category, toolName, args, signal) => executeThroughRegistry(
      { ...ctx, on_server: true },
      category,
      toolName,
      args,
      signal,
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
    execute: (ctx, category, toolName, args, signal) => executeThroughRegistry(
      { ...ctx, on_server: false },
      category,
      toolName,
      args,
      signal,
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
