// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionActor, DecisionAgentAction, DecisionRecord, DecisionResponse, DecisionRouteEntry, DecisionRouteHistoryEntry } from '@pkg/shared/decisions';
import type { DecisionAuthorityPolicy } from './DecisionAuthorityPolicy';
import type { DecisionHolderNotifier } from './DecisionHolderNotifier';
import type { DecisionRoutePatch, DecisionTransitionActor } from '../repositories/DecisionRouteTransitionSqlBuilder';

export interface DecisionEscalationRepository {
  findById(id: string): Promise<DecisionRecord | undefined>;
  claimHolder(id: string, expectedIndex: number, actor: DecisionTransitionActor, patch: DecisionRoutePatch): Promise<boolean>;
  advanceHolder(id: string, expectedIndex: number, actor: DecisionTransitionActor, patch: DecisionRoutePatch,
    history: DecisionRouteHistoryEntry, deadlineNow?: number): Promise<boolean>;
}

export interface DecisionResolveAs { (actor: DecisionActor, response: DecisionResponse): Promise<{ settled: boolean; conversationId?: string; reason?: string; late?: boolean; closed?: boolean }> }

/** Sends a question to its immediate parent but never makes that parent its exclusive answerer. */
export class DecisionEscalationService {
  private readonly delivering = new Set<string>();

  constructor(
    private readonly records: DecisionEscalationRepository,
    private readonly authority: DecisionAuthorityPolicy,
    private readonly notifier: DecisionHolderNotifier,
    private readonly resolveAs: DecisionResolveAs,
    private readonly changed: (record: DecisionRecord) => void = () => undefined,
    private readonly clock: () => number = Date.now,
  ) {}

  async start(record: DecisionRecord): Promise<void> {
    if (!record.route || record.route.deliveredAt != null) return;
    await this.deliverCurrent(record);
  }

  async answerAsAgent(threadId: string, decisionId: string, action: DecisionAgentAction, answers?: DecisionResponse['answers'], note?: string) {
    const record = await this.records.findById(decisionId);
    if (!record) return { settled: false, reason: 'Decision not found.' };
    if (!this.authority.allows(record, action, 'agent')) return { settled: false, reason: 'Action does not match this decision.' };
    const ancestor = this.agentAncestor(record, threadId);
    if (!ancestor) return { settled: false, reason: 'The answering thread is not in this asker’s parent chain.' };
    const actor: DecisionActor = {
      kind: 'agent', threadId, agentId: ancestor.agentId, label: ancestor.label || ancestor.agentId,
      ...(action === 'pass' && note ? { note: note.slice(0, 500) } : {}),
    };
    const response: DecisionResponse = {
      id: record.id,
      conversationId: record.conversationId,
      action: action === 'answer' ? 'answered' : action === 'pass' ? 'passed' : action === 'approve' ? 'approved' : 'denied',
      ...(answers ? { answers } : {}),
      ...(note ? { note: note.slice(0, 500) } : {}),
    };
    return this.resolveAs(actor, response);
  }

  /** Human answers are never restricted by route holder or chat availability. */
  async answerAsHuman(record: DecisionRecord, response: DecisionResponse,
    deliver: (record: DecisionRecord) => Promise<{ settled: boolean; conversationId?: string; reason?: string; late?: boolean; closed?: boolean }>) {
    if (response.action !== 'answered' || record.kind !== 'question') return { settled: false, reason: 'This is not an answerable question.' };
    const questions = record.questions ?? [];
    if (!Array.isArray(response.answers) || response.answers.length !== questions.length) throw new Error('Answer every question');
    const answers = questions.map((question, index) => {
      const selected = response.answers![index]?.selected;
      if (!Array.isArray(selected) || !selected.length || (!question.multiSelect && selected.length !== 1) ||
        selected.some(value => typeof value !== 'string' || !value.trim() || value.length > 10000)) throw new Error('Answer could not be recorded.');
      return { question: question.question, selected: selected.map(value => value.trim()) };
    });
    const candidate: DecisionRecord = { ...record, answeredBy: { kind: 'human' }, answers };
    const receipt = await deliver(candidate);
    if (!receipt.settled) return { ...receipt, settled: false, conversationId: record.conversationId };
    const answered = await this.records.findById(record.id);
    if (!answered || answered.status !== 'answered' || answered.answeredBy?.kind !== 'human' ||
      JSON.stringify(answered.answers ?? []) !== JSON.stringify(answers) ||
      !['queued', 'processing', 'delivered', 'unavailable', 'interrupted'].includes(answered.answerDelivery ?? '')) {
      return { settled: false, conversationId: record.conversationId, reason: receipt.reason ?? 'The answer could not be confirmed.' };
    }
    this.changed(answered);
    return { ...receipt, settled: true, conversationId: answered.conversationId };
  }

