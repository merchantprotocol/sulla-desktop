// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';
import { MigrationDeferred } from './MigrationDeferred';

const INDEX_NAME = 'idx_agent_transcript_cli_prompt_snapshot_id';
const TABLE_NAME = 'agent_transcript_messages';

type Direction = 'up' | 'down';

interface IndexState {
  qualifiedName: string;
  valid:         boolean;
  attached:      boolean;
}

interface TranscriptPartition {
  name:          string;
  qualifiedName: string;
}

/** Speeds same-thread CLI snapshot reference resolution without blocking transcript writes. */
export class AgentTranscriptCliPromptSnapshotIndex {
  static up(client: Pick<PoolClient, 'query'>): Promise<MigrationDeferred | undefined> {
    return new AgentTranscriptCliPromptSnapshotIndex(client).run('up');
  }

  static down(client: Pick<PoolClient, 'query'>): Promise<MigrationDeferred | undefined> {
    return new AgentTranscriptCliPromptSnapshotIndex(client).run('down');
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async run(direction: Direction): Promise<MigrationDeferred | undefined> {
    const lock = "hashtext('agent_transcript_cli_prompt_snapshot_index:agent_transcript_messages')";
    const { rows: [lockResult] } = await this.client.query<{ locked: boolean }>(
      `SELECT pg_catalog.pg_try_advisory_lock(${ lock }::bigint) AS locked`,
    );
    if (!lockResult.locked) {
      const reason = 'another start holds the CLI prompt snapshot index migration lock';
      console.warn(`[Migration 0228] CLI prompt snapshot index deferred to the next start: ${ reason }.`);
      return new MigrationDeferred(reason);
    }

    try {
      if (direction === 'down') {
        await this.dropIndexes();
        return undefined;
      }

      const tableKind = await this.tableKind();
      if (!tableKind) {
        const reason = `${ TABLE_NAME } is not available yet`;
        console.warn(`[Migration 0228] CLI prompt snapshot index deferred to the next start: ${ reason }.`);
        return new MigrationDeferred(reason);
      }
      if (tableKind === 'r') {
        await this.ensurePlainTableIndex();
        return undefined;
      }
      if (tableKind !== 'p') throw new Error(`Unexpected ${ TABLE_NAME } relation kind: ${ tableKind }`);

      return this.ensurePartitionedTableIndex();
    } finally {
      await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${ lock }::bigint)`);
    }
  }

  private async tableKind(): Promise<string | undefined> {
    const { rows: [row] } = await this.client.query<{ relkind: string }>(`
      SELECT relation.relkind
      FROM pg_class AS relation
      WHERE relation.oid = to_regclass($1)
    `, [TABLE_NAME]);
    return row?.relkind;
  }

  private async ensurePlainTableIndex(): Promise<void> {
    const existing = await this.findIndex(TABLE_NAME, INDEX_NAME);
    if (existing?.valid) return;
    if (existing) await this.client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${ existing.qualifiedName }`);
    await this.client.query(`
      CREATE INDEX CONCURRENTLY ${ INDEX_NAME }
      ON ${ TABLE_NAME } (thread_id, (raw_event->>'snapshotId'))
      WHERE event_type = 'prompt_snapshot'
        AND raw_event->>'snapshotSource' = 'cli_event_prompt'
    `);
  }

  private async ensurePartitionedTableIndex(): Promise<MigrationDeferred | undefined> {
    let parentIndex = await this.findIndex(TABLE_NAME, INDEX_NAME);
    if (!parentIndex) {
      await this.client.query(`
        CREATE INDEX ${ INDEX_NAME }
        ON ONLY ${ TABLE_NAME } (thread_id, (raw_event->>'snapshotId'))
        WHERE event_type = 'prompt_snapshot'
          AND raw_event->>'snapshotSource' = 'cli_event_prompt'
      `);
      parentIndex = await this.findIndex(TABLE_NAME, INDEX_NAME);
    }
    if (!parentIndex) throw new Error(`Could not create the ${ INDEX_NAME } partitioned index`);
    if (parentIndex.valid) return undefined;

    for (const partition of await this.listPartitions()) {
      await this.ensurePartitionIndex(partition, parentIndex.qualifiedName);
    }

    parentIndex = await this.findIndex(TABLE_NAME, INDEX_NAME);
    if (!parentIndex?.valid) {
      const reason = 'one or more transcript partitions still need the CLI prompt snapshot index';
      console.warn(`[Migration 0228] CLI prompt snapshot index deferred to the next start: ${ reason }.`);
      return new MigrationDeferred(reason);
    }

    // Gather expression statistics for the exact snapshotId lookup used by readers.
    await this.client.query(`ANALYZE ${ TABLE_NAME }`);
    return undefined;
  }

