// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import {
  ProviderCliBridgeService,
  type BrokerClaims,
  type BrokerExecuteRequest,
  type ProviderCliBridgeLease,
  type ToolExecutionContext,
} from '../../vault-broker';

import { getMCPServerHost } from '@pkg/main/MCPServerHost';
import { getDesktopDeviceId } from '@pkg/main/deviceIdentity';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import Logging from '@pkg/utils/logging';

import type { BaseThreadState } from '../nodes/Graph';
import type { TurnTimingProviderRequestSink } from '../services/TurnTiming';

/** Short-lived caller claims; renewed on every bridge request while the process lives. */
const CONTEXT_TTL_S = 300;

export interface PendingCodexTokens {
  accessToken:      string;
  chatgptAccountId: string;
}

/**
 * First-run-only Codex execution path. The ChatGPT session that just signed
 * in is read from the encrypted runtime-Postgres pending store (see
 * FirstRunMemoryCustody / main/firstRun/pendingCredentials.ts). The vault is
 * deliberately not in this write/read path. This hands the guest Codex
 * CLI the exact opaque-capability shape vault-broker/providerCliBridge.ts
 * gives container runs (a random bridge token and a scoped relay path), but
 * resolves the upstream ChatGPT call directly against the in-memory tokens
 * instead of a vault credential lookup — the guest never sees the bearer or
 * the account id, only the capability.
 */
export async function createCodexPendingMemoryBridge(
  tokens: PendingCodexTokens,
  input: { conversationId: string; state?: BaseThreadState; runId?: string; turnTiming?: TurnTimingProviderRequestSink; getTimingContext?: () => { runId: string; turnTiming?: TurnTimingProviderRequestSink } | undefined; logTiming?: (message: string) => void },
): Promise<ProviderCliBridgeLease> {
  if (!tokens.accessToken) throw new Error('Codex pending-memory bridge requires an access token');
  firstRunTrace('codex', 'pending-memory bridge started', { providerId: 'codex', accountId: 'first-run', status: 'started' });

  const metadata = (input.state?.metadata ?? {}) as { agentId?: string; wsChannel?: string; orgId?: string };
  const turnTiming = input.turnTiming ?? ((input.state as any)?.__turnTiming as TurnTimingProviderRequestSink | undefined);
  const runId = input.runId || turnTiming?.runId || String((input.state?.metadata as any)?.runId || '') || crypto.randomUUID();
  const deviceId = await getDesktopDeviceId();
  const baseContext: ToolExecutionContext = {
    v:                1,
    iss:              'sulla-desktop',
    aud:              'sulla-tools',
    sub:              `first-run:${ deviceId }`,
    org_id:           metadata.orgId,
    agent_id:         metadata.agentId ?? metadata.wsChannel ?? 'sulla',
    pod_id:           `sulla-guest-codex-firstrun-${ crypto.randomUUID() }`,
    device_id:        deviceId,
    thread_id:        input.conversationId,
    job_id:           `guest-firstrun-${ crypto.randomUUID() }`,
    credential_scope: { integration_id: 'codex', account_id: 'first-run' },
    scopes:           [],
    iat:              Math.floor(Date.now() / 1_000),
    exp:              Math.floor(Date.now() / 1_000) + CONTEXT_TTL_S,
    jti:              crypto.randomUUID(),
    request_id:       crypto.randomUUID(),
  };
  const renewed = (): ToolExecutionContext => {
    const now = Math.floor(Date.now() / 1_000);
    return { ...baseContext, iat: now, exp: now + CONTEXT_TTL_S };
  };

  const toBrokerClaims = (ctx: ToolExecutionContext): BrokerClaims => {
    if (!ctx.sub || !ctx.agent_id || !ctx.pod_id) {
      throw new Error('Codex pending-memory bridge requires verified subject, agent_id, and pod_id claims');
    }
    return {
      sub: ctx.sub, agent_id: ctx.agent_id, pod_id: ctx.pod_id, org_id: ctx.org_id,
      thread_id: ctx.thread_id, job_id: ctx.job_id, workflow_execution_id: ctx.workflow_execution_id,
      credential_scope: ctx.credential_scope,
    };
  };

  // No vault exists yet, so there is nothing for a real broker to resolve an
  // injection field against. This stub plays the same role a configured
  // LocalVaultBrokerClient plays for a container run — it is the only place
  // the real bearer and chatgpt-account-id are read — but it injects them
  // from the decrypted current-process cache instead of a vault credential.
  const broker = {
    requestFor: (ctx: ToolExecutionContext, request: Omit<BrokerExecuteRequest, 'claims'>): BrokerExecuteRequest => ({ ...request, claims: toBrokerClaims(ctx) }),
    executeProviderStream: async(
      request: BrokerExecuteRequest,
      signal: AbortSignal | undefined,
      _callId: string,
      onRequestSent?: () => void,
    ): Promise<Response> => {
      // The bridge owns callId for turn/timing correlation; never send this
      // internal label to ChatGPT. Keep the request-start timing hook used by
      // the vault-backed transport before dispatching the direct first-run call.
      onRequestSent?.();
      return fetch(request.url, {
        method: request.method,
        headers: {
          ...request.headers,
          'content-type':       'application/json',
          authorization:        `Bearer ${ tokens.accessToken }`,
          'chatgpt-account-id': tokens.chatgptAccountId,
        },
        body: JSON.stringify(request.body),
        signal,
      });
    },
  };

  try {
    const lease = await new ProviderCliBridgeService().create({
      context:        renewed(),
      provider:       'codex',
      accountId:      'first-run',
      runId,
      turnTiming,
      getTimingContext: input.getTimingContext ?? (() => {
        const current = (input.state as any)?.__turnTiming as TurnTimingProviderRequestSink | undefined;
        const currentRunId = String(current?.runId || (input.state?.metadata as any)?.runId || runId);
        return { runId: currentRunId, turnTiming: current ?? (currentRunId === runId ? turnTiming : undefined) };
      }),
      logTiming:      input.logTiming ?? (message => Logging.perf.log(message)),
      advertisedHost: new URL(getMCPServerHost().getVmReachableUrl()).hostname,
      broker,
    });
    firstRunTrace('codex', 'pending-memory bridge ready', { providerId: 'codex', accountId: 'first-run', status: 'success' });
    return lease;
  } catch (error) {
    firstRunTrace('codex', 'pending-memory bridge failed', { providerId: 'codex', accountId: 'first-run', status: 'bridge_start_failed', error });
    throw error;
  }
}
