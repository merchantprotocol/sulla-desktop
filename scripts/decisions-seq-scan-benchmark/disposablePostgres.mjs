// SPDX-License-Identifier: GPL-2.0-or-later
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { POSTGRES_IMAGE } from './constants.mjs';
import { DecisionBenchmarkRepository } from './Repositories/DecisionBenchmarkRepository.mjs';

/** A disposable PostgreSQL-only fixture. No caller-supplied database target is accepted. */
export class DisposablePostgres {
  constructor({ runtime, Client, random = randomBytes, repositoryFactory = client => new DecisionBenchmarkRepository(client) }) {
    this.runtime = runtime;
    this.Client = Client;
    this.repositoryFactory = repositoryFactory;
    const nonce = random(6);
    this.suffix = nonce.toString('hex');
    this.port = 49_152 + (nonce.readUInt16BE() % 16_384);
    this.name = `decisions-seqscan-${ this.suffix }`;
    this.user = `synth_${ this.suffix }`;
    this.database = `synth_decisions_${ this.suffix }`;
    this.password = random(24).toString('base64url');
    this.admin = undefined;
  }

  get connectionOptions() {
    return {
      host: '127.0.0.1', port: this.port, user: this.user, database: this.database, password: this.password,
      connectionTimeoutMillis: 3_000, statement_timeout: 30_000,
    };
  }

  async start() {
    this.runtime.ensureImage(POSTGRES_IMAGE);
    this.runtime.startPostgres({
      name: this.name, user: this.user, password: this.password, database: this.database, port: this.port,
    });
    for (let attempt = 0; attempt < 60; attempt++) {
      const client = new this.Client({ ...this.connectionOptions, application_name: 'decisions-seqscan-admin' });
      try {
        await client.connect();
        const identity = await this.repositoryFactory(client).identity();
        if (identity?.database !== this.database || identity?.username !== this.user) {
          throw new Error('Refusing an unexpected synthetic PostgreSQL identity.');
        }
        this.admin = client;
        return client;
      } catch (error) {
        await client.end().catch(() => undefined);
        if (String(error?.message ?? '').includes('unexpected synthetic PostgreSQL identity')) throw error;
        if (attempt === 59) throw new Error('Disposable PostgreSQL did not become ready with its synthetic identity.');
        await sleep(500);
      }
    }
    throw new Error('Disposable PostgreSQL did not become ready.');
  }

  async stop() {
    if (this.admin) await this.admin.end().catch(() => undefined);
    this.admin = undefined;
    try { this.runtime.stop(this.name) } catch { /* removal below is authoritative */ }
    try { this.runtime.remove(this.name) } catch { /* failed starts may never have created the container */ }
  }
}
