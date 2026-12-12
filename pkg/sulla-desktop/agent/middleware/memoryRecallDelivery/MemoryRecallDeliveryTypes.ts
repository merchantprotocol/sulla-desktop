// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Opaque, non-secret identity for one provider's retained context. */
export interface MemoryRecallDeliveryScope {
  readonly branchId: string;
  readonly sessionId: string;
  readonly authorizationScopeId: string;
  readonly providerId: string;
}

/** Structural boundary: the index may supply any DTO implementing this shape. */
export interface MemoryRecallEvidenceCandidate {
  /** Only evidence that survived the final recall policy/budget pass may be delivered. */
  readonly curationStatus: 'final';
  readonly revisionId: string;
  readonly content: string;
}

export type MemoryRecallDeliveryMode = 'retained-context' | 'stateless';
export type MemoryRecallProviderSupport = 'eligible' | 'unsupported';
export type MemoryRecallDeliveryPlanStatus = 'disabled' | 'unsupported' | 'no-evidence' | 'ready';

/** Ephemeral request payload. Never put a plan in a checkpoint, summary, or ledger. */
export interface MemoryRecallDeliveryPlan {
  readonly planId: string;
  readonly scope: MemoryRecallDeliveryScope;
  readonly mode: MemoryRecallDeliveryMode;
  readonly status: MemoryRecallDeliveryPlanStatus;
  readonly generation: number | null;
  readonly ledgerVersion: number | null;
  readonly items: readonly MemoryRecallEvidenceCandidate[];
}

/** Only an adapter's exact, successful delivery receipt can acknowledge evidence. */
export type MemoryRecallDeliveryReceipt =
  | {
    readonly outcome: 'confirmed-eligible';
    readonly planId: string;
    readonly scope: MemoryRecallDeliveryScope;
    readonly revisionIds: readonly string[];
  }
  | {
    readonly outcome: 'request-started' | 'no-op' | 'failed' | 'ambiguous' | 'unsupported';
    readonly planId: string;
    readonly scope: MemoryRecallDeliveryScope;
  };

export type MemoryRecallAcknowledgementResult =
  | 'acknowledged'
  | 'not-confirmed'
  | 'invalid-receipt'
  | 'stale-plan'
  | 'no-delivery';

export interface MemoryRecallDeliveryLedgerSnapshot {
  readonly generation: number;
  readonly version: number;
  readonly acknowledgedRevisionIds: readonly string[];
}
