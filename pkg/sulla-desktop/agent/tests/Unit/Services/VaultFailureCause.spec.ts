// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { VaultHealthMonitor } from '../../../../vault-broker/vaultHealth';
import { ModelRecoveryPolicy } from '../../../languagemodels/ModelRecoveryPolicy';
import { CliFaultError, CliRecoveryExhaustedError, runWithCliFaultRecovery } from '../../../languagemodels/cliFaultRecovery';
import { vaultBrokerFailure, VaultLocked, VaultUnreachable } from '../../../languagemodels/failures';
import { classifyLLMFailure } from '../../../languagemodels/providerRecovery';
import { VaultAvailabilityGate } from '../../../languagemodels/vaultGate';

import type { VaultGate } from '../../../languagemodels/vaultGate';

const exitFault = () => new CliFaultError('process_exit', 'Claude Code: claude exited with code 1');

afterEach(() => vi.useRealTimers());

/** A gate whose vault failed during the run and comes back (or not) when waited on. */
function gate(kind: 'locked' | 'unreachable' | undefined, comesBack: boolean): VaultGate & { waits: number } {
  return {
    waits:        0,
    failureSince: () => kind,
    async waitUntilAvailable() {
      this.waits++;

      return comesBack;
    },
  };
}

describe('vault health from bridge failures', () => {
  it('reports a lock only when the broker confirms it', () => {
    const locked = { code: 'vault_locked', status: 423 };
    const unavailable = { code: 'invalid_caller_identity', status: 503 };

    expect(vaultBrokerFailure('claude-code', locked)).toBeInstanceOf(VaultLocked);
    expect(vaultBrokerFailure('claude-code', unavailable)).toBeInstanceOf(VaultUnreachable);
    expect(vaultBrokerFailure('claude-code', new TypeError('fetch failed'))).toBeInstanceOf(VaultUnreachable);
  });

  it('maps a 423 or vault_locked to locked and vault outages to unreachable', () => {
    expect(VaultHealthMonitor.failureKind(423, undefined)).toBe('locked');
    expect(VaultHealthMonitor.failureKind(502, 'vault_locked')).toBe('locked');
    expect(VaultHealthMonitor.failureKind(503, 'vault_unreachable_ERR_INSUFFICIENT_RESOURCES')).toBe('unreachable');
    expect(VaultHealthMonitor.failureKind(503, 'vault_starting')).toBe('unreachable');
    expect(VaultHealthMonitor.failureKind(502, 'upstream_failed')).toBeUndefined();
  });

  it('only reports refusals from the current run window and clears on success', () => {
    const health = new VaultHealthMonitor();

    health.record('locked', 1_000);
    expect(health.failureSince(500)).toBe('locked');
    expect(health.failureSince(2_000)).toBeUndefined();
    health.recordSuccess();
    expect(health.failureSince(0)).toBeUndefined();
  });

  it('counts a refusal recorded exactly at the run start and keeps only the latest one', () => {
    const health = new VaultHealthMonitor();

    health.record('unreachable', 1_000);
    expect(health.failureSince(1_000)).toBe('unreachable');
    expect(health.failureSince(1_001)).toBeUndefined();
    health.record('locked', 3_000);
    expect(health.failureSince(1_000)).toBe('locked');
  });

  // risk: one run's vault refusal leaking into an unrelated monitor's state
  it('keeps state per monitor instance', () => {
    const first = new VaultHealthMonitor();
    const second = new VaultHealthMonitor();

    first.record('locked', 1_000);
    expect(second.failureSince(0)).toBeUndefined();
    second.recordSuccess();
    expect(first.failureSince(0)).toBe('locked');
  });
});

