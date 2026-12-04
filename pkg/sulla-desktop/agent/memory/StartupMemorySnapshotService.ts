// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { StartupMemoryFormatter } from './StartupMemoryFormatter';
import type {
  StartupMemoryLogEvent,
  StartupMemoryLogger,
  StartupMemoryScope,
  StartupMemorySnapshot,
  StartupMemorySnapshotKey,
  StartupMemorySnapshotLayer,
  StartupMemorySnapshotStore,
} from './StartupMemoryLayers';

/** Scoped persistent snapshots plus an instance-local single-flight map. */
export class StartupMemorySnapshotService {
  private readonly inFlight = new Map<string, Promise<StartupMemorySnapshot>>();

  constructor(
    private readonly store: StartupMemorySnapshotStore,
    private readonly logger: StartupMemoryLogger,
    private readonly formatter: StartupMemoryFormatter,
    private readonly maxBytes: number,
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('maxSnapshotBytes must be a positive integer');
  }

  async getOrCreate(key: StartupMemorySnapshotKey, generate: () => Promise<Omit<StartupMemorySnapshot, 'key'>>): Promise<StartupMemorySnapshot> {
    if (!key.ownerId.trim() || !key.agentId.trim() || !this.isValidPeriod(key.layer, key.period)) {
      this.writeLog({ layer: key.layer, outcome: 'snapshot_rejected' });
      return this.empty(key);
    }
    const cacheKey = this.keyId(key);
    const pending = this.inFlight.get(cacheKey);
    if (pending) return this.copy(await pending);

    const request = this.loadOrGenerate(key, generate);
    this.inFlight.set(cacheKey, request);
    try {
      return this.copy(await request);
    } finally {
      if (this.inFlight.get(cacheKey) === request) this.inFlight.delete(cacheKey);
    }
  }

  private async loadOrGenerate(key: StartupMemorySnapshotKey, generate: () => Promise<Omit<StartupMemorySnapshot, 'key'>>): Promise<StartupMemorySnapshot> {
    let observedInvalid: StartupMemorySnapshot | null = null;
    let stored: StartupMemorySnapshot | null = null;
    try {
      stored = await this.store.read(key);
    } catch {
      this.writeLog({ layer: key.layer, outcome: 'snapshot_read_failed' });
    }
    if (stored) {
      let valid = false;
      try { valid = this.isValid(stored, key) } catch { /* malformed persisted content is invalid */ }
      if (valid) {
        this.writeLog({ layer: key.layer, outcome: 'snapshot_hit' });
        return this.copy(stored);
      }
      this.writeLog({ layer: key.layer, outcome: 'snapshot_rejected' });
      try {
        if (this.sameKey(stored.key, key)) observedInvalid = this.copy(stored);
      } catch { /* malformed rows cannot be safely used as a compare-and-swap token */ }
    }

    let candidate: StartupMemorySnapshot;
    try {
      const generated = await generate();
      if (typeof generated.text !== 'string' || !Array.isArray(generated.rules)) throw new TypeError('Invalid generated snapshot');
      const rules = this.formatter.canonicalRules(generated.rules);
      if (this.formatter.utf8Bytes(generated.text) + this.formatter.utf8Bytes(JSON.stringify(rules)) > this.maxBytes) {
        this.writeLog({ layer: key.layer, outcome: 'snapshot_too_large' });
        return await this.lastGoodOrEmpty(key);
      }
      candidate = { key: { ...key }, text: generated.text, rules };
    } catch {
      this.writeLog({ layer: key.layer, outcome: 'snapshot_generation_failed' });
      return await this.lastGoodOrEmpty(key);
    }

    try {
      let winner = observedInvalid
        ? await this.store.replaceObservedInvalid(this.copy(observedInvalid), this.copy(candidate))
        : null;
      if (!winner) winner = await this.store.insertOrReadCanonicalWinner(this.copy(candidate));
      if (!this.isValid(winner, key)) {
        this.writeLog({ layer: key.layer, outcome: 'snapshot_rejected' });
        return await this.lastGoodOrEmpty(key);
      }
      this.writeLog({ layer: key.layer, outcome: 'snapshot_generated' });
      return this.copy(winner);
    } catch {
      this.writeLog({ layer: key.layer, outcome: 'snapshot_write_failed' });
      const lastGood = await this.lastGoodOrEmpty(key);
      return lastGood.text ? lastGood : candidate;
    }
  }

