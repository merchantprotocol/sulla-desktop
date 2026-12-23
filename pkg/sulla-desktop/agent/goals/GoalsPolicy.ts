// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import type { FilesCallerContext } from '../files/containerClient';
import { GoalsRecordRepository } from './GoalsRecordRepository';

import type { GoalsRecord } from './GoalsRecord';
import type { HeartbeatGoal, GoalEvidence, HumanGoal, HumanGoalHistoryEntry } from './GoalsRecord';
import type { GoalsRecordReadResult } from './GoalsRecordRepository';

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

export class GoalsPolicyError extends Error {}
export class GoalsStaleRevisionError extends GoalsPolicyError {}

/** The only mutation boundary for human and Heartbeat goals. */
export class GoalsPolicy {
  static readonly MAX_ACTIVE_HEARTBEAT_GOALS = 3;
  private readonly repository: GoalsRecordRepository;
  private readonly now: () => Date;
  private readonly makeId: () => string;

  constructor(
    repository: GoalsRecordRepository = new GoalsRecordRepository(),
    now: () => Date = () => new Date(),
    makeId: () => string = randomUUID,
  ) {
    this.repository = repository;
    this.now = now;
    this.makeId = makeId;
  }

  read(context: GoalsPolicyContext = {}): Promise<GoalsRecordReadResult> {
    return this.repository.read({ callerContext: this.filesContext(context) });
  }

  async applyHumanGoalUpsert(items: readonly ValidatedGoalsExtractionItem[], ctx: GoalsPolicyContext = {}): Promise<GoalsApplyResult> {
    return this.repository.update(record => {
      const appliedIds: string[] = [];
      let rejectedCount = 0;
      let ambiguousCount = 0;
      for (const item of items) {
        if (item.classification !== 'commitment' && item.classification !== 'aim') {
          rejectedCount++;
          continue;
        }
        if (item.kind === 'retire') {
          const outcome = this.retireFromExtraction(record, item, ctx);
          if (outcome.id) appliedIds.push(outcome.id);
          if (outcome.ambiguous) ambiguousCount++;
          continue;
        }
        if (item.kind === 'veto_heartbeat_goal') {
          const outcome = this.vetoFromExtraction(record, item, ctx);
          if (outcome.id) appliedIds.push(outcome.id);
          if (outcome.ambiguous) ambiguousCount++;
          continue;
        }
        const outcome = this.upsertHumanGoal(record, item, ctx);
        if (outcome.id) appliedIds.push(outcome.id);
        else rejectedCount++;
      }
      return { appliedIds, rejectedCount, ambiguousCount };
    }, this.filesContext(ctx));
  }

  async retireHumanGoal(goalId: string, reason: string, ctx: GoalsPolicyContext = {}): Promise<boolean> {
    this.requireText(goalId, 'goalId');
    this.requireText(reason, 'reason');
    return this.repository.update(record => {
      const goal = record.humanGoals.find(item => item.id === goalId);
      if (!goal || goal.status === 'retired') return false;
      const at = this.at();
      goal.status = 'retired';
      goal.retiredReason = reason.trim();
      goal.history.push({ at, action: 'retire', reason: reason.trim(), by: this.by(ctx) });
      this.bumpHumanRevision(record, at);
      return true;
    }, this.filesContext(ctx));
  }

  async vetoHeartbeatGoal(target: { goalId?: string; text?: string; reason: string }, ctx: GoalsPolicyContext = {}): Promise<{ vetoedId?: string; ambiguous: boolean }> {
    this.requireText(target.reason, 'reason');
    if (!target.goalId) this.requireText(target.text, 'text');
    return this.repository.update(record => {
      const matches = target.goalId
        ? record.heartbeatGoals.filter(goal => goal.id === target.goalId && goal.status === 'active')
        : record.heartbeatGoals.filter(goal => goal.status === 'active' && this.normalize(goal.text) === this.normalize(target.text ?? ''));
      if (matches.length > 1) {
        this.noteAmbiguity(record, 'veto', matches.length, ctx);
        return { ambiguous: true };
      }
      const goal = matches[0];
      const text = goal?.text ?? target.text?.trim() ?? '';
      const veto = this.addVeto(record, text, target.reason.trim(), ctx);
      if (!goal) return { ...(veto ? { vetoedId: veto.id } : {}), ambiguous: false };
      const at = this.at();
      goal.status = 'vetoed';
      goal.history.push({ at, action: 'veto', reason: target.reason.trim(), by: this.by(ctx) });
      record.meta.updatedAt = at;
      return { vetoedId: veto?.id ?? goal.id, ambiguous: false };
    }, this.filesContext(ctx));
  }

