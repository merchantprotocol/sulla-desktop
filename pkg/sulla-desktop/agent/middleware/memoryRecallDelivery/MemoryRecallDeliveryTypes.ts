// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Opaque, non-secret identity for one provider's retained context. */
export interface MemoryRecallDeliveryScope {
  readonly branchId: string;
  readonly sessionId: string;
  /** Provider session epoch; prevents resume acknowledgements crossing session replacement. */
  readonly providerSessionEpochId: string;
  readonly authorizationScopeId: string;
  readonly providerId: string;
}

/** A revision is scoped by its owning memory id; revisions are not globally unique. */
export interface MemoryRecallRevisionIdentity {
  readonly id: string;
  readonly revision: string;
}

/** Structural boundary: the index may supply any DTO implementing this shape. */
export interface MemoryRecallEvidenceCandidate extends MemoryRecallRevisionIdentity {
  /** Only evidence that survived the final recall policy/budget pass may be delivered. */
  readonly curationStatus: 'final';
  readonly content: string;
}

export type MemoryRecallDeliveryMode = 'fresh-only' | 'fresh-and-resume';
/** Legacy mode names normalize to one of the explicit modes; they never prove resume safety. */
export type MemoryRecallDeliveryModeInput = MemoryRecallDeliveryMode | 'retained-context' | 'stateless';
/** `eligible` permits fresh-only delivery; resume attestation is bound to one exact provider scope. */
export interface MemoryRecallFreshAndResumeVerification {
  readonly type: 'fresh-and-resume-verified';
  readonly scope: MemoryRecallDeliveryScope;
}

export type MemoryRecallProviderSupport = 'eligible' | 'unsupported' | MemoryRecallFreshAndResumeVerification;
export type MemoryRecallDeliveryPlanStatus = 'disabled' | 'unsupported' | 'no-evidence' | 'ready';

/** Ephemeral request payload. Never put a plan in a checkpoint, summary, or ledger. */
export interface MemoryRecallDeliveryPlan {
  /** Opaque identifier for this concrete provider attempt; never a conversation id. */
  readonly attemptId: string;
  readonly scope: MemoryRecallDeliveryScope;
  readonly mode: MemoryRecallDeliveryMode;
  readonly status: MemoryRecallDeliveryPlanStatus;
  /** New ledger instances use a new epoch and start every scope fresh-only. */
  readonly ledgerEpoch: string | null;
  readonly generation: number | null;
  readonly ledgerVersion: number | null;
  /** Must be sent independently of evidence and is cleared only by an explicit fresh response. */
  readonly resetDynamicMemorySession: boolean;
  /** False means the caller must stop, not continue with potentially stale provider state. */
  readonly continuationAllowed: boolean;
  readonly items: readonly MemoryRecallEvidenceCandidate[];
}

/** Only an adapter's exact, successful delivery receipt can acknowledge evidence. */
export type MemoryRecallDeliveryReceipt =
  | {
    readonly outcome: 'confirmed-eligible';
    readonly attemptId: string;
    readonly scope: MemoryRecallDeliveryScope;
    readonly revisions: readonly MemoryRecallRevisionIdentity[];
    /** Independent positive response evidence that the requested provider session reset completed. */
    readonly freshSessionResponse?: { readonly outcome: 'confirmed' };
  }
  | {
    /** Reset-only receipts are valid even when the plan contained no evidence. */
    readonly outcome: 'fresh-session-confirmed';
    readonly attemptId: string;
    readonly scope: MemoryRecallDeliveryScope;
  }
  | {
    readonly outcome: 'request-started' | 'no-op' | 'failed' | 'ambiguous' | 'unsupported';
    readonly attemptId: string;
    readonly scope: MemoryRecallDeliveryScope;
  };

export type MemoryRecallAcknowledgementResult =
  | 'acknowledged'
  | 'not-confirmed'
  | 'invalid-receipt'
  | 'stale-plan'
  | 'reset-confirmed'
  | 'confirmed-fresh-only'
  | 'no-delivery';

/** Exact transient contract expected by the BaseNode provider-attempt bridge. */
export interface MemoryRecallDynamicMemoryOptions {
  readonly attemptId: string;
  readonly renderedEvidence: string;
  readonly revisions: readonly MemoryRecallRevisionIdentity[];
  readonly onDelivered: (receipt: MemoryRecallDeliveryReceipt) => MemoryRecallAcknowledgementResult;
}

/** The reset flag is separate so a no-evidence plan can still revoke retained context. */
export interface MemoryRecallProviderAttemptOptions {
  readonly dynamicMemory?: MemoryRecallDynamicMemoryOptions;
  readonly resetDynamicMemorySession: boolean;
}

export interface MemoryRecallDeliveryLedgerSnapshot {
  readonly ledgerEpoch: string;
  readonly generation: number;
  readonly version: number;
  readonly resetPending: boolean;
  readonly acknowledgedRevisions: readonly MemoryRecallRevisionIdentity[];
}
