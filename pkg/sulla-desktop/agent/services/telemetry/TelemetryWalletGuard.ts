// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WalletProvenanceFilter } from '../WalletProvenanceFilter';
import type {
  SessionActionDetailReport,
  SessionCostContributor,
  SessionTimelineEntry,
  TelemetryDiagnosticObservation,
  TelemetryTreeNode,
} from './TelemetryTypes';

/** Metadata evaluated to decide whether a thread/job is crypto-wallet-origin. */
export interface TelemetryWalletThreadMetadata {
  readonly threadId?: string | null;
  readonly title?: string | null;
  readonly summary?: string | null;
  readonly lastSummary?: string | null;
  readonly lastMessagePreview?: string | null;
  readonly url?: string | null;
  readonly jobLabel?: string | null;
  readonly jobSummary?: string | null;
  readonly jobError?: string | null;
  readonly stopReason?: string | null;
  readonly waitReason?: string | null;
  readonly allActivityWalletSealed?: boolean;
  readonly walletOriginDetected?: boolean;
}

/** Raised by `assertNoWalletLeak` when sealed wallet data is detected in an output payload. */
export class TelemetryWalletLeakError extends Error {
  readonly code = 'WALLET_LEAK_DETECTED' as const;

  constructor(context: string) {
    super(`Crypto-wallet seal violation detected in ${ context }.`);
    this.name = 'TelemetryWalletLeakError';
  }
}

/**
 * Node-side defense-in-depth crypto-wallet output guard wrapping
 * `WalletProvenanceFilter`. Ensures zero wallet-origin threads, metadata,
 * tool arguments, outputs, diagnostics, or cost rows survive into telemetry
 * reports.
 */
export class TelemetryWalletGuard {
  constructor(private readonly filter: WalletProvenanceFilter = new WalletProvenanceFilter()) {}

  /** Exposes the canonical wallet-origin regex source shared with SQL read seals. */
  originPatternSource(): string {
    return WalletProvenanceFilter.originPatternSource();
  }

  /** True when a string, array, or nested object names the sealed crypto-wallet origin. */
  touchesWalletText(value: unknown): boolean {
    if (value === null || value === undefined) return false;
    return this.filter.touchesWallet(value);
  }

  /**
   * True when a thread's conversation metadata, job metadata, or cursor state
   * indicates crypto-wallet origin or wallet-only sealed activity.
   */
  isWalletOriginThread(metadata: TelemetryWalletThreadMetadata): boolean {
    if (metadata.walletOriginDetected === true || metadata.allActivityWalletSealed === true) {
      return true;
    }
    return this.touchesWalletText([
      metadata.threadId,
      metadata.title,
      metadata.summary,
      metadata.lastSummary,
      metadata.lastMessagePreview,
      metadata.url,
      metadata.jobLabel,
      metadata.jobSummary,
      metadata.jobError,
      metadata.stopReason,
      metadata.waitReason,
    ]);
  }

  /**
   * True when `callId` matches any persisted wallet call id for a thread
   * (exact match, stripped `tool_` chat prefix, or scoped `-<id>` suffix in
   * either direction, matching the SQL read seal).
   */
  isWalletCallId(callId: string | null | undefined, walletCallIds?: ReadonlySet<string>): boolean {
    if (!callId || !walletCallIds || walletCallIds.size === 0) return false;
    const normalized = callId.replace(/^tool_/, '');
    if (walletCallIds.has(callId) || walletCallIds.has(normalized)) return true;

    for (const sealedId of walletCallIds) {
      if (!sealedId) continue;
      const sanitizedSealed = sealedId.replace(/[^A-Za-z0-9_.-]/g, '-');
      if (
        normalized === sealedId
        || normalized.endsWith(`-${ sanitizedSealed }`)
        || sealedId.endsWith(`-${ normalized }`)
      ) {
        return true;
      }
    }
    return false;
  }

  /** Returns `fallback` when a label/title is empty or touches wallet origin. */
  scrubSafeLabel(value: string | null | undefined, fallback: string | null = null): string | null {
    if (typeof value !== 'string') return fallback;
    const trimmed = value.trim();
    if (trimmed.length === 0) return fallback;
    if (this.touchesWalletText(trimmed)) return fallback;
    return trimmed;
  }

  /** Filters wallet-origin nodes out of a resolved tree and scrubs surviving labels/links. */
  filterTreeNodes(
    nodes: readonly TelemetryTreeNode[],
    excludedThreadIds?: ReadonlySet<string>,
    excludedJobIds?: ReadonlySet<string>,
  ): TelemetryTreeNode[] {
    const blockedThreads = new Set<string>(excludedThreadIds ?? []);
    const blockedJobs = new Set<string>(excludedJobIds ?? []);

    for (const node of nodes) {
      if (
        blockedThreads.has(node.threadId)
        || (node.jobId !== null && blockedJobs.has(node.jobId))
        || this.touchesWalletText([node.threadId, node.jobId, node.agentId, node.label, node.status])
      ) {
        blockedThreads.add(node.threadId);
        if (node.jobId) blockedJobs.add(node.jobId);
      }
    }

    const filtered: TelemetryTreeNode[] = [];
    for (const node of nodes) {
      if (blockedThreads.has(node.threadId)) continue;
      if (node.jobId !== null && blockedJobs.has(node.jobId)) continue;

      const parentThreadId = node.parentThreadId !== null
        && !blockedThreads.has(node.parentThreadId)
        && !this.touchesWalletText(node.parentThreadId)
        ? node.parentThreadId
        : null;
      const parentJobId = node.parentJobId !== null
        && !blockedJobs.has(node.parentJobId)
        && !this.touchesWalletText(node.parentJobId)
        ? node.parentJobId
        : null;

      filtered.push({
        ...node,
        parentThreadId,
        parentJobId,
        label: this.scrubSafeLabel(node.label, null),
      });
    }
    return filtered;
  }