  async markSeeded(ctx: GoalsPolicyContext = {}): Promise<void> {
    await this.repository.update(record => {
      if (record.meta.seededAt === null) {
        record.meta.seededAt = this.at();
        record.meta.updatedAt = record.meta.seededAt;
      }
    }, this.filesContext(ctx));
  }

  async setHeartbeatGoal(input: HeartbeatGoalInput, ctx: GoalsPolicyContext = {}): Promise<string> {
    this.validateHeartbeatInput(input);
    return this.repository.update(record => {
      this.requireFreshRevision(input.conflictCheck.revision, record);
      this.requireNoVeto(input.text, record);
      this.requireCitation(input.citesHumanGoalId, record);
      if (record.heartbeatGoals.filter(goal => goal.status === 'active').length >= GoalsPolicy.MAX_ACTIVE_HEARTBEAT_GOALS) {
        throw new GoalsPolicyError('At most three Heartbeat goals may be active');
      }
      const at = this.at();
      const goal: HeartbeatGoal = {
        id: this.makeId(),
        text: input.text.trim(),
        metric: input.metric.trim(),
        currentValue: input.currentValue.trim(),
        nextMilestone: input.nextMilestone.trim(),
        fitNote: input.fitNote.trim(),
        ...(input.citesHumanGoalId ? { citesHumanGoalId: input.citesHumanGoalId } : {}),
        status: 'active',
        conflictCheckedAtRevision: input.conflictCheck.revision,
        history: [{ at, action: 'set', reason: input.conflictCheck.reason.trim(), by: this.by(ctx) }],
      };
      record.heartbeatGoals.push(goal);
      record.meta.updatedAt = at;
      return goal.id;
    }, this.filesContext(ctx));
  }

  async reshapeHeartbeatGoal(goalId: string, input: HeartbeatGoalInput, ctx: GoalsPolicyContext = {}): Promise<string> {
    this.requireText(goalId, 'goalId');
    this.validateHeartbeatInput(input);
    return this.repository.update(record => {
      this.requireFreshRevision(input.conflictCheck.revision, record);
      this.requireNoVeto(input.text, record);
      this.requireCitation(input.citesHumanGoalId, record);
      const goal = record.heartbeatGoals.find(item => item.id === goalId && item.status === 'active');
      if (!goal) throw new GoalsPolicyError('Active Heartbeat goal not found');
      const at = this.at();
      goal.text = input.text.trim();
      goal.metric = input.metric.trim();
      goal.currentValue = input.currentValue.trim();
      goal.nextMilestone = input.nextMilestone.trim();
      goal.fitNote = input.fitNote.trim();
      goal.citesHumanGoalId = input.citesHumanGoalId;
      goal.conflictCheckedAtRevision = input.conflictCheck.revision;
      goal.history.push({ at, action: 'reshape', reason: input.conflictCheck.reason.trim(), by: this.by(ctx) });
      record.meta.updatedAt = at;
      return goal.id;
    }, this.filesContext(ctx));
  }

  async retireHeartbeatGoal(goalId: string, reason: string, ctx: GoalsPolicyContext = {}, conflictRetire = false): Promise<boolean> {
    this.requireText(goalId, 'goalId');
    this.requireText(reason, 'reason');
    return this.repository.update(record => {
      const goal = record.heartbeatGoals.find(item => item.id === goalId && item.status === 'active');
      if (!goal) return false;
      const at = this.at();
      goal.status = 'retired';
      goal.history.push({ at, action: conflictRetire ? 'conflict_retire' : 'retire', reason: reason.trim(), by: this.by(ctx) });
      record.meta.updatedAt = at;
      return true;
    }, this.filesContext(ctx));
  }

  async markConflictChecked(goalId: string, check: GoalsConflictCheck, ctx: GoalsPolicyContext = {}): Promise<HeartbeatGoalStatusResult> {
    this.requireText(goalId, 'goalId');
    this.requireConflictCheck(check);
    return this.repository.update(record => {
      this.requireFreshRevision(check.revision, record);
      const goal = record.heartbeatGoals.find(item => item.id === goalId && item.status === 'active');
      if (!goal) throw new GoalsPolicyError('Active Heartbeat goal not found');
      const at = this.at();
      goal.conflictCheckedAtRevision = check.revision;
      if (check.verdict === 'conflict') {
        goal.status = 'retired';
        goal.history.push({ at, action: 'conflict_retire', reason: check.reason.trim(), by: this.by(ctx) });
      } else {
        goal.history.push({ at, action: 'reshape', reason: `Conflict check: ${ check.reason.trim() }`, by: this.by(ctx) });
      }
      record.meta.updatedAt = at;
      return { goalId: goal.id, status: goal.status, conflictCheckedAtRevision: goal.conflictCheckedAtRevision };
    }, this.filesContext(ctx));
  }

