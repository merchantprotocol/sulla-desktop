// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Lets provider recovery distinguish a locked vault from an unreachable one
 * without holding the caller for minutes while waiting for an unlock/restart.
 */

import { vaultHealthMonitor, type VaultFailureKind, type VaultHealthMonitor } from '@pkg/vault-broker/vaultHealth';
import { VaultLocked, VaultUnreachable } from './failures';

export interface VaultGate {
  /** Vault cause recorded by the provider bridge at or after `since` for this run (ms epoch). */
  failureSince(since: number, podId?: string): VaultFailureKind | undefined;
  /** Returns true when available, false only when aborted; rejects with a typed vault error otherwise. */
  waitUntilAvailable(signal?: AbortSignal, podId?: string): Promise<boolean>;
}

export const VAULT_UNAVAILABLE_RETRY_TIMEOUT_MS = 60_000;
export const VAULT_RETRY_INITIAL_BACKOFF_MS = 500;
export const VAULT_RETRY_MAX_BACKOFF_MS = 8_000;
/**
 * One bounded wait per CLI run: the same replay count as before this fix, so a
 * longer outage window never multiplies replays of a turn whose tool safety
 * can't be fully proven (see PR #3526 final review FINAL-1..3).
 */
export const VAULT_UNAVAILABLE_MAX_WAITS_PER_RUN = 1;

export type VaultAvailability = 'unlocked' | 'locked' | 'unreachable';
export type VaultAvailabilityProbe = (signal: AbortSignal) => Promise<VaultAvailability>;

/** Short, clear locked-vault failure while preserving existing VaultLocked classification. */
export class VaultLockedError extends VaultLocked {
  constructor(cause?: unknown) {
    super('vault', { status: 423, cause });
    this.name = 'VaultLockedError';
    this.message = 'vault is locked';
  }
}

/** Bounded unavailable-vault failure while preserving existing VaultUnreachable classification. */
export class VaultUnavailableError extends VaultUnreachable {
  readonly waitedMs: number;

  constructor(cause?: unknown, waitedMs = VAULT_UNAVAILABLE_RETRY_TIMEOUT_MS) {
    super('vault', { status: 503, cause });
    this.name = 'VaultUnavailableError';
    this.waitedMs = Math.max(0, waitedMs);
    const seconds = Math.max(1, Math.ceil(this.waitedMs / 1_000));
    const unit = seconds === 1 ? 'second' : 'seconds';
    this.message = `The Password Vault couldn't be reached for ${ seconds } ${ unit }. You can resume or retry this agent.`;
  }
}

export class VaultAvailabilityGate implements VaultGate {
  constructor(
    private readonly health: VaultHealthMonitor = vaultHealthMonitor,
    private readonly timeoutMs = VAULT_UNAVAILABLE_RETRY_TIMEOUT_MS,
    private readonly initialBackoffMs = VAULT_RETRY_INITIAL_BACKOFF_MS,
    private readonly probe: VaultAvailabilityProbe = VaultAvailabilityGate.brokerAvailability,
  ) {}

  /** Default probe: status distinguishes a locked response from a transport outage. */
  static async brokerAvailability(signal: AbortSignal): Promise<VaultAvailability> {
    try {
      const { configuredVaultBrokerProvider } = await import('@pkg/vault-broker');
      const status = await configuredVaultBrokerProvider.requireConfiguredCredentialBroker().status(signal);

      return status.unlocked === true ? 'unlocked' : 'locked';
    } catch (error) {
      return VaultAvailabilityGate.isLockedFailure(error) ? 'locked' : 'unreachable';
    }
  }

  failureSince(since: number, podId?: string): VaultFailureKind | undefined {
    return this.health.failureSince(since, podId);
  }

  async waitUntilAvailable(signal?: AbortSignal, podId?: string): Promise<boolean> {
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(0, this.timeoutMs);
    let backoffMs = Math.max(1, this.initialBackoffMs);

    while (!signal?.aborted) {
      const remainingMs = deadline - Date.now();

      if (remainingMs <= 0) throw new VaultUnavailableError(undefined, Date.now() - startedAt);
      const availability = await this.probeWithin(remainingMs, signal);

      if (availability === 'aborted' || signal?.aborted) return false;
      if (availability === 'locked') throw new VaultLockedError();
      if (availability === 'unlocked') {
        this.health.recordSuccess(podId);

        return true;
      }
      if (availability === 'timed-out' || Date.now() >= deadline) {
        throw new VaultUnavailableError(undefined, Date.now() - startedAt);
      }
      if (!await this.waitBeforeRetry(Math.min(backoffMs, deadline - Date.now()), signal)) return false;
      backoffMs = Math.min(backoffMs * 2, VAULT_RETRY_MAX_BACKOFF_MS);
    }

    return false;
  }

  private probeWithin(timeoutMs: number, signal?: AbortSignal): Promise<VaultAvailability | 'timed-out' | 'aborted'> {
    if (signal?.aborted) return Promise.resolve('aborted');

    const controller = new AbortController();

    return new Promise(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (availability: VaultAvailability | 'timed-out' | 'aborted'): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(availability);
      };
      const onAbort = (): void => {
        controller.abort();
        finish('aborted');
      };

      timer = setTimeout(() => {
        controller.abort();
        finish('timed-out');
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();

        return;
      }

      void Promise.resolve().then(() => this.probe(controller.signal)).then(
        availability => finish(availability),
        error => finish(VaultAvailabilityGate.isLockedFailure(error) ? 'locked' : 'unreachable'),
      );
    });
  }

  private waitBeforeRetry(delayMs: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);

    return new Promise(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (shouldContinue: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(shouldContinue);
      };
      const onAbort = (): void => finish(false);

      timer = setTimeout(() => finish(true), delayMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private static isLockedFailure(error: unknown, depth = 0): boolean {
    if (!error || typeof error !== 'object' || depth >= 8) return false;
    const failure = error as { status?: unknown; code?: unknown; cause?: unknown };

    return failure.status === 423 || failure.code === 'vault_locked' || VaultAvailabilityGate.isLockedFailure(failure.cause, depth + 1);
  }
}

/** Wait for a transient vault outage, then replay only the caller's same operation once. */
export class VaultUnreachableRecovery {
  constructor(private readonly gate: VaultGate = new VaultAvailabilityGate()) {}

  async replayPrimary<T>(
    failure: VaultUnreachable, replay: () => Promise<T>, signal?: AbortSignal, unsafeToReplay = false, podId?: string,
  ): Promise<T> {
    if (unsafeToReplay) throw failure;
    if (!await this.gate.waitUntilAvailable(signal, podId)) {
      if (signal?.aborted) throw signal.reason ?? new Error('Operation aborted');
      throw new VaultUnavailableError(failure);
    }
    if (signal?.aborted) throw signal.reason ?? new Error('Operation aborted');

    return replay();
  }
}

/** @deprecated use new VaultAvailabilityGate(); removed in the final OOP cleanup PR. */
export const createVaultGate = (
  timeoutMs = VAULT_UNAVAILABLE_RETRY_TIMEOUT_MS, initialBackoffMs = VAULT_RETRY_INITIAL_BACKOFF_MS,
): VaultGate => new VaultAvailabilityGate(vaultHealthMonitor, timeoutMs, initialBackoffMs);
