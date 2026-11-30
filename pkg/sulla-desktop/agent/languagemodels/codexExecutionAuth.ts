// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { usesContainerVaultAuthority, type ProviderCliBridgeLease } from '../../vault-broker';
import { getPendingCredential } from '../../main/firstRun/pendingCredentials';
import { FirstRunMemoryCustody } from '../services/oauth/custody/FirstRunMemoryCustody';
import { ensureCodexAuthFile, extractChatgptAccountId } from '../util/codexAuthFile';
import { createGuestCodexBrokerLease } from './codexGuestBrokerLease';
import { createCodexPendingMemoryBridge } from './codexPendingMemoryBridge';
import { AuthExpired, ProviderFailure, RoutingUnavailable, legacyProviderFailure } from './failures';
import Logging from '@pkg/utils/logging';

import type { BaseThreadState } from '../nodes/Graph';

export type CodexExecutionAuthKind = 'guest-auth-file' | 'container-broker-lease' | 'pending-memory-bridge';

/**
 * How a guest `codex exec` gets authenticated for this spawn — chosen and
 * validated before the process starts, never discovered mid-run. Exactly one
 * of GuestAuthFile (legacy custody; ~/.codex/auth.json, nothing to export
 * here), ContainerBrokerLease (vault authority; opaque bridge) or
 * PendingMemoryBridge (first run in legacy non-vault mode only) applies to a
 * given spawn. Vault-authority first-run credentials are promoted before a
 * broker lease is created.
 */
export interface CodexExecutionAuth {
  readonly kind: CodexExecutionAuthKind;
  /** Exported into the guest shell before `exec codex …`. Empty for guest-auth-file. */
  readonly environment: Readonly<Record<string, string>>;
  /** Appended as `-c <override>` codex CLI args. Empty for guest-auth-file. */
  readonly codexConfigOverrides: readonly string[];
  /**
   * Pod id the provider bridge records model output and retry status under.
   * VM runs have no container runtime, so this is how their stall clock sees
   * relayed reasoning. Undefined for guest-auth-file (no bridge).
   */
  readonly podId?: string;
  /** Releases the bridge lease, if any. Safe to call more than once. */
  dispose(): void;
}

const NO_BRIDGE_AUTH: CodexExecutionAuth = Object.freeze({
  kind:                 'guest-auth-file',
  environment:          Object.freeze({}),
  codexConfigOverrides: Object.freeze([]),
  dispose() { /* nothing to release */ },
});

function fromLease(kind: 'container-broker-lease' | 'pending-memory-bridge', lease: ProviderCliBridgeLease): CodexExecutionAuth {
  let disposed = false;
  return {
    kind,
    environment:          lease.config.environment,
    codexConfigOverrides: lease.config.codexConfigOverrides ?? [],
    podId:                lease.podId,
    dispose() {
      if (disposed) return;
      disposed = true;
      lease.revoke();
      lease.close().catch(() => { /* already closing */ });
    },
  };
}

/**
 * Resolve exactly one execution auth for a Codex spawn. Never returns a
 * value that lets the caller spawn without a validated credential path —
 * every failure here is a typed ProviderFailure instead of a generic Error,
 * so it reaches the user as a specific, actionable message instead of a late
 * opaque CLI crash.
 */
export async function resolveCodexExecutionAuth(input: {
  conversationId: string;
  state?:         BaseThreadState;
}): Promise<CodexExecutionAuth> {
  const mapped = (input.state?.metadata as any)?.workerModelRoute && !(input.state?.metadata as any)?.workerModelChatOverride;
  const turnTiming = (input.state as any)?.__turnTiming;
  const runId = typeof turnTiming?.runId === 'string' ? turnTiming.runId : String((input.state?.metadata as any)?.runId || '') || undefined;
  const bridgeTiming = {
    runId,
    turnTiming,
    getTimingContext: () => {
      const current = (input.state as any)?.__turnTiming;
      const currentRunId = String(current?.runId || (input.state?.metadata as any)?.runId || runId || '');
      return {
        runId: currentRunId,
        turnTiming: current ?? (currentRunId === runId ? turnTiming : undefined),
      };
    },
    logTiming: (message: string) => Logging.perf.log(message),
  };
  const vaultAuthority = usesContainerVaultAuthority();
  const pending = getPendingCredential('codex');
  if (pending && !mapped) {
    if (vaultAuthority) {
      // The vault-authority path must own the provider credential before any
      // provider lease exists. A failed promotion is final for this attempt:
      // do not fall back to the pending-memory bridge.
      try {
        await new FirstRunMemoryCustody().ensureCodexAccountInVault();
      } catch (err) {
        if (err instanceof ProviderFailure) throw err;
        throw legacyProviderFailure('codex', err);
      }
    } else {
      // Legacy mode still needs its first-run bridge until Story B/D moves all
      // consumers to vault leases. It is never selected when vault authority
      // is enabled.
      if (typeof pending.values.access_token !== 'string' || !pending.values.access_token) {
        throw new AuthExpired('codex', { cause: new Error('First-run Codex sign-in has no access token') });
      }
      const idToken = typeof pending.values.id_token === 'string' ? pending.values.id_token : undefined;
      const chatgptAccountId = extractChatgptAccountId(idToken);
      if (!chatgptAccountId) {
        throw new RoutingUnavailable('codex', { cause: new Error('First-run Codex sign-in has no ChatGPT account routing claim') });
      }
      try {
        const lease = await createCodexPendingMemoryBridge({ accessToken: pending.values.access_token, chatgptAccountId }, { ...input, ...bridgeTiming });
        return fromLease('pending-memory-bridge', lease);
      } catch (err) {
        if (err instanceof ProviderFailure) throw err;
        throw legacyProviderFailure('codex', err);
      }
    }
  }

  if (vaultAuthority) {
    try {
      const lease = await createGuestCodexBrokerLease({ ...input, ...bridgeTiming });
      return fromLease('container-broker-lease', lease);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/routing claim/i.test(message)) throw new RoutingUnavailable('codex', { cause: err });
      if (err instanceof ProviderFailure) throw err;
      throw legacyProviderFailure('codex', err);
    }
  }

  if (mapped) throw new RoutingUnavailable('codex', { cause: new Error('Mapped workers require the subscription vault connection.') });
  const ok = await ensureCodexAuthFile();
  if (!ok) {
    throw new AuthExpired('codex', { cause: new Error('No Codex credentials configured. Sign in with ChatGPT via Integrations → OpenAI Codex.') });
  }
  return NO_BRIDGE_AUTH;
}
