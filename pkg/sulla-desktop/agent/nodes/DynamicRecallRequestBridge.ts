// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatMessage } from '../languagemodels/BaseLanguageModel';

export type DynamicMemorySupport = 'unsupported' | 'fresh-only' | 'fresh-and-resume';

export interface DynamicMemoryRevision {
  id:       string;
  revision: string;
}

export interface DynamicMemoryDeliveryReceipt {
  attemptId: string;
  revisions: readonly DynamicMemoryRevision[];
}

export interface DynamicRecallEligibility {
  /** Workflow prompts never receive recalled user memory. */
  workflow: boolean;
  /** Remote-support sessions are restricted to their support-only context. */
  supportOnly: boolean;
  /** Mirrors the existing per-agent policy; false excludes observation-domain evidence. */
  includeObservations: boolean;
}

export interface DynamicRecallAttemptRequest {
  attemptId:     string;
  threadId:      string;
  conversationId?: string;
  provider: {
    id:      string;
    model:   string;
    support: DynamicMemorySupport;
  };
  /** Final, already-curated provider messages; the bridge must treat them as read-only. */
  messages: readonly ChatMessage[];
  eligibility: DynamicRecallEligibility;
}

export interface DynamicRecallAttemptPlan {
  /** Must match the request attemptId; attempts are never reused across retries or fallback. */
  attemptId: string;
  renderedEvidence?: string;
  revisions: readonly DynamicMemoryRevision[];
  /** Passed separately from evidence so a session can be reset with no evidence. */
  resetDynamicMemorySession?: boolean;
  /**
   * True only when any required session reset was authoritatively verified
   * (or no reset was needed); false fails closed for evidence and acknowledgement.
   */
  resetVerified: boolean;
  /**
   * Called only after a fresh, successful provider result. Without a matching
   * receipt it must not acknowledge evidence as delivered.
   */
  onFreshSuccessfulCompletion(input: {
    attemptId: string;
    receipt?:  DynamicMemoryDeliveryReceipt;
  }): void | Promise<void>;
}

/** Request-local port; it is not installed by the current composition root. */
export interface DynamicRecallRequestBridge {
  /**
   * Re-plan and authoritatively revalidate on every actual provider attempt.
   * Do not persist messages/evidence or acknowledge delivery from this method.
   * Honor all eligibility flags; when evidence is disallowed, a reset-only
   * plan is still permitted.
   */
  prepareAttempt(request: DynamicRecallAttemptRequest): Promise<DynamicRecallAttemptPlan | undefined>;
}

/** Optional fields understood by the dynamic-memory carrier in chatStream. */
export interface DynamicMemoryStreamOptions {
  dynamicMemory?: {
    attemptId:        string;
    renderedEvidence: string;
    revisions:        readonly DynamicMemoryRevision[];
    onDelivered(receipt: DynamicMemoryDeliveryReceipt): void;
  };
  resetDynamicMemorySession?: boolean;
}
