// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ValidatedGoalsExtractionItem } from '../../goals/GoalsPolicyTypes';

export type { ValidatedGoalsExtractionItem } from '../../goals/GoalsPolicyTypes';

export type GoalsExtractionKind = 'goal' | 'project_update' | 'correction' | 'retire' | 'veto_heartbeat_goal';
export type GoalsExtractionClassification = 'commitment' | 'aim' | 'joke' | 'hypothetical' | 'question';
export type GoalsExtractionHorizon = 'life' | 'project';
export type GoalsExtractionEvidenceKind = 'explicit' | 'inferred';

/** JSON contract returned by the goals-writer model. */
export interface GoalsExtractionItem {
  readonly kind: GoalsExtractionKind;
  readonly classification: GoalsExtractionClassification;
  readonly horizon: GoalsExtractionHorizon;
  readonly project?: string;
  readonly text: string;
  readonly projectStatus?: string;
  readonly nextMilestone?: string;
  readonly targetGoalId?: string;
  readonly quote: string;
  readonly conversationId: string;
  readonly seq: string;
  readonly evidenceKind: GoalsExtractionEvidenceKind;
  readonly confidence: number;
}

export interface GoalsExtraction {
  readonly items: readonly GoalsExtractionItem[];
}

export interface GoalsExtractionRejection {
  readonly itemIndex: number;
  readonly reason: 'malformed' | 'message_not_found' | 'quote_not_verbatim' | 'classification_filtered' | 'target_goal_not_current';
}

export interface GoalsExtractionValidationResult {
  readonly items: readonly ValidatedGoalsExtractionItem[];
  readonly rejected: readonly GoalsExtractionRejection[];
}

export interface GoalsExtractionEvidenceMessage {
  readonly conversationId: string;
  readonly seq: string;
  readonly createdAt: Date | string;
  readonly text: string;
  /** Seeded summaries are inferred even if their wording resembles a direct commitment. */
  readonly evidenceKind?: GoalsExtractionEvidenceKind;
}

export class GoalsExtractionValidationError extends Error {
  constructor(readonly code: 'invalid_json' | 'invalid_contract') {
    super(`Goals extraction ${ code }`);
    this.name = 'GoalsExtractionValidationError';
  }
}

/** Strictly validates model output against the exact bounded source batch. */
export class GoalsExtractionValidator {
  static readonly MAX_TEXT_CHARS = 4_000;

  validate(
    raw: unknown,
    sourceMessages: readonly GoalsExtractionEvidenceMessage[],
    allowedTargetGoalIds: readonly string[] = [],
  ): GoalsExtractionValidationResult {
    const parsed = this.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { items?: unknown }).items)) {
      throw new GoalsExtractionValidationError('invalid_contract');
    }

    const byReference = new Map<string, GoalsExtractionEvidenceMessage>();
    for (const message of sourceMessages) byReference.set(this.reference(message.conversationId, message.seq), message);

    const items: ValidatedGoalsExtractionItem[] = [];
    const rejected: GoalsExtractionRejection[] = [];
    (parsed as GoalsExtraction).items.forEach((candidate, itemIndex) => {
      if (!this.isItem(candidate)) {
        rejected.push({ itemIndex, reason: 'malformed' });
        return;
      }

      const message = byReference.get(this.reference(candidate.conversationId, candidate.seq));
      if (!message) {
        rejected.push({ itemIndex, reason: 'message_not_found' });
        return;
      }
      if (!message.text.includes(candidate.quote)) {
        rejected.push({ itemIndex, reason: 'quote_not_verbatim' });
        return;
      }
      if (candidate.targetGoalId && !allowedTargetGoalIds.includes(candidate.targetGoalId)) {
        rejected.push({ itemIndex, reason: 'target_goal_not_current' });
        return;
      }
      if (candidate.classification === 'joke' || candidate.classification === 'hypothetical' || candidate.classification === 'question') {
        rejected.push({ itemIndex, reason: 'classification_filtered' });
        return;
      }

      items.push({
        ...candidate,
        evidenceKind: message.evidenceKind === 'inferred' ? 'inferred' : candidate.evidenceKind,
        sourceCreatedAt: this.isoDate(message.createdAt),
      });
    });

    return { items, rejected };
  }

  private parse(raw: unknown): unknown {
    if (typeof raw !== 'string') return raw;
    try {
      return JSON.parse(raw);
    } catch {
      throw new GoalsExtractionValidationError('invalid_json');
    }
  }

  private isItem(value: unknown): value is GoalsExtractionItem {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const item = value as Record<string, unknown>;
    const kind = ['goal', 'project_update', 'correction', 'retire', 'veto_heartbeat_goal'].includes(String(item.kind));
    const classification = ['commitment', 'aim', 'joke', 'hypothetical', 'question'].includes(String(item.classification));
    const horizon = item.horizon === 'life' || item.horizon === 'project';
    const evidenceKind = item.evidenceKind === 'explicit' || item.evidenceKind === 'inferred';
    const confidence = typeof item.confidence === 'number' && Number.isFinite(item.confidence) && item.confidence >= 0 && item.confidence <= 1;
    const requiredText = this.isBoundedString(item.text, true)
      && this.isBoundedString(item.quote, true)
      && this.isBoundedString(item.conversationId, true)
      && this.isSequence(item.seq);
    const optionalText = ['project', 'projectStatus', 'nextMilestone', 'targetGoalId']
      .every(key => item[key] === undefined || this.isBoundedString(item[key], true));

    return kind && classification && horizon && evidenceKind && confidence && requiredText && optionalText
      && (item.horizon !== 'project' || this.isBoundedString(item.project, true));
  }

  private isBoundedString(value: unknown, nonEmpty: boolean): value is string {
    return typeof value === 'string' && value.length <= GoalsExtractionValidator.MAX_TEXT_CHARS
      && (!nonEmpty || value.trim().length > 0);
  }

  private isSequence(value: unknown): value is string {
    return (typeof value === 'string' && /^\d+$/.test(value))
      || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  }

  private reference(conversationId: string, seq: string | number): string {
    return `${ conversationId }\u0000${ String(seq) }`;
  }

  private isoDate(value: Date | string): string {
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new GoalsExtractionValidationError('invalid_contract');
    return date.toISOString();
  }
}
