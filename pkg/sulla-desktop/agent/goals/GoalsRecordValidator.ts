// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GOALS_RECORD_SCHEMA_VERSION } from './GoalsRecord';

import type {
  GoalsAmbiguityNote,
  GoalsRecord,
  GoalEvidence,
  HeartbeatGoal,
  HeartbeatGoalHistoryEntry,
  HumanGoal,
  HumanGoalHistoryEntry,
  VetoedHeartbeatGoal,
} from './GoalsRecord';

export interface GoalsRecordValidationResult {
  ok: boolean;
  record?: GoalsRecord;
  reason?: 'invalid JSON' | 'invalid record metadata';
  dropped: { humanGoalIds: string[]; heartbeatGoalIds: string[]; vetoIds: string[] };
}

export interface GoalsRecordValidatorLogger {
  warn(message: string): void;
}

/** Sanitizes every read because Sulla Files can be edited outside GoalsPolicy. */
export class GoalsRecordValidator {
  static readonly MAX_TEXT_LENGTH = 4_000;

  constructor(private readonly logger: GoalsRecordValidatorLogger = console) {}

  validateJson(content: string): GoalsRecordValidationResult {
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      return { ok: false, reason: 'invalid JSON', dropped: { humanGoalIds: [], heartbeatGoalIds: [], vetoIds: [] } };
    }
    return this.validate(raw);
  }

  validate(raw: unknown): GoalsRecordValidationResult {
    if (!this.isObject(raw) || !this.isObject(raw.meta)) {
      return { ok: false, reason: 'invalid record metadata', dropped: { humanGoalIds: [], heartbeatGoalIds: [], vetoIds: [] } };
    }
    const meta = raw.meta;
    if (meta.schemaVersion !== GOALS_RECORD_SCHEMA_VERSION || !this.isRevision(meta.humanGoalsRevision) ||
        !(meta.seededAt === null || this.isDate(meta.seededAt)) || !this.isDate(meta.updatedAt)) {
      return { ok: false, reason: 'invalid record metadata', dropped: { humanGoalIds: [], heartbeatGoalIds: [], vetoIds: [] } };
    }

    const dropped = { humanGoalIds: [] as string[], heartbeatGoalIds: [] as string[], vetoIds: [] as string[] };
    const humanGoals = this.array(raw.humanGoals).filter((candidate): candidate is HumanGoal => {
      const valid = this.isHumanGoal(candidate);
      if (!valid) dropped.humanGoalIds.push(this.idOf(candidate));
      return valid;
    }).map(goal => ({ ...goal, evidence: [...goal.evidence].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 3) }));
    const humanIds = new Set(humanGoals.map(goal => goal.id));
    const heartbeatGoals = this.array(raw.heartbeatGoals).filter((candidate): candidate is HeartbeatGoal => {
      const valid = this.isHeartbeatGoal(candidate, humanIds);
      if (!valid) dropped.heartbeatGoalIds.push(this.idOf(candidate));
      return valid;
    });
    const vetoed = this.array(raw.vetoed).filter((candidate): candidate is VetoedHeartbeatGoal => {
      const valid = this.isVeto(candidate);
      if (!valid) dropped.vetoIds.push(this.idOf(candidate));
      return valid;
    });
    const ambiguityNote = this.isAmbiguity(meta.ambiguityNote) ? meta.ambiguityNote : undefined;
    if (dropped.humanGoalIds.length || dropped.heartbeatGoalIds.length || dropped.vetoIds.length) {
      this.logger.warn(`[GoalsRecord] discarded invalid entries ${ JSON.stringify({
        humanGoalIds: dropped.humanGoalIds,
        heartbeatGoalIds: dropped.heartbeatGoalIds,
        vetoIds: dropped.vetoIds,
      }) }`);
    }

    return {
      ok: true,
      record: {
        meta: {
          schemaVersion: GOALS_RECORD_SCHEMA_VERSION,
          humanGoalsRevision: meta.humanGoalsRevision,
          seededAt: meta.seededAt,
          updatedAt: meta.updatedAt,
          ...(ambiguityNote ? { ambiguityNote } : {}),
        },
        humanGoals,
        heartbeatGoals,
        vetoed,
      },
      dropped,
    };
  }

  private isHumanGoal(value: unknown): value is HumanGoal {
    if (!this.isObject(value)) return false;
    const goal = value;
    const valid = this.isId(goal.id) && (goal.horizon === 'life' || goal.horizon === 'project') &&
      (goal.horizon !== 'project' || this.isText(goal.project)) && this.isText(goal.text) &&
      (goal.status === 'active' || goal.status === 'retired') &&
      (goal.projectStatus === undefined || this.isText(goal.projectStatus)) &&
      (goal.nextMilestone === undefined || this.isText(goal.nextMilestone)) &&
      (goal.source === 'explicit' || goal.source === 'inferred') &&
      typeof goal.confidence === 'number' && Number.isFinite(goal.confidence) && goal.confidence >= 0 && goal.confidence <= 1 &&
      Array.isArray(goal.evidence) && goal.evidence.length > 0 && goal.evidence.every(item => this.isEvidence(item)) &&
      (goal.retiredReason === undefined || this.isText(goal.retiredReason)) &&
      Array.isArray(goal.history) && goal.history.every(item => this.isHumanHistory(item));
    return valid;
  }

  private isHeartbeatGoal(value: unknown, humanIds: ReadonlySet<string>): value is HeartbeatGoal {
    if (!this.isObject(value)) return false;
    const goal = value;
    return this.isId(goal.id) && this.isText(goal.text) && this.isText(goal.metric) && this.isText(goal.currentValue) &&
      this.isText(goal.nextMilestone) && this.isText(goal.fitNote) &&
      (goal.citesHumanGoalId === undefined || (this.isId(goal.citesHumanGoalId) && humanIds.has(goal.citesHumanGoalId))) &&
      (goal.status === 'active' || goal.status === 'retired' || goal.status === 'vetoed') &&
      this.isRevision(goal.conflictCheckedAtRevision) && Array.isArray(goal.history) &&
      goal.history.every(item => this.isHeartbeatHistory(item));
  }

  private isEvidence(value: unknown): value is GoalEvidence {
    return this.isObject(value) && this.isText(value.quote) && this.isText(value.conversationId) &&
      this.isText(value.seq) && this.isDate(value.at);
  }

  private isHumanHistory(value: unknown): value is HumanGoalHistoryEntry {
    return this.isObject(value) && this.isDate(value.at) && ['set', 'reshape', 'retire'].includes(String(value.action)) &&
      this.isText(value.reason) && this.isText(value.by) &&
      (value.evidenceRef === undefined || this.isText(value.evidenceRef));
  }

  private isHeartbeatHistory(value: unknown): value is HeartbeatGoalHistoryEntry {
    return this.isObject(value) && this.isDate(value.at) &&
      ['set', 'reshape', 'retire', 'veto', 'conflict_retire'].includes(String(value.action)) &&
      this.isText(value.reason) && this.isText(value.by) &&
      (value.evidenceRef === undefined || this.isText(value.evidenceRef));
  }

  private isVeto(value: unknown): value is VetoedHeartbeatGoal {
    return this.isObject(value) && this.isId(value.id) && this.isText(value.text) &&
      this.isText(value.normalizedText) && this.isDate(value.at) && this.isText(value.reason) && this.isText(value.by);
  }

  private isAmbiguity(value: unknown): value is GoalsAmbiguityNote {
    return this.isObject(value) && this.isDate(value.at) && (value.action === 'retire' || value.action === 'veto') &&
      typeof value.candidateCount === 'number' && Number.isSafeInteger(value.candidateCount) && value.candidateCount > 1 &&
      this.isText(value.by);
  }

  private array(value: unknown): unknown[] { return Array.isArray(value) ? value : [] }
  private isObject(value: unknown): value is Record<string, any> { return !!value && typeof value === 'object' && !Array.isArray(value) }
  private isId(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  }
  private isText(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0 && value.length <= GoalsRecordValidator.MAX_TEXT_LENGTH }
  private isRevision(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }
  private isDate(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value)) }
  private idOf(value: unknown): string { return this.isObject(value) && this.isId(value.id) ? value.id : '<invalid>' }
}
