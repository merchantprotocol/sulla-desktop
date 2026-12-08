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

  /** Maps a broker refusal's status and structured non-secret codes to a vault cause, if it is one. */
  static failureKind(status: number | undefined, reason: string | undefined, brokerCode?: string): VaultFailureKind | undefined {
    const reasonCode = reason?.toLowerCase();
    const code = brokerCode?.toLowerCase();
    if (status === 423 || reasonCode === 'vault_locked' || code === 'vault_locked') return 'locked';
    // Capacity refusals are transient broker admission outcomes, not evidence
    // that the vault is unavailable, even though their HTTP status is 503.
    if (code === 'vault_busy' || reasonCode === 'memory_budget' || reasonCode === 'capacity' || reasonCode?.startsWith('capacity_')) return undefined;
    if ([reasonCode, code].some(value => value === 'vault_starting' || value === 'vault_unavailable' || value?.startsWith('vault_unreachable_'))) return 'unreachable';

    return undefined;
  }

  record(kind: VaultFailureKind, podId: string | undefined, now?: number): void {
    // Never assign an unscoped event to a run.
    if (!podId?.trim()) return;

    const recordedAt = now ?? this.now();
    this.prune(recordedAt);
    this.failuresByPod.delete(podId);
    this.failuresByPod.set(podId, { kind, at: recordedAt });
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

/** @deprecated unscoped legacy failures are ignored; use vaultHealthMonitor.record(kind, podId). */
export const recordVaultFailure = (kind: VaultFailureKind, now?: number): void => vaultHealthMonitor.record(kind, undefined, now);

/** @deprecated use vaultHealthMonitor.recordSuccess(); removed in the final OOP cleanup PR. */
export const recordVaultSuccess = (): void => vaultHealthMonitor.recordSuccess();

/** @deprecated use vaultHealthMonitor.failureSince(); removed in the final OOP cleanup PR. */
export const vaultFailureSince = (since: number): VaultFailureKind | undefined => vaultHealthMonitor.failureSince(since);

/** @deprecated use VaultHealthMonitor.failureKind(); removed in the final OOP cleanup PR. */
export const vaultFailureKind = (status: number | undefined, reason: string | undefined): VaultFailureKind | undefined =>
  VaultHealthMonitor.failureKind(status, reason);
