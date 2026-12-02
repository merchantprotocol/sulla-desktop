// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type DecisionAuthority = 'human' | 'any';
export type DecisionAgentAction = 'answer' | 'pass';
export type DecisionActor = { kind: 'human' } | { kind: 'agent'; agentId?: string; label?: string; threadId?: string; note?: string };
export type DecisionRouteEntry = {
  threadId: string;
  channel: string;
  agentId: string;
  label?: string;
  jobId?: string;
  taskIndex?: number;
  spawnMode?: 'sync' | 'async';
  kind: 'agent' | 'human';
};
export type DecisionRouteHistoryEntry = {
  threadId: string;
  agentId: string;
  action: 'answered' | 'passed' | 'denied' | 'approved' | 'deferred' | 'timeout' | 'unavailable';
  at: number;
  note?: string;
};
export interface DecisionPayload extends Record<string, unknown> {
  filesPublishRequestId?: string;
  fileId?: string;
  versionId?: string;
  path?: string;
  itemName?: string;
  itemKind?: 'agent' | 'skill' | 'workflow' | 'function' | 'recipe' | null;
  draftVersionLabel?: string;
  publishedVersionId?: string | null;
  publishedVersionLabel?: string | null;
  reason?: string | null;
  publishApprovalStatus?: 'pending' | 'published' | 'declined' | 'superseded' | 'expired' | 'failed';
  /** retryable: Files gave no definitive answer, so a later start may try again. */
  publishOutcome?: { state: 'published' | 'failed'; at: number; error?: string; retryable?: boolean };
  /** decisionId is '' when another version was published in Files without a newer decision. */
  supersededBy?: { decisionId: string; versionId: string; versionLabel: string };
  supersededAt?: number;
  /** The outcome the requesting agent was already told, so a restart never repeats it. */
  outcomeDelivered?: { state: string; at?: number };
  /** When Files acknowledged rejecting this declined, superseded or expired request. */
  filesRejectedAt?: number;
  answerRoute?: string;
  decisionAuthority?: string;
  askerJobId?: string;
  askerTaskIndex?: string;
  lateAnswerDelivered?: string;
}
export interface DecisionRoute {
  authority: DecisionAuthority;
  chain: DecisionRouteEntry[];
  holderIndex: number;
  holderSince: number;
  holderDeadline?: number | null;
  deliveredAt?: number | null;
  history: DecisionRouteHistoryEntry[];
}

/** Original delegated execution that created a question; never recomputed on settlement. */
export type DecisionAskerCustody = Readonly<{
  jobId: string;
  taskIndex: number;
  threadId: string;
  generation: number;
}>;

/** The original string array remains the compatibility projection for older clients. */
export interface DecisionAnswerItem {
  question: string;
  selected: string[];
  selection?: { choices: string[]; freeText?: string };
}

export interface DecisionRecord {
  id:                      string;
  conversationId:          string;
  channel:                 string;
  title:                   string;
  kind:                    'approval' | 'question';
  status:                  'pending' | 'deferred' | 'approved' | 'denied' | 'answered' | 'expired';
  createdAt:               number;
  expiresAt:               number;
  /** Server settlement time in epoch milliseconds (question answers and Files publish outcomes). */
  settledAt?:              number;
  settledBy?:              string;
  note?:                   string | null;
  error?:                  string | null;
  toolName?:               string;
  /** Inbox lifetime is independent of the execution wait/approval lease. */
  attention?:              'active' | 'dismissed' | 'answered';
  answerDelivery?:         'queued' | 'processing' | 'delivered' | 'interrupted' | 'unavailable';
  answerAttempt?:          string;
  /** Presentation-only link to a newer answered copy; never settles another request. */
  supersededBy?:           string;
  /** Exact durable ancestry; kept after completed worker jobs are pruned. */
  relatedConversationIds?: string[];
  /** The human-visible chat that shows this decision's one card (nearest visible chat above the asker). Omitted by legacy records. */
  cardConversationId?:     string;
  cardChannel?:            string;
  /** Durable identity of an agent that requested an approval from a delegated thread. */
  requestedBy?: { agentId?: string; label?: string; jobId?: string; taskIndex?: number };
  /** Verified original execution of the delegated asker, separate from card placement. */
  askerCustody?: DecisionAskerCustody;
  /** New inbox questions explicitly distinguish a chat from a delegated execution. */
  questionOrigin?: 'ordinary' | 'delegated';
  /** Trusted card copy persisted with the decision, never recovered from transcript text. */
  approvalPresentation?: { reason: string; command: string; origin: { kind: string } };
  /** Parent-first authority snapshot and current holder; omitted by legacy records. */
  route?: DecisionRoute;
  /** Persisted identity of the actor who completed the decision; omitted by legacy records. */
  answeredBy?: DecisionActor;
  /** A question with `freeText` is answered in the human's own words and may have no options. */
  questions?:              { question: string; header?: string; multiSelect?: boolean; task?: boolean; command?: string; freeText?: boolean; options: { label: string; description?: string }[] }[];
  /** What the user chose, kept so an answer survives even if delivering it fails. */
  answers?:                DecisionAnswerItem[];
  /** Opaque, local-only action data consumed by the Desktop main process. */
  payload?:                DecisionPayload;
}
export interface DecisionResponse {
  id:             string;
  conversationId: string;
  action:         'approved' | 'denied' | 'answered' | 'deferred' | 'passed';
  answers?:       DecisionAnswerItem[];
  note?:          string;
}
export interface DecisionOutcome {
  status:  DecisionRecord['status'];
  answers: DecisionAnswerItem[];
  answeredBy?: DecisionActor;
  note?: string;
}