describe('VaultAvailabilityGate', () => {
  // risk: a run that never resumes after the user unlocks the vault
  it('returns true and clears the recorded failure as soon as the probe recovers', async() => {
    const health = new VaultHealthMonitor();
    const probe = vi.fn().mockResolvedValueOnce('unreachable').mockResolvedValueOnce('unlocked');
    const gate = new VaultAvailabilityGate(health, 1_000, 1,
      probe as unknown as NonNullable<ConstructorParameters<typeof VaultAvailabilityGate>[3]>);

    health.record('locked', 0);
    expect(gate.failureSince(0)).toBe('locked');
    await expect(gate.waitUntilAvailable()).resolves.toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(health.failureSince(0)).toBeUndefined();
  });

  // risk: a run holding resources for minutes while an unreachable vault is retried
  it('fails with a typed unavailable error within the short retry bound', async() => {
    const health = new VaultHealthMonitor();
    const gate = new VaultAvailabilityGate(health, 50, 1,
      (async() => 'unreachable') as unknown as NonNullable<ConstructorParameters<typeof VaultAvailabilityGate>[3]>);

    health.record('unreachable', 0);
    vi.useFakeTimers();
    const start = Date.now();
    const unavailable = expect(gate.waitUntilAvailable()).rejects.toMatchObject({ name: 'VaultUnavailableError' });
    await vi.runAllTimersAsync();
    await unavailable;
    expect(Date.now() - start).toBeLessThanOrEqual(50);
    expect(health.failureSince(0)).toBe('unreachable');
  });

  // risk: a locked vault burning the retry window and holding caller resources
  it('fails immediately with the clear locked-vault error', async() => {
    const probe = vi.fn(async() => 'locked' as const);
    const gate = new VaultAvailabilityGate(new VaultHealthMonitor(), 5_000, 100,
      probe as unknown as NonNullable<ConstructorParameters<typeof VaultAvailabilityGate>[3]>);

    const error = await gate.waitUntilAvailable().catch(error => error);

    expect(error).toMatchObject({ name: 'VaultLockedError', message: 'vault is locked' });
    expect(probe).toHaveBeenCalledOnce();
  });

  // risk: a locked broker status being mistaken for an outage and retried
  it('maps the configured broker locked response to an immediate locked error', async() => {
    const status = vi.fn(async() => ({ unlocked: false }));

    vi.doMock('@pkg/vault-broker', () => ({
      configuredVaultBrokerProvider: { requireConfiguredCredentialBroker: () => ({ status }) },
    }));
    try {
      const error = await new VaultAvailabilityGate(new VaultHealthMonitor()).waitUntilAvailable().catch(error => error);

      expect(error).toMatchObject({ name: 'VaultLockedError', message: 'vault is locked' });
      expect(status).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock('@pkg/vault-broker');
    }
  });

  // risk: a recovered vault being treated as down by a stale negative cache
  it('probes again on the next call and succeeds immediately after recovery', async() => {
    let available = false;
    const health = new VaultHealthMonitor();
    const probe = vi.fn(async() => available ? 'unlocked' as const : 'unreachable' as const);
    const gate = new VaultAvailabilityGate(health, 10, 1,
      probe as unknown as NonNullable<ConstructorParameters<typeof VaultAvailabilityGate>[3]>);

    vi.useFakeTimers();
    const unavailable = expect(gate.waitUntilAvailable()).rejects.toMatchObject({ name: 'VaultUnavailableError' });
    await vi.runAllTimersAsync();
    await unavailable;
    available = true;
    await expect(gate.waitUntilAvailable()).resolves.toBe(true);
    expect(health.failureSince(0)).toBeUndefined();
  });

  it('returns false without probing when the run is already aborted', async() => {
    const probe = vi.fn(async() => 'unlocked' as const);
    const gate = new VaultAvailabilityGate(new VaultHealthMonitor(), 1_000, 1,
      probe as unknown as NonNullable<ConstructorParameters<typeof VaultAvailabilityGate>[3]>);

    await expect(gate.waitUntilAvailable(AbortSignal.abort())).resolves.toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it('stops polling when the run is aborted mid-wait', async() => {
    const controller = new AbortController();
    const probe = vi.fn(async() => {
      controller.abort();

      return 'unreachable' as const;
    });
    const gate = new VaultAvailabilityGate(new VaultHealthMonitor(), 60_000, 1,
      probe as unknown as NonNullable<ConstructorParameters<typeof VaultAvailabilityGate>[3]>);

    await expect(gate.waitUntilAvailable(controller.signal)).resolves.toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('CLI recovery with a vault outage', () => {
  // risk: a locked vault burning every retry and ending as "Claude stopped after its recovery attempts"
  it('waits for the vault, then retries without spending an attempt', async() => {
    const vault = gate('locked', true);
    const operation = vi.fn()
      .mockRejectedValueOnce(exitFault())
      .mockResolvedValueOnce('ok');
    const onVaultWait = vi.fn();

    await expect(runWithCliFaultRecovery('Claude Code', operation, { canRetry: () => true, backoffMs: 0, vaultGate: vault, onVaultWait, maxAttempts: 1 }))
      .resolves.toBe('ok');
    expect(vault.waits).toBe(1);
    expect(onVaultWait).toHaveBeenCalledWith('locked');
  });

  // risk: the user is told about the model instead of the vault that actually blocked it
  it('reports the vault, not the model, when it never comes back', async() => {
    const locked = await runWithCliFaultRecovery('Claude Code', vi.fn(async() => { throw exitFault() }),
      { canRetry: () => true, backoffMs: 0, vaultGate: gate('locked', false) }).catch(e => e);
    const unreachable = await runWithCliFaultRecovery('Claude Code', vi.fn(async() => { throw exitFault() }),
      { canRetry: () => true, backoffMs: 0, vaultGate: gate('unreachable', false) }).catch(e => e);

    expect(locked).toBeInstanceOf(VaultLocked);
    expect(locked.message).toBe('vault is locked');
    expect(unreachable).toBeInstanceOf(VaultUnreachable);
  });

  it('waits only once per run, so a vault that keeps failing still ends the run', async() => {
    const vault = gate('unreachable', true);
    const operation = vi.fn(async() => { throw exitFault() });

    await expect(runWithCliFaultRecovery('Claude Code', operation, { canRetry: () => true, backoffMs: 0, vaultGate: vault }))
      .rejects.toBeInstanceOf(VaultUnreachable);
    expect(vault.waits).toBe(1);
  });

  it('leaves ordinary CLI faults unchanged when the vault was fine', async() => {
    await expect(runWithCliFaultRecovery('Claude Code', vi.fn(async() => { throw exitFault() }),
      { canRetry: () => true, backoffMs: 0, vaultGate: gate(undefined, true) })).rejects.toBeInstanceOf(CliRecoveryExhaustedError);
  });

  // risk: a vault problem marking the user's model as broken and prompting "Connect a model"
  it('classifies vault failures as Sulla-side, never as a provider sign-in problem', () => {
    const policy = new ModelRecoveryPolicy();

    for (const error of [new VaultLocked(), new Error('wrapped', { cause: new VaultUnreachable() })]) {
      const recovery = classifyLLMFailure(error);

      expect(recovery.kind).toBe('infrastructure');
      expect(recovery.userMessage).toMatch(/Password Vault/);
      expect(policy.canAdvance(recovery)).toBe(false);
    }
  });
});