  private async lastGoodOrEmpty(key: StartupMemorySnapshotKey): Promise<StartupMemorySnapshot> {
    try {
      const snapshot = await this.store.readLastGood({ ownerId: key.ownerId, agentId: key.agentId }, key.layer);
      if (snapshot && this.isValidLastGood(snapshot, key)) {
        this.writeLog({ layer: key.layer, outcome: 'last_good_used' });
        return this.copy(snapshot);
      }
      if (snapshot) this.writeLog({ layer: key.layer, outcome: 'snapshot_rejected' });
    } catch {
      this.writeLog({ layer: key.layer, outcome: 'snapshot_read_failed' });
    }
    this.writeLog({ layer: key.layer, outcome: 'last_good_unavailable' });
    return this.empty(key);
  }

  private isValid(snapshot: StartupMemorySnapshot, expected: StartupMemorySnapshotKey): boolean {
    return this.sameKey(snapshot.key, expected)
      && this.isValidPeriod(snapshot.key.layer, snapshot.key.period)
      && this.hasBoundedContent(snapshot);
  }

  private isValidLastGood(snapshot: StartupMemorySnapshot, expected: StartupMemorySnapshotKey): boolean {
    return snapshot.key.layer === expected.layer
      && snapshot.key.ownerId === expected.ownerId
      && snapshot.key.agentId === expected.agentId
      && this.isValidPeriod(expected.layer, snapshot.key.period)
      && this.isValidPeriod(expected.layer, expected.period)
      && snapshot.key.period <= expected.period
      && this.hasBoundedContent(snapshot);
  }

  private isValidPeriod(layer: StartupMemorySnapshotLayer, period: string): boolean {
    if (layer === 'daily-map') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(period)) return false;
      const instant = new Date(`${ period }T00:00:00.000Z`);
      return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 10) === period;
    }
    if (layer === 'hourly-digest') {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(period)) return false;
      const instant = new Date(`${ period }:00:00.000Z`);
      return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 13) === period;
    }
    return false;
  }

  private hasBoundedContent(snapshot: StartupMemorySnapshot): boolean {
    if (typeof snapshot.text !== 'string' || !Array.isArray(snapshot.rules)) return false;
    const canonical = this.formatter.canonicalRules(snapshot.rules);
    return this.formatter.utf8Bytes(snapshot.text) + this.formatter.utf8Bytes(JSON.stringify(canonical)) <= this.maxBytes
      && canonical.length === snapshot.rules.length && canonical.every((rule, index) => {
      const stored = snapshot.rules[index];
      return rule.id === stored.id && rule.revision === stored.revision && rule.text === stored.text;
    });
  }

  private sameKey(left: StartupMemorySnapshotKey, right: StartupMemorySnapshotKey): boolean {
    return left.layer === right.layer
      && left.ownerId === right.ownerId
      && left.agentId === right.agentId
      && left.period === right.period;
  }

  private keyId(key: StartupMemorySnapshotKey): string {
    return JSON.stringify([key.layer, key.ownerId, key.agentId, key.period]);
  }

  private empty(key: StartupMemorySnapshotKey): StartupMemorySnapshot {
    return { key: { ...key }, text: '', rules: [] };
  }

  private copy(snapshot: StartupMemorySnapshot): StartupMemorySnapshot {
    return {
      key: { ...snapshot.key },
      text: snapshot.text,
      rules: snapshot.rules.map(rule => ({ ...rule })),
    };
  }

  private writeLog(event: StartupMemoryLogEvent): void {
    try { this.logger.write(event) } catch { /* logging never changes fail-open behavior */ }
  }
}
