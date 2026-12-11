// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { ModelRecoveryPolicy } from '../../../languagemodels/ModelRecoveryPolicy';
import { CliFaultError, runWithCliFaultRecovery } from '../../../languagemodels/cliFaultRecovery';
import { AuthExpired, AuthRevoked, legacyProviderFailure } from '../../../languagemodels/failures';
import { ProviderBridgeDeniedFailure, classifyLLMFailure } from '../../../languagemodels/providerRecovery';
import { ProviderBridgeRevokedError, ProviderCliBridgeFailurePolicy, ProviderCliBridgeService } from '../../../../vault-broker/providerCliBridge';
import { VaultHealthMonitor } from '../../../../vault-broker/vaultHealth';

const policy = new ModelRecoveryPolicy();
const denied = 'Claude Code: Failed to authenticate. API Error: 403 Provider bridge request denied (provider_bridge_revoked: authorize_refused)';

describe('provider bridge denial fails fast', () => {
  it('runs a CLI whose bridge lease was denied exactly once', async() => {
    // risk: wasted CLI runs and duplicate side effects against a denied lease
    const operation = vi.fn(async() => { throw new CliFaultError('process_exit', denied) });
    await expect(runWithCliFaultRecovery('Claude Code', operation, { canRetry: () => true, backoffMs: 0 }))
      .rejects.toBeInstanceOf(ProviderBridgeDeniedFailure);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('stops model routing on a denial: no same-model retries and no fallback cascade', async() => {
    // risk: one revoked lifecycle fanning out into 3 attempts per fallback candidate
    const operation = vi.fn(async() => { throw new CliFaultError('process_exit', denied) });
    const error = await runWithCliFaultRecovery('Claude Code', operation, { canRetry: () => true, backoffMs: 0 }).catch(e => e);
    const recovery = classifyLLMFailure(error);
    expect(recovery.kind).toBe('infrastructure');
    expect(policy.additionalAttempts(recovery)).toBe(0);
    expect(policy.canAdvance(recovery)).toBe(false);
  });

  it('still retries a transient bridge outage', async() => {
    // risk: over-correcting turns a brief vault blip into a failed turn
    const operation = vi.fn()
      .mockRejectedValueOnce(new CliFaultError('process_exit', 'Codex: unexpected status 503: Sulla provider bridge is temporarily unavailable'))
      .mockResolvedValueOnce('ok');
    await expect(runWithCliFaultRecovery('Codex', operation, { canRetry: () => true, backoffMs: 0 })).resolves.toBe('ok');
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('never reads a bridge 401/403 as an expired or revoked Claude sign-in', () => {
    // risk: Sulla-side lease denial disconnecting the user's real Claude account
    for (const message of [
      'Failed to authenticate. API Error: 401 Provider bridge request denied (invalid_bridge_capability)',
      'Failed to authenticate. API Error: 403 Provider bridge request denied (provider_bridge_revoked)',
    ]) {
      const failure = legacyProviderFailure('claude-code', message);
      expect(failure).not.toBeInstanceOf(AuthExpired);
      expect(failure).not.toBeInstanceOf(AuthRevoked);
    }
    expect(legacyProviderFailure('claude-code', 'Failed to authenticate. API Error: 401 invalid api key')).toBeInstanceOf(AuthExpired);
  });
});

describe('provider bridge failure classification', () => {
  it('does not treat a mid-stream provider socket break as an unreachable vault', () => {
    const stream = ProviderCliBridgeFailurePolicy.classifyProviderBridgeFailure({ code: 'UND_ERR_SOCKET' }, 'upstream_stream');
    const headers = ProviderCliBridgeFailurePolicy.classifyProviderBridgeFailure({ code: 'UND_ERR_SOCKET' }, 'upstream_headers');

    expect(VaultHealthMonitor.failureKind(undefined, stream.reason)).toBeUndefined();
    expect(VaultHealthMonitor.failureKind(undefined, headers.reason)).toBe('unreachable');
  });

  it('still recognizes explicit vault-unavailable broker failures', () => {
    // A bare 503 (e.g. VAULT_BUSY capacity) is not evidence of an outage; only structured vault codes are.
    expect(VaultHealthMonitor.failureKind(503, undefined)).toBeUndefined();
    expect(VaultHealthMonitor.failureKind(502, 'vault_starting')).toBe('unreachable');
    expect(VaultHealthMonitor.failureKind(502, 'vault_unavailable')).toBe('unreachable');
  });
});

describe('revoked bridge lifecycle', () => {
  const now = Math.floor(Date.now() / 1000);
  const context = {
    v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: 'user-1', agent_id: 'agent-1', pod_id: 'pod-1',
    thread_id: 'thread-1', job_id: 'job-1', device_id: 'device-1',
    credential_scope: { integration_id: 'codex', account_id: 'acct-1' }, scopes: [], iat: now, exp: now + 300, jti: 'jti-1',
  } as any;

  it('refuses to mint a lease for an ended lifecycle with a non-retryable Sulla failure', async() => {
    // risk: an ended job's lease being retried 3x per model candidate
    const lifecycle = new AbortController();
    lifecycle.abort();
    const error = await new ProviderCliBridgeService().create({
      context, provider: 'codex', accountId: 'acct-1', signal: lifecycle.signal,
    }).catch(e => e);
    expect(error).toBeInstanceOf(ProviderBridgeRevokedError);
    const recovery = classifyLLMFailure(error);
    expect(recovery.kind).toBe('infrastructure');
    expect(policy.additionalAttempts(recovery)).toBe(0);
    expect(policy.canAdvance(recovery)).toBe(false);
  });
});