  /** Filters wallet-contaminated diagnostic observations. */
  filterDiagnostics<T extends TelemetryDiagnosticObservation>(
    items: readonly T[],
    excludedThreadIds?: ReadonlySet<string>,
    excludedJobIds?: ReadonlySet<string>,
  ): T[] {
    return items.filter((item) => {
      if (item.threadId !== null && excludedThreadIds?.has(item.threadId)) return false;
      if (item.jobId !== null && excludedJobIds?.has(item.jobId)) return false;
      return !this.touchesWalletText(item);
    });
  }

  /** Filters wallet-origin or wallet-call timeline entries. */
  filterTimelineEntries(
    entries: readonly SessionTimelineEntry[],
    excludedThreadIds?: ReadonlySet<string>,
    walletCallIdsByThread?: ReadonlyMap<string, ReadonlySet<string>>,
    excludedJobIds?: ReadonlySet<string>,
  ): SessionTimelineEntry[] {
    return entries.filter((entry) => {
      if (excludedThreadIds?.has(entry.threadId) || excludedThreadIds?.has(entry.canonicalThreadId)) {
        return false;
      }
      if (entry.jobId !== null && excludedJobIds?.has(entry.jobId)) {
        return false;
      }
      if (
        this.isWalletCallId(entry.callId, walletCallIdsByThread?.get(entry.threadId))
        || this.isWalletCallId(entry.callId, walletCallIdsByThread?.get(entry.canonicalThreadId))
      ) {
        return false;
      }
      return !this.touchesWalletText([
        entry.threadId,
        entry.canonicalThreadId,
        entry.jobId,
        entry.agentId,
        entry.toolName,
        entry.callId,
        entry.summary,
        entry.argsPreview,
        entry.resultPreview,
        entry.error,
      ]);
    });
  }

  /** Drops an action detail payload entirely if any part touches wallet data or a sealed thread/call. */
  filterActionDetail(
    detail: SessionActionDetailReport | null,
    excludedThreadIds?: ReadonlySet<string>,
    walletCallIdsByThread?: ReadonlyMap<string, ReadonlySet<string>>,
    excludedJobIds?: ReadonlySet<string>,
  ): SessionActionDetailReport | null {
    if (!detail) return null;
    if (excludedThreadIds?.has(detail.threadId) || excludedThreadIds?.has(detail.canonicalThreadId)) {
      return null;
    }
    if (detail.jobId !== null && excludedJobIds?.has(detail.jobId)) {
      return null;
    }
    if (
      this.isWalletCallId(detail.callId, walletCallIdsByThread?.get(detail.threadId))
      || this.isWalletCallId(detail.callId, walletCallIdsByThread?.get(detail.canonicalThreadId))
    ) {
      return null;
    }
    if (this.touchesWalletText(detail)) {
      return null;
    }
    return detail;
  }

  /** Filters wallet-origin or wallet-contaminated cost contributor rows. */
  filterCostContributors(
    contributors: readonly SessionCostContributor[],
    excludedThreadIds?: ReadonlySet<string>,
    excludedJobIds?: ReadonlySet<string>,
  ): SessionCostContributor[] {
    return contributors.filter((row) => {
      if (excludedThreadIds?.has(row.threadId) || excludedThreadIds?.has(row.canonicalThreadId)) {
        return false;
      }
      if (row.jobId !== null && excludedJobIds?.has(row.jobId)) {
        return false;
      }
      return !this.touchesWalletText([
        row.threadId,
        row.canonicalThreadId,
        row.jobId,
        row.agentId,
        row.label,
        row.provider,
        row.model,
      ]);
    });
  }

  /**
   * Final defense-in-depth assertion before emitting any telemetry payload.
   * Throws `TelemetryWalletLeakError` (without echoing any sealed text or ID)
   * if wallet-origin data or any excluded wallet thread/job ID is present.
   */
  assertNoWalletLeak(
    payload: unknown,
    excludedIds?: ReadonlySet<string>,
    context = 'telemetry output',
  ): void {
    const visited = new WeakSet<object>();
    if (this.containsLeak(payload, excludedIds, visited)) {
      throw new TelemetryWalletLeakError(context);
    }
  }

  private containsLeak(
    value: unknown,
    excludedIds: ReadonlySet<string> | undefined,
    visited: WeakSet<object>,
  ): boolean {
    if (value === null || value === undefined) return false;

    if (typeof value === 'string') {
      if (this.touchesWalletText(value)) return true;
      if (excludedIds && excludedIds.size > 0 && excludedIds.has(value)) return true;
      return false;
    }

    if (typeof value !== 'object') return false;
    if (visited.has(value)) return false;
    visited.add(value);

    if (Array.isArray(value)) {
      return value.some(item => this.containsLeak(item, excludedIds, visited));
    }

    const record = value as Record<string, unknown>;
    const host = typeof record.host === 'string' ? record.host : record.hostname;
    if ((host === 'localhost' || host === '127.0.0.1') && Number(record.port) === 4777) {
      return true;
    }

    for (const [key, child] of Object.entries(record)) {
      if (this.touchesWalletText(key)) return true;
      if (excludedIds && excludedIds.size > 0 && excludedIds.has(key)) return true;
      if (this.containsLeak(child, excludedIds, visited)) return true;
    }
    return false;
  }
}
