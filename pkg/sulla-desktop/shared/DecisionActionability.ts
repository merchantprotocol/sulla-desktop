// SPDX-License-Identifier: GPL-2.0-or-later
import type { DecisionRecord } from './decisions';

export interface DecisionActionabilityClock {
  now(): number;
}

/** The single renderer-side predicate for whether a decision can still be acted on by a human. */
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

  isActionable(record: DecisionRecord, now = this.clock.now()): boolean {
    if (record.supersededBy || ['answered', 'approved', 'denied', 'expired'].includes(record.status) ||
      record.attention === 'dismissed' || record.attention === 'answered' || String(record.payload?.lateAnswerDelivered) === 'true') return false;
    return ['pending', 'deferred'].includes(record.status) && !this.isExpired(record, now);
  }

  isHeldByAgent(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isActionable(record, now) && record.route?.authority === 'any' &&
      record.route.chain[record.route.holderIndex]?.kind === 'agent';
  }

  isHumanActionable(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isActionable(record, now) && !this.isHeldByAgent(record, now);
  }

  shouldShowExpiryLabel(record: DecisionRecord, now = this.clock.now()): boolean {
    return this.isHumanActionable(record, now) && this.hasExpiry(record);
  }

  filterHumanActionable(records: readonly DecisionRecord[], now = this.clock.now()): DecisionRecord[] {
    return records.filter(record => this.isHumanActionable(record, now));
  }
}
