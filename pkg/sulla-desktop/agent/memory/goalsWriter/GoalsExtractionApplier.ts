// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ValidatedGoalsExtractionItem } from './GoalsExtraction';

export interface GoalsWriterGoalReference {
  readonly id: string;
  readonly text: string;
}

export interface GoalsWriterGoalContext {
  readonly humanGoals: readonly GoalsWriterGoalReference[];
  readonly heartbeatGoals: readonly GoalsWriterGoalReference[];
}

export interface GoalsExtractionApplyContext {
  readonly writerThreadId: string;
  readonly conversationId: string;
  readonly fromSeq: string;
  readonly toSeq: string;
}

export interface GoalsExtractionApplyResult {
  readonly ok: boolean;
  readonly appliedIds: readonly string[];
  readonly rejected: readonly { readonly itemIndex: number; readonly reason: string }[];
}

/** Keeps the background writer independent from the record implementation. */
export interface GoalsExtractionApplier {
  /** False when the production policy path is unavailable. */
  readonly active: boolean;
  activeGoals(context: GoalsExtractionApplyContext): Promise<GoalsWriterGoalContext>;
  apply(items: readonly ValidatedGoalsExtractionItem[], context: GoalsExtractionApplyContext): Promise<GoalsExtractionApplyResult>;
}
