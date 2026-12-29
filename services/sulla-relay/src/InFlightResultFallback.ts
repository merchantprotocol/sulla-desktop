// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

import type { RelayToolResultEnvelope } from '../../../packages/relay-protocol/src/index.js';
import type { RelayRequestRecord } from './RequestLedger.js';

export interface TrackedInFlightRouteInput {
  deviceId:        string;
  requestId:       string;
  userId:          string;
  originReplicaId: string;
  category:        string;
  tool:            string;
  fingerprint:     string;
  deadlineMs:      number;
  createdAt:       number;
}

export interface InFlightRouteSnapshot extends TrackedInFlightRouteInput {
  executionGranted: boolean;
  grantedBudgetMs?: number;
  hasResult:        boolean;
}

export type InFlightResultDecision =
  | { kind: 'accepted'; duplicate: boolean; record: InFlightRouteSnapshot; ledgerRecord: RelayRequestRecord; result: RelayToolResultEnvelope }
  | { kind: 'stale'; record: InFlightRouteSnapshot; result: RelayToolResultEnvelope }
  | { kind: 'rejected'; reason: 'missing' | 'user-mismatch' | 'fingerprint-mismatch' | 'conflict' };

interface TrackedInFlightRouteState extends TrackedInFlightRouteInput {
  executionGranted: boolean;
  grantedBudgetMs?: number;
  result?:          RelayToolResultEnvelope;
  resultHash?:      string;
}

/**
 * Tracks active local relay routes and their accepted results in memory so an
 * in-flight tool call can still verify identity, enforce revision monotonicity,
 * deduplicate retries, and deliver its real result if ephemeral Redis restarts
 * mid-call and wipes the request ledger.
 */
export class InFlightResultFallback {
  private readonly entries = new Map<string, TrackedInFlightRouteState>();

  track(input: TrackedInFlightRouteInput): void {
    this.entries.set(this.keyOf(input.deviceId, input.requestId), {
      ...input,
      executionGranted: false,
    });
  }

  ensureTracked(input: TrackedInFlightRouteInput): void {
    const key = this.keyOf(input.deviceId, input.requestId);
    if (!this.entries.has(key)) {
      this.entries.set(key, {
        ...input,
        executionGranted: false,
      });
    }
  }

  markGranted(deviceId: string, requestId: string, grantedBudgetMs: number): void {
    const entry = this.entries.get(this.keyOf(deviceId, requestId));
    if (!entry) return;
    entry.executionGranted = true;
    entry.grantedBudgetMs = grantedBudgetMs;
  }

  isGranted(deviceId: string, requestId: string): boolean {
    return this.entries.get(this.keyOf(deviceId, requestId))?.executionGranted === true;
  }

  get(deviceId: string, requestId: string): InFlightRouteSnapshot | undefined {
    const entry = this.entries.get(this.keyOf(deviceId, requestId));
    return entry ? this.toSnapshot(entry) : undefined;
  }

  /**
   * Validates and records a Desktop tool result against the in-memory route
   * with the same user, fingerprint, revision, and hash-conflict rules used by
   * `RelayRequestLedger.storeResult`.
   */
  recordResult(envelope: RelayToolResultEnvelope, userId: string): InFlightResultDecision {
    if (!envelope.requestFingerprint) {
      return { kind: 'rejected', reason: 'fingerprint-mismatch' };
    }
    const entry = this.entries.get(this.keyOf(envelope.deviceId, envelope.requestId));
    if (!entry) {
      return { kind: 'rejected', reason: 'missing' };
    }
    if (entry.userId !== userId) {
      return { kind: 'rejected', reason: 'user-mismatch' };
    }
    if (entry.fingerprint !== envelope.requestFingerprint) {
      return { kind: 'rejected', reason: 'fingerprint-mismatch' };
    }

    const incomingRevision = Number(envelope.resultRevision ?? 1);
    const incomingHash = this.hashEnvelope(envelope);
    if (entry.result) {
      const currentRevision = Number(entry.result.resultRevision ?? 1);
      if (incomingRevision < currentRevision) {
        return { kind: 'stale', record: this.toSnapshot(entry), result: entry.result };
      }
      if (incomingRevision === currentRevision) {
        if (entry.resultHash === incomingHash) {
          return {
            kind:         'accepted',
            duplicate:    true,
            record:       this.toSnapshot(entry),
            ledgerRecord: this.toLedgerRecord(entry),
            result:       entry.result,
          };
        }
        return { kind: 'rejected', reason: 'conflict' };
      }
      if (!entry.result.provisional) {
        return { kind: 'rejected', reason: 'conflict' };
      }
    }

    entry.result = envelope;
    entry.resultHash = incomingHash;
    return {
      kind:         'accepted',
      duplicate:    false,
      record:       this.toSnapshot(entry),
      ledgerRecord: this.toLedgerRecord(entry),
      result:       envelope,
    };
  }

  delete(deviceId: string, requestId: string): void {
    this.entries.delete(this.keyOf(deviceId, requestId));
  }

  clear(): void {
    this.entries.clear();
  }

  private keyOf(deviceId: string, requestId: string): string {
    return `${ deviceId }\0${ requestId }`;
  }

  private hashEnvelope(envelope: RelayToolResultEnvelope): string {
    return createHash('sha256').update(JSON.stringify(envelope), 'utf8').digest('hex');
  }

  private toSnapshot(entry: TrackedInFlightRouteState): InFlightRouteSnapshot {
    return {
      deviceId:         entry.deviceId,
      requestId:        entry.requestId,
      userId:           entry.userId,
      originReplicaId:  entry.originReplicaId,
      category:         entry.category,
      tool:             entry.tool,
      fingerprint:      entry.fingerprint,
      deadlineMs:       entry.deadlineMs,
      createdAt:        entry.createdAt,
      executionGranted: entry.executionGranted,
      ...(entry.grantedBudgetMs !== undefined ? { grantedBudgetMs: entry.grantedBudgetMs } : {}),
      hasResult:        entry.result !== undefined,
    };
  }

  private toLedgerRecord(entry: TrackedInFlightRouteState): RelayRequestRecord {
    return {
      requestId:        entry.requestId,
      deviceId:         entry.deviceId,
      userId:           entry.userId,
      originReplicaId:  entry.originReplicaId,
      category:         entry.category,
      tool:             entry.tool,
      fingerprint:      entry.fingerprint,
      deadlineMs:       entry.deadlineMs,
      createdAt:        entry.createdAt,
      executionGranted: entry.executionGranted,
      ...(entry.grantedBudgetMs !== undefined ? { grantedBudgetMs: entry.grantedBudgetMs } : {}),
    };
  }
}