  private async ensurePartitionIndex(partition: TranscriptPartition, parentIndexName: string): Promise<void> {
    const childIndexName = this.partitionIndexName(partition.name);
    let childIndex = await this.findIndex(partition.qualifiedName, childIndexName);
    if (childIndex && !childIndex.valid) {
      if (childIndex.attached) {
        throw new Error(`Invalid child index ${ childIndex.qualifiedName } is still attached to ${ parentIndexName }`);
      }
      await this.client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${ childIndex.qualifiedName }`);
      childIndex = undefined;
    }

    if (!childIndex) {
      await this.client.query(`
        CREATE INDEX CONCURRENTLY ${ childIndexName }
        ON ${ partition.qualifiedName } (thread_id, (raw_event->>'snapshotId'))
        WHERE event_type = 'prompt_snapshot'
          AND raw_event->>'snapshotSource' = 'cli_event_prompt'
      `);
      childIndex = await this.findIndex(partition.qualifiedName, childIndexName);
    }
    if (!childIndex?.valid) throw new Error(`Could not build the ${ childIndexName } transcript partition index`);
    if (!childIndex.attached) {
      await this.client.query(`ALTER INDEX ${ parentIndexName } ATTACH PARTITION ${ childIndex.qualifiedName }`);
    }
  }

  private async listPartitions(): Promise<TranscriptPartition[]> {
    const { rows } = await this.client.query<TranscriptPartition>(`
      SELECT child.relname AS name,
             format('%I.%I', namespace.nspname, child.relname) AS "qualifiedName"
      FROM pg_inherits AS inheritance
      JOIN pg_class AS parent ON parent.oid = inheritance.inhparent
      JOIN pg_class AS child ON child.oid = inheritance.inhrelid
      JOIN pg_namespace AS namespace ON namespace.oid = child.relnamespace
      WHERE parent.oid = to_regclass($1)
      ORDER BY child.relname
    `, [TABLE_NAME]);
    return rows;
  }

  private async findIndex(tableName: string, indexName: string): Promise<IndexState | undefined> {
    const { rows: [row] } = await this.client.query<IndexState>(`
      SELECT format('%I.%I', namespace.nspname, index_class.relname) AS "qualifiedName",
             index_data.indisvalid AND index_data.indisready AND index_data.indislive AS valid,
             EXISTS (
               SELECT 1 FROM pg_inherits AS attached_index
               WHERE attached_index.inhrelid = index_data.indexrelid
             ) AS attached
      FROM pg_index AS index_data
      JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid
      JOIN pg_namespace AS namespace ON namespace.oid = index_class.relnamespace
      WHERE index_data.indrelid = to_regclass($1)
        AND index_class.relname = $2
    `, [tableName, indexName]);
    return row;
  }

  private partitionIndexName(partitionName: string): string {
    const prefix = `${ TABLE_NAME }`;
    const suffix = partitionName.startsWith(prefix) ? partitionName.slice(prefix.length) : partitionName;
    return `idx_atm_cli_prompt${ suffix }`;
  }

  private async dropIndexes(): Promise<void> {
    const parentIndex = await this.findIndex(TABLE_NAME, INDEX_NAME);
    if (parentIndex) await this.client.query(`DROP INDEX IF EXISTS ${ parentIndex.qualifiedName }`);

    // A previous interrupted build can leave a valid unattached child index.
    if (await this.tableKind() !== 'p') return;
    for (const partition of await this.listPartitions()) {
      const childIndex = await this.findIndex(partition.qualifiedName, this.partitionIndexName(partition.name));
      if (childIndex) await this.client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${ childIndex.qualifiedName }`);
    }
  }
}

export const up = AgentTranscriptCliPromptSnapshotIndex.up;
export const down = AgentTranscriptCliPromptSnapshotIndex.down;
