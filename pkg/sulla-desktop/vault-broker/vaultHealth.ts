// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Last vault-side refusal seen by the provider CLI bridge.
 *
 * A provider CLI (Claude Code, Codex) runs in another process and only sees a
 * failed HTTP request; when it exits, the reason (vault locked or out of
 * reach) is lost. The bridge records it here so CLI recovery can report the
 * real cause instead of "stopped after its recovery attempts".
 */

export type VaultFailureKind = 'locked' | 'unreachable';

interface VaultFailureRecord { kind: VaultFailureKind; at: number }

const VAULT_FAILURE_RECORD_TTL_MS = 10 * 60_000;
const MAX_VAULT_FAILURE_RECORDS = 256;

export class VaultHealthMonitor {
  private readonly failuresByPod = new Map<string, VaultFailureRecord>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Maps a bridge failure (HTTP status and non-secret reason code) to a vault cause, if it is one. */
  static failureKind(status: number | undefined, reason: string | undefined): VaultFailureKind | undefined {
    if (status === 423 || reason === 'vault_locked') return 'locked';
    if (status === 503) return 'unreachable';
    if (reason && (reason.startsWith('vault_unreachable_') || reason === 'vault_starting' || reason === 'vault_unavailable')) return 'unreachable';

    return undefined;
  }

  record(kind: VaultFailureKind, podId: string, now?: number): void;
  /** @deprecated Unscoped bridge failures are ignored so they cannot contaminate another run. */
  record(kind: VaultFailureKind, now?: number): void;
  record(kind: VaultFailureKind, podIdOrNow?: string | number, now?: number): void {
    // Compatibility with older callers, but never assign an unscoped event to a run.
    if (typeof podIdOrNow !== 'string' || !podIdOrNow.trim()) return;

    const recordedAt = now ?? this.now();
    this.prune(recordedAt);
    this.failuresByPod.delete(podIdOrNow);
    this.failuresByPod.set(podIdOrNow, { kind, at: recordedAt });
    while (this.failuresByPod.size > MAX_VAULT_FAILURE_RECORDS) {
      const oldestPodId = this.failuresByPod.keys().next().value as string | undefined;
      if (oldestPodId === undefined) break;
      this.failuresByPod.delete(oldestPodId);
    }
  }

  /** A request got through the vault, so any earlier refusal for this run is over. */
  recordSuccess(podId?: string): void {
    if (!podId?.trim()) return;
    this.failuresByPod.delete(podId);
  }

  /** The vault cause recorded at or after `since` (ms epoch) for this run, if any. */
  failureSince(since: number, podId?: string): VaultFailureKind | undefined {
    if (!podId?.trim()) return undefined;
    this.prune(this.now());
    const failure = this.failuresByPod.get(podId);

    return failure && failure.at >= since ? failure.kind : undefined;
  }

  private prune(now: number): void {
    for (const [podId, failure] of this.failuresByPod) {
      if (now - failure.at > VAULT_FAILURE_RECORD_TTL_MS) this.failuresByPod.delete(podId);
    }
  }
}

/** Process-wide monitor shared by the provider bridge and CLI recovery (same main process). */
export const vaultHealthMonitor = new VaultHealthMonitor();

/** @deprecated use vaultHealthMonitor.record(); removed in the final OOP cleanup PR. */
export const recordVaultFailure = (kind: VaultFailureKind, now?: number): void => vaultHealthMonitor.record(kind, now);

/** @deprecated use vaultHealthMonitor.recordSuccess(); removed in the final OOP cleanup PR. */
export const recordVaultSuccess = (): void => vaultHealthMonitor.recordSuccess();

/** @deprecated use vaultHealthMonitor.failureSince(); removed in the final OOP cleanup PR. */
export const vaultFailureSince = (since: number): VaultFailureKind | undefined => vaultHealthMonitor.failureSince(since);

/** @deprecated use VaultHealthMonitor.failureKind(); removed in the final OOP cleanup PR. */
export const vaultFailureKind = (status: number | undefined, reason: string | undefined): VaultFailureKind | undefined =>
  VaultHealthMonitor.failureKind(status, reason);
