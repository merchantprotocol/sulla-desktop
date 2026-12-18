// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TwilioError } from '@pkg/agent/integrations/twilio/TwilioError';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import type { TwilioWorker } from '@pkg/agent/tools/twilio/TwilioWorker';
import { getChatCompletionsServer } from '@pkg/main/chatCompletionsServer';
import type { ToolSession } from '@pkg/main/mcpToolSessions';
import type { TwilioToolSessionResolver } from '@pkg/main/TwilioToolSessionResolver';
import type { RelayToolExecutionContext } from '@pkg/runtime/relayProtocol';
import { configuredVaultBrokerProvider } from '@pkg/vault-broker';

const TWILIO_CONTAINER_DENIAL = 'twilio_container_isolation_unavailable';

export type RelayedToolExecutionContext = RelayToolExecutionContext & {
  on_server?:               boolean;
  task_index?:              number;
  tool_session_generation?: string;
};

export interface BoundRelayedTwilioCall {
  readonly state:   ToolSession['state'] | undefined;
  readonly cleanup: () => void;
}

export interface RelayTwilioExecutionGuardPorts {
  readonly createResolver?: () => Promise<Pick<TwilioToolSessionResolver, 'bindForwarded'>>;
}

/**
 * Enforces TwilioToolSessionResolver verification for remote relayed and local tunneled
 * Twilio tool calls. Local calls must carry `iss === 'sulla-desktop'` and an out-of-band
 * Desktop container tool session; cloud/remote calls discard any local tool session.
 */
export class RelayTwilioExecutionGuard {
  constructor(private readonly ports: RelayTwilioExecutionGuardPorts = {}) {}

  async bindForwarded(
    worker: unknown,
    resolvedName: string,
    ctx: RelayedToolExecutionContext,
    signal: AbortSignal,
    localToolSession?: string,
    accountId?: string,
  ): Promise<BoundRelayedTwilioCall> {
    const twilioWorker = worker as TwilioWorker;
    if (typeof twilioWorker?.bindTwilioCaller !== 'function') {
      throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: Twilio executor cannot verify its caller.`);
    }

    const sanitizedCtx = RelayTwilioExecutionGuard.stripSmuggledSessionId(ctx);
    const isRemote = sanitizedCtx?.on_server === true;
    const normalizedLocalSession = isRemote ? undefined : this.normalizeLocalToolSession(localToolSession);

    if (!isRemote) {
      if (sanitizedCtx?.iss !== 'sulla-desktop') {
        throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: local relayed Twilio calls require a sulla-desktop issuer.`);
      }
      if (!normalizedLocalSession) {
        throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: local relayed Twilio calls require a verified Desktop container tool session.`);
      }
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
      const resolver = await this.resolveSessionResolver();
      const state = await resolver.bindForwarded(
        twilioWorker,
        resolvedName,
        isRemote ? undefined : normalizedLocalSession,
        sanitizedCtx as ToolExecutionContext,
        callController.signal,
        accountId,
      );
      return { state, cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  static stripSmuggledSessionId(ctx: RelayedToolExecutionContext): RelayedToolExecutionContext {
    if (!ctx || typeof ctx !== 'object' || !('tool_session_id' in ctx)) {
      return ctx;
    }
    const sanitized: Record<string, unknown> = { ...(ctx as unknown as Record<string, unknown>) };
    delete sanitized.tool_session_id;
    return sanitized as unknown as RelayedToolExecutionContext;
  }

  private normalizeLocalToolSession(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 && trimmed === raw ? raw : undefined;
  }

  private async resolveSessionResolver(): Promise<Pick<TwilioToolSessionResolver, 'bindForwarded'>> {
    if (this.ports.createResolver) {
      return this.ports.createResolver();
    }
    const [{ TwilioToolSessionResolver: Resolver }, { getMCPServerHost }, { AgentAwarenessPolicy }] =
      await Promise.all([
        import('@pkg/main/TwilioToolSessionResolver'),
        import('@pkg/main/MCPServerHost'),
        import('@pkg/agent/services/AgentAwarenessPolicy'),
      ]);
    return new Resolver(
      getMCPServerHost(),
      configuredVaultBrokerProvider,
      () => this.readApiToken(),
      new AgentAwarenessPolicy(),
    );
  }

  private readApiToken(): string | null {
    try {
      return getChatCompletionsServer().getApiToken();
    } catch {
      return null;
    }
  }
}