  private upsertHumanGoal(record: GoalsRecord, item: ValidatedGoalsExtractionItem, ctx: GoalsPolicyContext): { id?: string } {
    const matches = this.findHumanMatches(record, item);
    if (matches.length > 1) return {};
    const existing = matches[0];
    const evidence: GoalEvidence = {
      quote: item.quote,
      conversationId: item.conversationId,
      seq: String(item.seq),
      at: item.sourceCreatedAt,
    };
    const at = this.at();
    const source = item.evidenceKind;
    if (!existing) {
      if (item.kind === 'correction') return {};
      const goal: HumanGoal = {
        id: this.makeId(), horizon: item.horizon,
        ...(item.project ? { project: item.project } : {}),
        text: item.text.trim(), status: 'active', source, confidence: item.confidence,
        evidence: [evidence], history: [{ at, action: 'set', reason: 'validated conversation evidence', by: this.by(ctx), evidenceRef: this.evidenceRef(item) }],
        ...(item.projectStatus ? { projectStatus: item.projectStatus } : {}),
        ...(item.nextMilestone ? { nextMilestone: item.nextMilestone } : {}),
      };
      record.humanGoals.push(goal);
      this.bumpHumanRevision(record, at);
      return { id: goal.id };
    }

    const before = JSON.stringify(existing);
    const latestAt = existing.evidence.reduce((latest, candidate) => candidate.at > latest ? candidate.at : latest, '');
    const explicitCanReplace = source === 'explicit' &&
      (existing.source === 'inferred' || evidence.at >= latestAt);
    const inferredCanReplace = source === 'inferred' && existing.source === 'inferred' && evidence.at >= latestAt;
    if (explicitCanReplace || inferredCanReplace) {
      existing.text = item.text.trim();
      if (item.project) existing.project = item.project;
      if (item.projectStatus !== undefined) existing.projectStatus = item.projectStatus;
      if (item.nextMilestone !== undefined) existing.nextMilestone = item.nextMilestone;
      if (source === 'explicit') existing.source = 'explicit';
      if (existing.status === 'retired' && source === 'explicit') {
        existing.status = 'active';
        delete existing.retiredReason;
      }
    }
    existing.confidence = Math.max(existing.confidence, item.confidence);
    if (!existing.evidence.some(old => old.conversationId === evidence.conversationId && old.seq === evidence.seq && old.quote === evidence.quote)) {
      existing.evidence = [...existing.evidence, evidence].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 3);
    }
    if (JSON.stringify(existing) !== before) {
      const history: HumanGoalHistoryEntry = {
        at, action: 'reshape', reason: 'validated conversation evidence', by: this.by(ctx), evidenceRef: this.evidenceRef(item),
      };
      existing.history.push(history);
      this.bumpHumanRevision(record, at);
    }
    return { id: existing.id };
  }

  private retireFromExtraction(record: GoalsRecord, item: ValidatedGoalsExtractionItem, ctx: GoalsPolicyContext): { id?: string; ambiguous?: boolean } {
    const matches = this.findHumanMatches(record, item);
    if (matches.length > 1) {
      this.noteAmbiguity(record, 'retire', matches.length, ctx);
      return { ambiguous: true };
    }
    const goal = matches[0];
    if (!goal || goal.status === 'retired') return {};
    const at = this.at();
    goal.status = 'retired';
    goal.retiredReason = item.text.trim();
    goal.history.push({ at, action: 'retire', reason: item.text.trim(), by: this.by(ctx), evidenceRef: this.evidenceRef(item) });
    this.bumpHumanRevision(record, at);
    return { id: goal.id };
  }

  private vetoFromExtraction(record: GoalsRecord, item: ValidatedGoalsExtractionItem, ctx: GoalsPolicyContext): { id?: string; ambiguous?: boolean } {
    const matches = item.targetGoalId
      ? record.heartbeatGoals.filter(goal => goal.id === item.targetGoalId && goal.status === 'active')
      : record.heartbeatGoals.filter(goal => goal.status === 'active' && this.normalize(goal.text) === this.normalize(item.text));
    if (matches.length > 1) {
      this.noteAmbiguity(record, 'veto', matches.length, ctx);
      return { ambiguous: true };
    }
    const goal = matches[0];
    const veto = this.addVeto(record, goal?.text ?? item.text, item.text, ctx);
    if (goal) {
      const at = this.at();
      goal.status = 'vetoed';
      goal.history.push({ at, action: 'veto', reason: item.text.trim(), by: this.by(ctx), evidenceRef: this.evidenceRef(item) });
      record.meta.updatedAt = at;
    }
    return { ...(veto ? { id: veto.id } : {}), ambiguous: false };
  }

  private addVeto(record: GoalsRecord, text: string, reason: string, ctx: GoalsPolicyContext) {
    const normalizedText = this.normalize(text);
    if (!normalizedText || record.vetoed.some(item => item.normalizedText === normalizedText)) return undefined;
    const veto = { id: this.makeId(), text: text.trim(), normalizedText, at: this.at(), reason: reason.trim(), by: this.by(ctx) };
    record.vetoed.push(veto);
    record.meta.updatedAt = veto.at;
    return veto;
  }

  private findHumanMatches(record: GoalsRecord, item: ValidatedGoalsExtractionItem): HumanGoal[] {
    if (item.targetGoalId) return record.humanGoals.filter(goal => goal.id === item.targetGoalId);
    const target = this.normalize(item.text);
    return record.humanGoals.filter(goal => goal.horizon === item.horizon && this.normalize(goal.text) === target &&
      (item.project === undefined || this.normalize(goal.project ?? '') === this.normalize(item.project)));
  }

  private noteAmbiguity(record: GoalsRecord, action: 'retire' | 'veto', candidateCount: number, ctx: GoalsPolicyContext): void {
    record.meta.ambiguityNote = { at: this.at(), action, candidateCount, by: this.by(ctx) };
    record.meta.updatedAt = record.meta.ambiguityNote.at;
  }

  private requireFreshRevision(revision: number, record: GoalsRecord): void {
    if (!Number.isSafeInteger(revision) || revision !== record.meta.humanGoalsRevision) {
      throw new GoalsStaleRevisionError(`Conflict check is stale; current human-goals revision is ${ record.meta.humanGoalsRevision }`);
    }
  }

  private requireNoVeto(text: string, record: GoalsRecord): void {
    const normalized = this.normalize(text);
    if (record.vetoed.some(item => item.normalizedText === normalized)) throw new GoalsPolicyError('This goal matches a vetoed goal and must not be re-proposed');
  }

  private requireCitation(id: string | undefined, record: GoalsRecord): void {
    if (id && !record.humanGoals.some(goal => goal.id === id)) throw new GoalsPolicyError('citesHumanGoalId does not exist');
  }

  private validateHeartbeatInput(input: HeartbeatGoalInput): void {
    for (const [name, value] of Object.entries({ text: input.text, metric: input.metric, currentValue: input.currentValue, nextMilestone: input.nextMilestone, fitNote: input.fitNote })) {
      this.requireText(value, name);
    }
    this.requireConflictCheck(input.conflictCheck);
    if (input.conflictCheck.verdict !== 'no_conflict') {
      throw new GoalsPolicyError('Set and reshape require a no-conflict check');
    }
  }

  private requireConflictCheck(check: GoalsConflictCheck): void {
    if (!check || typeof check !== 'object' || !Number.isSafeInteger(check.revision) ||
        (check.verdict !== 'no_conflict' && check.verdict !== 'conflict') || typeof check.reason !== 'string' || !check.reason.trim()) {
      throw new GoalsPolicyError('A conflict check with revision, verdict, and reason is required');
    }
  }

  private requireText(value: unknown, field: string): asserts value is string {
    if (typeof value !== 'string' || !value.trim() || value.length > 4_000) throw new GoalsPolicyError(`${ field } must be a non-empty string of at most 4000 characters`);
  }

  private evidenceRef(item: ValidatedGoalsExtractionItem): string { return `${ item.conversationId}:${ String(item.seq) }` }
  private at(): string { return this.now().toISOString() }
  private normalize(value: string): string { return value.normalize('NFKD').toLowerCase().replace(/\p{Diacritic}/gu, '').replace(/[^\p{Letter}\p{Number}]+/gu, ' ').trim() }
  private bumpHumanRevision(record: GoalsRecord, at: string): void {
    record.meta.humanGoalsRevision++;
    record.meta.updatedAt = at;
  }

  private by(ctx: GoalsPolicyContext): string {
    const agentId = ctx.agentId ?? ctx.filesContext?.agent_id;
    const threadId = ctx.threadId ?? ctx.writerThreadId ?? ctx.filesContext?.thread_id;
    const parts = [agentId ? `agent:${ agentId }` : '', threadId ? `thread:${ threadId }` : '', ctx.heartbeatRun ? `heartbeatRun:${ ctx.heartbeatRun }` : ''].filter(Boolean);
    return parts.join('/') || 'goals-policy';
  }

  private filesContext(ctx: GoalsPolicyContext): FilesCallerContext {
    return ctx.filesContext ?? {
      ...(ctx.agentId ? { agent_id: ctx.agentId } : {}),
      ...(ctx.threadId || ctx.writerThreadId ? { thread_id: ctx.threadId ?? ctx.writerThreadId } : {}),
    };
  }
}

export interface HeartbeatGoalStatusResult {
  readonly goalId: string;
  readonly status: 'active' | 'retired' | 'vetoed';
  readonly conflictCheckedAtRevision: number;
}
