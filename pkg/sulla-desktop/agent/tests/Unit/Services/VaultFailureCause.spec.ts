// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

import { VaultHealthMonitor } from '../../../../vault-broker/vaultHealth';
import { ModelRecoveryPolicy } from '../../../languagemodels/ModelRecoveryPolicy';
import { CliFaultError, CliRecoveryExhaustedError, UnsafeCliRecoveryError, runWithCliFaultRecovery } from '../../../languagemodels/cliFaultRecovery';
import { vaultBrokerFailure, VaultLocked, VaultUnreachable } from '../../../languagemodels/failures';
import { classifyLLMFailure } from '../../../languagemodels/providerRecovery';
import { VaultAvailabilityGate, VAULT_UNAVAILABLE_MAX_WAITS_PER_RUN } from '../../../languagemodels/vaultGate';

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

  it('maps structured vault refusal codes to locked or unreachable without treating arbitrary 503s as outages', () => {
    expect(VaultHealthMonitor.failureKind(423, undefined)).toBe('locked');
    expect(VaultHealthMonitor.failureKind(502, 'vault_locked')).toBe('locked');
    expect(VaultHealthMonitor.failureKind(503, 'vault_unreachable_ERR_INSUFFICIENT_RESOURCES')).toBe('unreachable');
    expect(VaultHealthMonitor.failureKind(503, 'vault_starting')).toBe('unreachable');
    expect(VaultHealthMonitor.failureKind(503, 'vault_unavailable', 'vault_unavailable')).toBe('unreachable');
    expect(VaultHealthMonitor.failureKind(503, 'memory_budget', 'VAULT_BUSY')).toBeUndefined();
    expect(VaultHealthMonitor.failureKind(503, undefined)).toBeUndefined();
    expect(VaultHealthMonitor.failureKind(502, 'upstream_failed')).toBeUndefined();
  });

  it('only reports refusals from the current run window and clears on success', () => {
    const health = new VaultHealthMonitor(() => 0);

    health.record('locked', 'pod-a', 1_000);
    expect(health.failureSince(500, 'pod-a')).toBe('locked');
    expect(health.failureSince(2_000, 'pod-a')).toBeUndefined();
    health.recordSuccess('pod-a');
    expect(health.failureSince(0, 'pod-a')).toBeUndefined();
  });

  it('counts a refusal recorded exactly at the run start and keeps only the latest one', () => {
    const health = new VaultHealthMonitor(() => 0);

    health.record('unreachable', 'pod-a', 1_000);
    expect(health.failureSince(1_000, 'pod-a')).toBe('unreachable');
    expect(health.failureSince(1_001, 'pod-a')).toBeUndefined();
    health.record('locked', 'pod-a', 3_000);
    expect(health.failureSince(1_000, 'pod-a')).toBe('locked');
  });

  // risk: one run's vault refusal leaking into an unrelated monitor's state
  it('keeps state per monitor instance', () => {
    const first = new VaultHealthMonitor(() => 0);
    const second = new VaultHealthMonitor(() => 0);

    first.record('locked', 'pod-a', 1_000);
    expect(second.failureSince(0, 'pod-a')).toBeUndefined();
    second.recordSuccess('pod-a');
    expect(first.failureSince(0, 'pod-a')).toBe('locked');
  });

  it('isolates pod records across random interleavings of failures and successes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000));
    const pods = ['1000', '2000', '3000'];

    fc.assert(fc.property(
      fc.array(fc.record({
        pod: fc.constantFrom(...pods),
        action: fc.constantFrom('locked' as const, 'unreachable' as const, 'success' as const),
      }), { maxLength: 120 }),
      events => {
        const health = new VaultHealthMonitor();
        const expected = new Map<string, 'locked' | 'unreachable'>();

        events.forEach((event, index) => {
          if (event.action === 'success') {
            health.recordSuccess(event.pod);
            expected.delete(event.pod);
          } else {
            health.record(event.action, event.pod, 1_000 + index);
            expected.set(event.pod, event.action);
          }
          for (const pod of pods) expect(health.failureSince(1_000, pod)).toBe(expected.get(pod));
        });
      },
    ), { numRuns: 80 });
  });

  it('bounds the pod record cache and expires stale entries', () => {
    let now = 0;
    const health = new VaultHealthMonitor(() => now);

    for (let index = 0; index < 300; index++) health.record('unreachable', `pod-${ index }`, now);
    expect(health.failureSince(0, 'pod-0')).toBeUndefined();
    expect(health.failureSince(0, 'pod-299')).toBe('unreachable');

    now = 10 * 60_000 + 1;
    expect(health.failureSince(0, 'pod-299')).toBeUndefined();
  });

  it('does not attribute pod A\'s recorded outage to pod B', async() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000));
    const health = new VaultHealthMonitor();
    // Numeric pod ids are valid opaque ids and make the legacy global timestamp leak visible on main.
    health.record('unreachable', '1000', Date.now());
    const vaultGate: VaultGate = {
      failureSince: (since, podId) => health.failureSince(since, podId),
      waitUntilAvailable: vi.fn(async() => true),
    };
    const operation = vi.fn(async() => { throw exitFault() });

    const error = await runWithCliFaultRecovery('Claude Code', operation, {
      canRetry: () => true, maxAttempts: 1, backoffMs: 0, podId: 'pod-b', vaultGate,
    }).catch(error => error);

    expect(error).toBeInstanceOf(CliRecoveryExhaustedError);
    expect(operation).toHaveBeenCalledOnce();
    expect(vaultGate.waitUntilAvailable).not.toHaveBeenCalled();
  });

  it('does not attribute an unscoped legacy failure to any pod', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000));
    const health = new VaultHealthMonitor();

    health.record('unreachable', undefined, Date.now());
    health.recordSuccess(undefined);
    expect(health.failureSince(1_000, 'pod-b')).toBeUndefined();
  });

  it('does not wait or replay when fresh scoped evidence coincides with a non-retryable CLI fault', async() => {
    const podId = 'pod-unsafe-replay';
    const health = new VaultHealthMonitor();
    const probe = vi.fn(async() => 'unlocked' as const);
    const vaultGate = new VaultAvailabilityGate(health, 100, 1, probe);
    const operation = vi.fn(async() => {
      health.record('unreachable', podId, Date.now());
      throw new CliFaultError('transport', 'synthetic unsafe fault', undefined, false);
    });

    const error = await runWithCliFaultRecovery('Claude Code', operation, {
      canRetry: () => true, maxAttempts: 3, podId, vaultGate,
    }).catch(error => error);

    expect(operation).toHaveBeenCalledOnce();
    expect(probe).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(UnsafeCliRecoveryError);
    expect(new ModelRecoveryPolicy().canAdvance(classifyLLMFailure(error))).toBe(false);
  });
});

