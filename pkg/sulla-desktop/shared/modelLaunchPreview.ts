// SPDX-License-Identifier: GPL-2.0-or-later
import type { ModelCandidate } from '../agent/languagemodels/modelRouter';
import type { AgentModelChoice } from '../agent/languagemodels/modelRoutingTypes';
import type { AgentModelTiers, TierSkipCode } from '../agent/languagemodels/agentModelTiers';

export type ModelLaunchPreviewReasonCode =
  | 'pending-publication' | 'source-draft-model-tiers' | 'source-saved-model-tiers' | 'source-saved-model-order'
  | 'source-workflow-model-order' | 'source-chat-picker' | 'source-chat-model-choice' | 'source-model-class' | 'source-model-pin' | 'source-shared-model-list'
  | 'provider-backoff' | 'choices-skipped' | 'fallback-to-shared-list' | 'no-eligible-model' | 'provider-connection-unavailable'
  | 'route-unavailable' | 'agent-unavailable' | 'invalid-chat-model-choice' | 'chat-picker-selected-model' | 'chat-picker-routed-agent'
  | 'agent-undetermined-at-handoff' | 'agent-selected-at-handoff' | 'independent-review-excludes-implementation-company';

/** Backend-to-renderer facts only. The renderer owns all human-readable copy. */
export interface ModelLaunchPreviewReason {
  code: ModelLaunchPreviewReasonCode;
  args?: Record<string, string | number>;
}

export type ModelLaunchPreviewSkippedReasonCode = TierSkipCode | 'route-filtered';

export type ModelLaunchRequestPolicy =
  | { code: 'exact-model-required'; candidate: ModelCandidate }
  | { code: 'first-choice-unavailable'; candidate: ModelCandidate }
  | { code: 'override-policy'; policy: 'never' | 'listed' | 'any' };

export interface ModelLaunchPreview {
  status: 'ready' | 'waiting' | 'blocked' | 'deferred';
  agent?: string;
  reasons: ModelLaunchPreviewReason[];
  candidates: ModelCandidate[];
  skipped?: { candidate: ModelCandidate; reasonCode: ModelLaunchPreviewSkippedReasonCode }[];
  launchRequestPolicy?: ModelLaunchRequestPolicy;
}

export interface AgentPreviewRequest {
  slug?: string;
  agentId?: string;
  choice?: AgentModelChoice;
  /** Omitted reads the saved binding. Null previews returning to the shared choice. */
  modelTiers?: AgentModelTiers | null;
}
