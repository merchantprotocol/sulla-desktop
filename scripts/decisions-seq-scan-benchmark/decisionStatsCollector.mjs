// SPDX-License-Identifier: GPL-2.0-or-later
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

import { DecisionBenchmarkRepository } from './Repositories/DecisionBenchmarkRepository.mjs';

/** Flushes each backend after use, then polls snapshots until counters stop changing. */
export class DecisionStatsCollector {
  constructor(client, {
    now = () => performance.now(),
    delay = milliseconds => sleep(milliseconds),
    pollIntervalMs = 250,
    timeoutMs = 10_000,
    stableSamples = 2,
    repositoryFactory = client => new DecisionBenchmarkRepository(client),
  } = {}) {
    this.repository = repositoryFactory(client);
    this.now = now;
    this.delay = delay;
    this.pollIntervalMs = pollIntervalMs;
    this.timeoutMs = timeoutMs;
    this.stableSamples = stableSamples;
  }

  async snapshot() {
    const snapshot = await this.repository.snapshotStats();
    if (!snapshot.database || !snapshot.table) throw new Error('PostgreSQL statistics did not include the synthetic decisions fixture.');
    return snapshot;
  }

  async waitForStableSnapshot() {
    const startedAt = this.now();
    const deadline = startedAt + this.timeoutMs;
    let previous;
    let equalSamples = 0;
    let polls = 0;
    while (this.now() < deadline) {
      const current = await this.snapshot();
      polls++;
      // Collector traffic moves database-wide counters; only the fixture relation must settle.
      if (previous && JSON.stringify(current.table) === JSON.stringify(previous.table)) {
        equalSamples++;
        if (equalSamples >= this.stableSamples) {
          return { snapshot: current, polls, lagMs: Math.max(0, this.now() - startedAt), stable: true };
        }
      } else {
        equalSamples = 0;
      }
      previous = current;
      await this.delay(this.pollIntervalMs);
    }
    throw new Error(`PostgreSQL statistics did not stabilize within ${ this.timeoutMs }ms.`);
  }

  static delta(before, after) {
    const difference = (left, right) => Object.fromEntries(Object.keys(left).map(key => {
      const value = BigInt(right[key]) - BigInt(left[key]);
      return [key, Number(value)];
    }));
    return { database: difference(before.database, after.database), table: difference(before.table, after.table) };
  }
}