describe('VaultAvailabilityGate', () => {
  // risk: a run that never resumes after the user unlocks the vault
  it('returns true and clears the recorded failure as soon as the probe recovers', async() => {
    const health = new VaultHealthMonitor(() => 0);
    const probe = vi.fn().mockResolvedValueOnce('unreachable').mockResolvedValueOnce('unlocked');
    const gate = new VaultAvailabilityGate(health, 1_000, 1,
      probe as unknown as NonNullable<ConstructorParameters<typeof VaultAvailabilityGate>[3]>);

    health.record('locked', 'pod-a', 0);
    expect(gate.failureSince(0, 'pod-a')).toBe('locked');
    await expect(gate.waitUntilAvailable(undefined, 'pod-a')).resolves.toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(health.failureSince(0, 'pod-a')).toBeUndefined();
  });

  // risk: a run holding resources for minutes while an unreachable vault is retried
  it('fails with a typed unavailable error within the short retry bound', async() => {
    const health = new VaultHealthMonitor(() => 0);
    const gate = new VaultAvailabilityGate(health, 50, 1,
      (async() => 'unreachable') as unknown as NonNullable<ConstructorParameters<typeof VaultAvailabilityGate>[3]>);

    health.record('unreachable', 'pod-a', 0);
    vi.useFakeTimers();
    const start = Date.now();
    const unavailable = expect(gate.waitUntilAvailable()).rejects.toMatchObject({ name: 'VaultUnavailableError' });
    await vi.runAllTimersAsync();
    await unavailable;
    expect(Date.now() - start).toBeLessThanOrEqual(50);
    expect(health.failureSince(0, 'pod-a')).toBe('unreachable');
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
    const health = new VaultHealthMonitor(() => 0);
    const probe = vi.fn(async() => available ? 'unlocked' as const : 'unreachable' as const);
    const gate = new VaultAvailabilityGate(health, 10, 1,
      probe as unknown as NonNullable<ConstructorParameters<typeof VaultAvailabilityGate>[3]>);

    vi.useFakeTimers();
    const unavailable = expect(gate.waitUntilAvailable()).rejects.toMatchObject({ name: 'VaultUnavailableError' });
    await vi.runAllTimersAsync();
    await unavailable;
    available = true;
    await expect(gate.waitUntilAvailable()).resolves.toBe(true);
    expect(health.failureSince(0, 'pod-a')).toBeUndefined();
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

  it('allows the bounded vault waits per run, then stops retrying', async() => {
    const vault = gate('unreachable', true);
    const operation = vi.fn(async() => { throw exitFault() });

    const error = await runWithCliFaultRecovery('Claude Code', operation, {
      canRetry: () => true, maxAttempts: 1, backoffMs: 0, vaultGate: vault,
    }).catch(error => error);
    expect(error).toMatchObject({ name: 'VaultUnavailableError' });
    expect(vault.waits).toBe(VAULT_UNAVAILABLE_MAX_WAITS_PER_RUN);
    expect(operation).toHaveBeenCalledTimes(VAULT_UNAVAILABLE_MAX_WAITS_PER_RUN + 1);
  });

  it('surfaces a sanitized infrastructure error if a tool starts during a successful vault wait', async() => {
    let toolStarted = false;
    const marker = 'SYNTHETIC_CLI_STDERR_SECRET_MARKER';
    const vaultGate: VaultGate = {
      failureSince: () => 'unreachable',
      waitUntilAvailable: vi.fn(async() => { toolStarted = true; return true }),
    };
    const operation = vi.fn(async() => { throw new CliFaultError('process_exit', marker) });

    const error = await runWithCliFaultRecovery('Codex', operation, {
      canRetry: () => !toolStarted, podId: 'pod-sanitized', vaultGate,
    }).catch(error => error);

    expect(vaultGate.waitUntilAvailable).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledOnce();
    expect(error).toBeInstanceOf(UnsafeCliRecoveryError);
    expect(error).toMatchObject({ unsafeToFallback: true });
    expect(`${ error.name}: ${ error.message }`).not.toContain(marker);
    expect(error.cause).toBeUndefined();
    expect(new ModelRecoveryPolicy().canAdvance(classifyLLMFailure(error))).toBe(false);
  });

  it('keeps fresh pod-scoped vault evidence terminal once the wait budget is spent (real record-and-clear cycles)', async() => {
    const podId = 'pod-budget-exhaustion';
    const health = new VaultHealthMonitor();
    const probe = vi.fn(async() => 'unlocked' as const);
    const vaultGate = new VaultAvailabilityGate(health, 100, 1, probe);
    const operation = vi.fn(async() => {
      health.record('unreachable', podId, Date.now());
      throw exitFault();
    });
    const fallback = vi.fn();

    const error = await runWithCliFaultRecovery('Claude Code', operation, {
      canRetry: () => true, maxAttempts: 1, podId, vaultGate,
    }).catch(error => error);
    const recovery = classifyLLMFailure(error);
    if (new ModelRecoveryPolicy().canAdvance(recovery)) fallback();

    expect(error).toMatchObject({ name: 'VaultUnavailableError' });
    expect(operation).toHaveBeenCalledTimes(VAULT_UNAVAILABLE_MAX_WAITS_PER_RUN + 1);
    expect(probe).toHaveBeenCalledTimes(VAULT_UNAVAILABLE_MAX_WAITS_PER_RUN);
    expect(health.failureSince(0, podId)).toBe('unreachable');
    expect(fallback).not.toHaveBeenCalled();
  });

  it('keeps retrying through a ten-second transient outage and succeeds after the probe unlocks', async() => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const health = new VaultHealthMonitor();
    const probe = vi.fn(async() => Date.now() - startedAt >= 10_000 ? 'unlocked' as const : 'unreachable' as const);
    const availability = new VaultAvailabilityGate(health, undefined, undefined, probe);
    const operation = vi.fn()
      .mockImplementationOnce(async() => {
        health.record('unreachable', 'pod-a', Date.now());
        throw exitFault();
      })
      .mockResolvedValueOnce('recovered');
    const run = runWithCliFaultRecovery('Claude Code', operation, {
      canRetry: () => true, maxAttempts: 1, backoffMs: 0, podId: 'pod-a', vaultGate: availability,
    });
    const outcome = run.then(value => ({ value }), error => ({ error }));

    await vi.advanceTimersByTimeAsync(16_000);
    await expect(outcome).resolves.toEqual({ value: 'recovered' });
    expect(probe).toHaveBeenCalled();
    expect(operation).toHaveBeenCalledTimes(2);
    expect(health.failureSince(startedAt, 'pod-a')).toBeUndefined();
  });

  it('reports a bounded, resumable VaultUnavailableError after a real outage', async() => {
    const podId = 'pod-outage';
    const health = new VaultHealthMonitor();
    const gate = new VaultAvailabilityGate(health, 60, 5,
      (async() => 'unreachable') as unknown as NonNullable<ConstructorParameters<typeof VaultAvailabilityGate>[3]>);
    const operation = vi.fn(async() => {
      health.record('unreachable', podId, Date.now());
      throw exitFault();
    });
    const startedAt = performance.now();
    const error = await runWithCliFaultRecovery('Claude Code', operation, {
      canRetry: () => true, maxAttempts: 1, podId, vaultGate: gate,
    }).catch(error => error);

    expect(error).toMatchObject({ name: 'VaultUnavailableError' });
    expect(error.message).toMatch(/vault.*couldn't be reached for \d+ second(?:s)?.*resume.*retry/i);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it('honors abort promptly while the vault probe is pending', async() => {
    const controller = new AbortController();
    let signalProbeStarted!: () => void;
    const probeStarted = new Promise<void>(resolve => { signalProbeStarted = resolve; });
    const podId = 'pod-abort';
    const health = new VaultHealthMonitor();
    const gate = new VaultAvailabilityGate(health, 60_000, 500, signal => new Promise(resolve => {
      signalProbeStarted();
      signal.addEventListener('abort', () => resolve('unreachable'), { once: true });
    }));
    const startedAt = performance.now();
    const operation = vi.fn(async() => {
      health.record('unreachable', podId, Date.now());
      throw exitFault();
    });
    const waiting = runWithCliFaultRecovery('Claude Code', operation, {
      signal: controller.signal, canRetry: () => true, maxAttempts: 1, podId, vaultGate: gate,
    });
    const outcome = waiting.then(value => ({ value }), error => ({ error }));

    const probeStartedInTime = await Promise.race([
      probeStarted.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100)),
    ]);
    expect(probeStartedInTime).toBe(true);
    controller.abort();
    const result = await outcome;
    expect(result).toMatchObject({ error: { name: 'AbortError' } });
    expect(performance.now() - startedAt).toBeLessThan(300);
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
