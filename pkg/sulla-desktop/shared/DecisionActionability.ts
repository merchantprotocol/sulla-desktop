// SPDX-License-Identifier: GPL-2.0-or-later
import type { DecisionRecord } from './decisions';

export interface DecisionActionabilityClock {
  now(): number;
}

/** Keeps live human actions separate from questions the main process can still accept as late answers. */
export class DecisionActionability {
  constructor(private readonly clock: DecisionActionabilityClock = { now: () => Date.now() }) {}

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

  isHeldByAgent(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isLive(record, now) && record.route?.authority === 'any' &&
      record.route.chain[record.route.holderIndex]?.kind === 'agent';
  }

  isHumanActionable(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isLive(record, now) && !this.isHeldByAgent(record, now);
  }

  /** Only questions the main process can route to its durable late-answer handler remain answerable after expiry. */
  acceptsLateAnswer(record: DecisionRecord, now = this.clock.now()): boolean {
    if (record.kind !== 'question' || !this.isExpired(record, now) || record.attention !== 'active' || record.answers?.length) return false;
    if (record.supersededBy || ['answered', 'approved', 'denied'].includes(record.status) ||
      ['dismissed', 'answered'].includes(record.attention) || String(record.payload?.lateAnswerDelivered) === 'true') return false;
    return true;
  }

  /** Live human actions plus the narrow set of expired questions accepted by the main-process late-answer path. */
  acceptsHumanAnswer(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isHumanActionable(record, now) || this.acceptsLateAnswer(record, now);
  }

  shouldShowExpiryLabel(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isHumanActionable(record, now) && this.hasExpiry(record);
  }

  filterHumanActionable(records: readonly DecisionRecord[], now = this.clock.now()): DecisionRecord[] {
    return records.filter(record => this.isHumanActionable(record, now));
  }
}
