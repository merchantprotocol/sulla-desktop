// SPDX-License-Identifier: GPL-2.0-or-later
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

import { CadenceSchedule, ResultFingerprint } from './measurement.mjs';
import { DecisionBenchmarkRepository } from './Repositories/DecisionBenchmarkRepository.mjs';

/** Replays the ranked read on 50 separate PostgreSQL sessions. */
export class SqlReplayWorkload {
  constructor({
    Client,
    repositoryFactory = client => new DecisionBenchmarkRepository(client),
    clock = () => performance.now(),
    delay = milliseconds => sleep(milliseconds),
  }) {
    this.Client = Client;
    this.repositoryFactory = repositoryFactory;
    this.clock = clock;
    this.delay = delay;
  }

  async run({ connectionOptions, query, minutes, agents = 50, intervalMs = 60_000, beforeWorkload = async() => {} }) {
    const schedule = CadenceSchedule.build({ agents, intervalMs, minutes });
    const clients = Array.from({ length: agents }, (_, agent) => new this.Client({
      ...connectionOptions,
      application_name: `decisions-seqscan-agent-${ String(agent + 1).padStart(2, '0') }`,
      query_timeout: 30_000,
    }));
    const repositories = clients.map(client => this.repositoryFactory(client));
    let connected = [];
    try {
      connected = repositories;
      await Promise.all(repositories.map(repository => repository.connect()));
      const warmupFingerprints = await Promise.all(repositories.map(async repository => {
        const result = await repository.warmup(query);
        return { rows: result.rows.length, sha256: ResultFingerprint.rows(result.rows) };
      }));
      const expected = warmupFingerprints[0];
      if (warmupFingerprints.some(value => value.rows !== expected.rows || value.sha256 !== expected.sha256)) {
        throw new Error('Synthetic warmup results differed between agents.');
      }

      await beforeWorkload();
      const startedAt = this.clock();
      const requestResults = await Promise.all(schedule.events.map(async event => {
        const scheduledAt = startedAt + event.scheduledOffsetMs;
        await this.delay(Math.max(0, scheduledAt - this.clock()));
        const actualStart = this.clock();
        const result = await repositories[event.agent].rankedRead(query);
        const latencyMs = Math.max(0, this.clock() - actualStart);
        await repositories[event.agent].flushStats();
        const fingerprint = ResultFingerprint.rows(result.rows);
        if (result.rows.length !== expected.rows || fingerprint !== expected.sha256) {
          throw new Error('Baseline and candidate replay results must be semantically identical.');
        }
        return {
          agent: event.agent + 1,
          minute: event.minute + 1,
          scheduledOffsetMs: event.scheduledOffsetMs,
          actualOffsetMs: Math.round(actualStart - startedAt),
          latencyMs,
          rows: result.rows.length,
        };
      }));
      await this.delay(Math.max(0, startedAt + schedule.windowMs - this.clock()));
      const durationMs = Math.max(0, this.clock() - startedAt);
      await Promise.all(repositories.map(repository => repository.end()));
      connected = [];
      return {
        schedule: { agents, requestsPerAgentPerMinute: 60_000 / intervalMs, intervalMs, minutes, windowMs: schedule.windowMs },
        requests: requestResults,
        resultRows: expected.rows,
        resultSha256: expected.sha256,
        durationMs: Math.round(durationMs),
      };
    } finally {
      await Promise.allSettled(connected.map(repository => repository.end()));
    }
  }
}
