// SPDX-License-Identifier: GPL-2.0-or-later
import { createHash } from 'node:crypto';

/** Deterministically staggers 50 agents within each polling interval. */
export class CadenceSchedule {
  static build({ agents = 50, intervalMs = 60_000, minutes = 1 } = {}) {
    if (!Number.isInteger(agents) || agents !== 50) throw new Error('The benchmark requires exactly 50 agents.');
    if (!Number.isSafeInteger(intervalMs) || intervalMs < agents) throw new Error('Invalid cadence interval.');
    if (!Number.isSafeInteger(minutes) || minutes < 1) throw new Error('At least one minute is required.');
    const events = [];
    const windowMs = 60_000 * minutes;
    for (let round = 0; round * intervalMs < windowMs; round++) {
      for (let agent = 0; agent < agents; agent++) {
        const scheduledOffsetMs = round * intervalMs + Math.floor(agent * intervalMs / agents);
        if (scheduledOffsetMs < windowMs) {
          events.push({ agent, minute: Math.floor(scheduledOffsetMs / 60_000), scheduledOffsetMs });
        }
      }
    }
    return { agents, intervalMs, minutes, windowMs, events };
  }
}

/** Hashes JSON results independent of object-key ordering. */
export class ResultFingerprint {
  static canonical(value) {
    if (Array.isArray(value)) return `[${ value.map(item => this.canonical(item)).join(',') }]`;
    if (value && typeof value === 'object') {
      return `{${ Object.keys(value).sort().map(key => `${ JSON.stringify(key) }:${ this.canonical(value[key]) }`).join(',') }}`;
    }
    return JSON.stringify(value);
  }

  static rows(rows) {
    if (!Array.isArray(rows) || rows.some(row => !row || !Object.hasOwn(row, 'record'))) {
      throw new Error('Replay query must return a record column.');
    }
    return createHash('sha256').update(rows.map(row => this.canonical(row.record)).join('\n')).digest('hex');
  }
}
