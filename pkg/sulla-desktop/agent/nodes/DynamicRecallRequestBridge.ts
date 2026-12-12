// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatMessage } from '../languagemodels/BaseLanguageModel';

/**
 * B's opt-in contract is verified fresh-only support. Unknown, missing,
 * malformed, and throwing provider declarations are unsupported. Resume is
 * intentionally not represented here: it needs a separate scope-bound proof.
 */
export type DynamicMemorySupport = 'unsupported' | 'fresh-only';

/** Opaque, non-secret provider identity owned and resolved by the injected bridge. */
export interface DynamicRecallProviderScope {
  readonly branchId: string;
  readonly sessionId: string;
  readonly providerSessionEpochId: string;
  readonly authorizationScopeId: string;
  readonly providerId: string;
}

export interface DynamicMemoryRevision {
  readonly id:       string;
  readonly revision: string;
}

/**
 * Adapter evidence, not a completion signal. The bridge binds this callback to
 * its trusted scope; the provider never supplies session ids or credentials.
 */
export type DynamicMemoryDeliveryReceipt =
  /** Legacy B adapter receipt confirms only the listed evidence, never a reset. */
  | {
    readonly attemptId: string;
    readonly revisions: readonly DynamicMemoryRevision[];
  }
  | {
    readonly attemptId: string;
    readonly outcome: 'confirmed-eligible';
    readonly revisions: readonly DynamicMemoryRevision[];
    readonly freshSessionResponse?: { readonly outcome: 'confirmed' };
  }
  | {
    readonly attemptId: string;
    readonly outcome: 'fresh-session-confirmed';
  }
  | {
    readonly attemptId: string;
    readonly outcome: 'request-started' | 'no-op' | 'failed' | 'ambiguous' | 'unsupported';
  };

export type DynamicMemoryAcknowledgementResult =
  | 'acknowledged'
  | 'not-confirmed'
  | 'invalid-receipt'
  | 'stale-plan'
  | 'reset-confirmed'
  | 'confirmed-fresh-only'
  | 'no-delivery';

export interface DynamicRecallEligibility {
  /** Workflow prompts never receive recalled user memory. */
  readonly workflow: boolean;
  /** Remote-support sessions are restricted to their support-only context. */
  readonly supportOnly: boolean;
  /** Mirrors the existing per-agent policy; false excludes observation-domain evidence. */
  readonly includeObservations: boolean;
}

export interface DynamicRecallAttemptRequest {
  readonly attemptId: string;
  readonly threadId: string;
  readonly conversationId?: string;
  readonly provider: {
    readonly id: string;
    readonly model: string;
    /** B's explicit provider contract; unsupported providers still reach the bridge. */
    readonly support: DynamicMemorySupport;
  };
  /** Final, already-curated provider messages; the bridge must treat them as read-only. */
  readonly messages: readonly ChatMessage[];
  readonly eligibility: DynamicRecallEligibility;
}

export interface DynamicRecallAttemptPlan {
  /** Must match the concrete request attempt; attempts are never reused for retries or fallback. */
  readonly attemptId: string;
  /** Explicit bridge decision about evidence. Denial does not by itself authorize continuation. */
  readonly decision: 'allow' | 'deny';
  /** Fresh-only is the only mode supported by this request glue; prior receipts never suppress it. */
  readonly mode: 'fresh-only';
  /** Trusted, opaque scope from the bridge. Never derive these identifiers from provider credentials. */
  readonly scope: DynamicRecallProviderScope;
  /** False means the provider attempt must stop rather than risk reusing stale session state. */
  readonly continuationAllowed: boolean;
  /** Passed independently from evidence so a session can be reset with no evidence. */
  readonly resetDynamicMemorySession: boolean;
  /** Empty/omitted for a deny or reset-only plan. */
  readonly renderedEvidence?: string;
  /** Exact id/revision pairs represented by renderedEvidence; empty for reset-only plans. */
  readonly revisions: readonly DynamicMemoryRevision[];
  /** Called only for an adapter-supplied receipt, never inferred from a generic successful reply. */
  readonly onDelivered: (receipt: DynamicMemoryDeliveryReceipt) => DynamicMemoryAcknowledgementResult;
}

/** Request-local port; it is not installed by the current composition root. */
export interface DynamicRecallRequestBridge {
  /**
   * Make an explicit allow/deny decision for every actual provider attempt,
   * including unsupported providers. Always return a plan; missing/malformed
   * plans and errors fail closed. The bridge owns trusted same-session scope
   * resolution and receipt binding. In fresh-only mode, old receipts must not
   * suppress currently authorized evidence.
   */
  prepareAttempt(request: DynamicRecallAttemptRequest): Promise<DynamicRecallAttemptPlan>;
}

/** Optional fields understood by B's dynamic-memory carrier in chatStream. */
export interface DynamicMemoryStreamOptions {
  dynamicMemory?: {
    readonly attemptId: string;
    /** Empty only for reset-only requests; generic success is not a reset receipt. */
    readonly renderedEvidence: string;
    readonly revisions: readonly DynamicMemoryRevision[];
    readonly onDelivered: (receipt: DynamicMemoryDeliveryReceipt) => DynamicMemoryAcknowledgementResult;
  };
  readonly resetDynamicMemorySession: boolean;
}
