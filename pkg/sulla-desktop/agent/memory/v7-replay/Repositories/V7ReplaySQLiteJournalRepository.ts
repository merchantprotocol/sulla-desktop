// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import type { V7ReplaySink, V7ReplayTransaction } from '../V7ReplaySink';
import type { V7ReplayLineageExtractor } from './V7ReplayLineageExtractor';
import { V7ReplaySQLiteTransaction } from './V7ReplaySQLiteTransaction';
import { V7ReplaySQLiteRollbackRepository } from './V7ReplaySQLiteRollbackRepository';
import type { V7ReplaySqliteDatabaseFactory } from './V7ReplaySqliteDatabase';
import { V7ReplayJournalSchema } from './V7ReplayJournalSchema';

export interface V7ReplayJournalIdFactory {
  createRunId(sourceSha256: string, generation: number): string;
  createIncarnationId(): string;
}

export class CryptoV7ReplayJournalIdFactory implements V7ReplayJournalIdFactory {
  createRunId(sourceSha256: string, generation: number): string {
    return 'v7replay:' + sourceSha256.slice(0, 16) + ':g' + generation + ':' + randomUUID();
  }

  createIncarnationId(): string {
    return randomUUID();
  }
}

/** Private durable sink backed by an explicitly configured SQLite rehearsal journal. */
export class V7ReplaySQLiteJournalRepository implements V7ReplaySink {
  constructor(
    private readonly databaseFactory: V7ReplaySqliteDatabaseFactory,
    private readonly schema: V7ReplayJournalSchema,
    private readonly lineageExtractor: V7ReplayLineageExtractor,
    private readonly idFactory: V7ReplayJournalIdFactory
  ) {}

  async withSourceTransaction<T>(
    sourceSha256: string,
    operation: (transaction: V7ReplayTransaction) => Promise<T>
  ): Promise<T> {
    if (!/^[a-f0-9]{64}$/.test(sourceSha256)) throw new Error('Replay source transaction digest is invalid');
    const database = await this.databaseFactory.open();
    try {
      database.pragma('foreign_keys = ON');
      database.pragma('trusted_schema = OFF');
      database.pragma('busy_timeout = 0');
      this.schema.assertCompatible(database);
      database.pragma('journal_mode = WAL');
      database.pragma('synchronous = FULL');
      const journalMode = database.prepare('PRAGMA journal_mode').get() as { readonly journal_mode?: unknown } | undefined;
      const synchronousMode = database.prepare('PRAGMA synchronous').get() as { readonly synchronous?: unknown } | undefined;
      if (journalMode?.journal_mode !== 'wal' || Number(synchronousMode?.synchronous) !== 2) {
        throw new Error('Replay journal could not establish durable SQLite settings');
      }
      database.exec('BEGIN IMMEDIATE');
      try {
        this.schema.ensure(database);
        const transaction = new V7ReplaySQLiteTransaction(
          database,
          sourceSha256,
          this.lineageExtractor,
          this.idFactory,
          new V7ReplaySQLiteRollbackRepository(database, sourceSha256)
        );
        const result = await operation(transaction);
        database.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          database.exec('ROLLBACK');
        } catch {
          // Preserve the original failure; the journal remains fail-closed on reopen.
        }
        throw error;
      }
    } finally {
      database.close();
    }
  }
}