  async authorize(record: DecisionRecord, actor: DecisionActor, action: DecisionAgentAction): Promise<boolean> {
    return actor.kind === 'agent' && !!actor.threadId && this.authority.allows(record, action, 'agent') &&
      !!this.agentAncestor(record, actor.threadId);
  }

  /** Passing is a voluntary handoff; any ancestor can pass to the next ancestor after them. */
  async advance(decisionId: string, reason: 'passed' | 'timeout' | 'unavailable', actor?: DecisionActor, note?: string): Promise<boolean> {
    if (reason !== 'passed' || actor?.kind !== 'agent' || !actor.threadId) return false;
    const record = await this.records.findById(decisionId);
    const route = record?.route;
    const actorIndex = route?.chain.findIndex(entry => entry.kind === 'agent' && entry.threadId === actor.threadId) ?? -1;
    if (!record || !route || actorIndex < 0) return false;
    const next = Math.min(actorIndex + 1, route.chain.length - 1);
    if (next <= actorIndex) return false;
    const now = this.clock();
    const current = route.chain[route.holderIndex];
    const history: DecisionRouteHistoryEntry = {
      threadId: actor.threadId,
      agentId: actor.agentId ?? route.chain[actorIndex].agentId,
      action: 'passed', at: now,
      ...(note ? { note: note.slice(0, 500) } : {}),
    };
    const patch: DecisionRoutePatch = { holderIndex: next, holderSince: now, holderDeadline: null, deliveredAt: null };
    const transitionActor: DecisionTransitionActor = actor;
    if (!current || !await this.records.advanceHolder(record.id, route.holderIndex, transitionActor, patch, history)) return false;
    const updated = await this.records.findById(record.id);
    if (updated) { this.changed(updated); await this.deliverCurrent(updated) }
    return true;
  }

  async passFromResolveAs(record: DecisionRecord, actor: DecisionActor, note?: string): Promise<boolean> {
    return this.advance(record.id, 'passed', actor, note);
  }

  historyForAction(record: DecisionRecord, actor: DecisionActor, action: DecisionResponse['action'], note?: string): DecisionRouteHistoryEntry[] {
    if (!record.route) return [];
    const actorEntry = actor.kind === 'agent' ? this.agentAncestor(record, actor.threadId ?? '') : undefined;
    const transition: DecisionRouteHistoryEntry['action'] = action === 'approved' ? 'approved' : action === 'denied' ? 'denied'
      : action === 'deferred' ? 'deferred' : 'answered';
    const actorNote = actor.kind === 'agent' ? actor.note : undefined;
    return [{ threadId: actor.kind === 'agent' ? actor.threadId || actorEntry?.threadId || record.conversationId : record.route.chain.at(-1)?.threadId || record.conversationId,
      agentId: actor.kind === 'agent' ? actor.agentId || actorEntry?.agentId || 'agent' : 'human', action: transition, at: this.clock(),
      ...((note ?? actorNote) ? { note: (note ?? actorNote)!.slice(0, 500) } : {}) }];
  }

  /** Automatic liveness, awareness, capability and deadline escalation is intentionally absent. */
  async reconcile(): Promise<void> {}

  private async deliverCurrent(record: DecisionRecord): Promise<void> {
    const route = record.route;
    if (!route || route.deliveredAt != null) return;
    const holder = route.chain[route.holderIndex];
    if (!holder || holder.kind !== 'agent') return;
    const key = `${record.id}:${route.holderIndex}`;
    if (this.delivering.has(key)) return;
    this.delivering.add(key);
    try {
      const deliveredAt = this.clock();
      if (!await this.records.claimHolder(record.id, route.holderIndex, { kind: 'system', threadId: holder.threadId }, {
        deliveredAt, holderDeadline: null,
      })) return;
      const claimed = await this.records.findById(record.id) ?? { ...record, route: { ...route, deliveredAt, holderDeadline: null } };
      // This is a best-effort wake to the direct parent; answer authority does not depend on it.
      await this.notifier.deliver(claimed, holder).catch(() => false);
      const updated = await this.records.findById(record.id);
      if (updated) this.changed(updated);
    } finally { this.delivering.delete(key) }
  }

  private agentAncestor(record: DecisionRecord, threadId: string): DecisionRouteEntry | undefined {
    if (!threadId || threadId === record.conversationId) return undefined;
    return record.route?.chain.find(entry => entry.kind === 'agent' && entry.threadId === threadId);
  }
}
