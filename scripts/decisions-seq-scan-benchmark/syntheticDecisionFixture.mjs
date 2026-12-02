// SPDX-License-Identifier: GPL-2.0-or-later
import { DecisionBenchmarkRepository } from './Repositories/DecisionBenchmarkRepository.mjs';

/** Same seeded table and baseline schema are rebuilt for each comparison side. */
export class SyntheticDecisionFixture {
  constructor({ repositoryFactory = client => new DecisionBenchmarkRepository(client) } = {}) {
    this.repositoryFactory = repositoryFactory;
  }

  async createAndSeed(client, { rows, seed }) {
    const repository = this.repositoryFactory(client);
    await repository.createDecisionTable();
    const openRows = Math.max(500, Math.ceil(rows * 0.05));
    await repository.seedDecisionTable({ rows, seed, openRows });
    return { rows, openRows };
  }

  async analyze(client) {
    await this.repositoryFactory(client).analyzeDecisionTable();
  }

  async fingerprint(client) {
    return this.repositoryFactory(client).fingerprintDecisionTable();
  }
}
