// SPDX-License-Identifier: GPL-2.0-or-later
import type { DecisionRecord } from './decisions';

export interface DecisionActionabilityClock {
  now(): number;
}

/** Keeps live human actions separate from questions the main process can still accept as late answers. */
export class DecisionActionability {
  constructor(private readonly clock: DecisionActionabilityClock = { now: () => Date.now() }) {}

  /** Expiry caused by the asker ending is terminal; no human late-answer path applies. */
  static isAskerEndedExpiry(record: Pick<DecisionRecord, 'status' | 'expiredReason'> | null | undefined): boolean {
    return !!record && record.status === 'expired' && record.expiredReason === 'asker_ended';
  }

  /** Inbox questions deliberately outlive their transport deadline; other decisions do not. */
  hasExpiry(record: DecisionRecord): boolean {
    return !(record.kind === 'question' && record.payload?.answerRoute === 'inbox');
  }

  isExpired(record: DecisionRecord, now = this.clock.now()): boolean {
    if (record.status === 'expired') return true;
    return this.hasExpiry(record) && ['pending', 'deferred'].includes(record.status) && record.expiresAt <= now;
  }

  /** A live request is pending/deferred and has not reached its authoritative deadline. */
  isLive(record: DecisionRecord, now = this.clock.now()): boolean {
    if (record.supersededBy || ['answered', 'approved', 'denied', 'expired'].includes(record.status) ||
      record.attention === 'dismissed' || record.attention === 'answered' || String(record.payload?.lateAnswerDelivered) === 'true') return false;
    return ['pending', 'deferred'].includes(record.status) && !this.isExpired(record, now);
  }

  /** Compatibility alias for callers that used the original live-request name. */
  isActionable(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isLive(record, now);
  }

  /** Mirrors PendingDecisionRepository.listForConversation's SQL `active` column, which drives history paging. */
  isRetainedActive(record: DecisionRecord, now = this.clock.now()): boolean {
    if (['answered', 'approved', 'denied'].includes(record.status) || ['dismissed', 'answered'].includes(record.attention ?? '')) return false;
    if (record.kind === 'question') return record.attention === 'active' || ['pending', 'deferred'].includes(record.status);
    return record.kind === 'approval' && ['pending', 'deferred'].includes(record.status) && record.expiresAt > now;
  }

  /** The route names an agent as the current holder of an any-authority question, regardless of expiry. */
  private routedToAgent(record: DecisionRecord): boolean {
    return record.route?.authority === 'any' && record.route.chain[record.route.holderIndex]?.kind === 'agent';
  }

  isHeldByAgent(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isLive(record, now) && this.routedToAgent(record);
  }

  /** A routed-to-agent hint never excludes the human from an open decision. */
  isHumanActionable(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isLive(record, now);
  }

  /**
   * Expired questions the main process still settles for a human:
   * an agent-held one through answerAsHuman (any status once its deadline passed),
   * any other one only after the main process has durably marked it expired. A pending row
   * past its deadline without that mark may have lost its waiter, which the main process refuses.
   */
  acceptsLateAnswer(record: DecisionRecord, now = this.clock.now()): boolean {
    if (DecisionActionability.isAskerEndedExpiry(record)) return false;
    if (this.isInterruptedHumanAnswer(record)) return true;
    if (record.kind !== 'question' || !this.isExpired(record, now) || record.attention !== 'active') return false;
    // An interrupted delivery reopens attention and keeps the saved answers as an editable draft; the main process accepts a resubmit.
    if (record.answers?.length && record.answerDelivery !== 'interrupted') return false;
    if (record.supersededBy || ['answered', 'approved', 'denied'].includes(record.status) ||
      String(record.payload?.lateAnswerDelivered) === 'true') return false;
    return record.status === 'expired' || this.routedToAgent(record);
  }

  /**
   * An agent-held question the human already answered (status answered) whose durable delivery was
   * recovered as interrupted: attention is reopened and the main process accepts one retry
   * (answerAsHuman → queueLateAnswer CAS on attention active + answerDelivery interrupted).
   */
  isInterruptedHumanAnswer(record: DecisionRecord): boolean {
    return record.kind === 'question' && record.status === 'answered' && record.attention === 'active' &&
      record.answerDelivery === 'interrupted' && this.routedToAgent(record) && !record.supersededBy &&
      String(record.payload?.lateAnswerDelivered) !== 'true';
  }

  /** Live human actions plus the narrow set of expired questions accepted by the main-process late-answer path. */
  acceptsHumanAnswer(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isHumanActionable(record, now) || this.acceptsLateAnswer(record, now);
  }

  /** The human may clear anything they could still act on, including a late-answerable question nobody waits for. */
  canDismiss(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isHumanActionable(record, now) || this.acceptsLateAnswer(record, now);
  }

  filterLateAnswerable(records: readonly DecisionRecord[], now = this.clock.now()): DecisionRecord[] {
    return records.filter(record => this.acceptsLateAnswer(record, now));
  }

  shouldShowExpiryLabel(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isHumanActionable(record, now) && this.hasExpiry(record);
  }

  filterHumanActionable(records: readonly DecisionRecord[], now = this.clock.now()): DecisionRecord[] {
    return records.filter(record => this.isHumanActionable(record, now));
  }
}
