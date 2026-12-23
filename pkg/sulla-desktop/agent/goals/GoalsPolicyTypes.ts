// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FilesCallerContext } from '../files/containerClient';

export type GoalsExtractionKind = 'goal' | 'project_update' | 'correction' | 'retire' | 'veto_heartbeat_goal';
export type GoalsExtractionClassification = 'commitment' | 'aim' | 'joke' | 'hypothetical' | 'question';

/** Structural twin of S2a's validated writer item; S2b can pass its items directly. */
export interface ValidatedGoalsExtractionItem {
  readonly kind: GoalsExtractionKind;
  readonly classification: GoalsExtractionClassification;
  readonly horizon: 'life' | 'project';
  readonly project?: string;
  readonly text: string;
  readonly projectStatus?: string;
  readonly nextMilestone?: string;
  readonly targetGoalId?: string;
  readonly quote: string;
  readonly conversationId: string;
  readonly seq: string | number;
  readonly evidenceKind: 'explicit' | 'inferred';
  readonly confidence: number;
  readonly sourceCreatedAt: string;
}

export interface GoalsPolicyContext {
  readonly agentId?: string;
  readonly threadId?: string;
  readonly writerThreadId?: string;
  readonly conversationId?: string;
  readonly heartbeatRun?: string;
  readonly filesContext?: FilesCallerContext;
}

export interface GoalsApplyResult {
  readonly appliedIds: readonly string[];
  readonly rejectedCount: number;
  readonly ambiguousCount: number;
}

export interface GoalsConflictCheck {
  readonly revision: number;
  readonly verdict: 'no_conflict' | 'conflict';
  readonly reason: string;
}

export interface HeartbeatGoalInput {
  readonly text: string;
  readonly metric: string;
  readonly currentValue: string;
  readonly nextMilestone: string;
  readonly fitNote: string;
  readonly citesHumanGoalId?: string;
  readonly conflictCheck: GoalsConflictCheck;
}

export interface HeartbeatGoalStatusResult {
  readonly goalId: string;
  readonly status: 'active' | 'retired' | 'vetoed';
  readonly conflictCheckedAtRevision: number;
}
