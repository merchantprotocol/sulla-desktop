// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';

import { up as createAgentTranscriptTables } from '@pkg/agent/database/migrations/0183_agent_transcript_messages';
import { up as boundAgentTranscriptStorage } from '@pkg/agent/database/migrations/0187_bound_agent_transcript_storage';
import { AgentTranscriptStorageDeltasMigration } from '@pkg/agent/database/migrations/0208_agent_transcript_storage_deltas';
import { up as addHeartbeatHistoryTags } from '@pkg/agent/database/migrations/0208_heartbeat_history_tags';
import { AgentTranscriptRepository } from '@pkg/agent/database/models/AgentTranscriptRepository';

type QueryClient = { query: (sql: string, params?: unknown[]) => Promise<any> };

/**
 * A real Postgres (PGlite, in process) with the agent transcript tables and
 * the chat-store tables history readers merge with. Exposes the two client
 * shapes the repositories take.
 */
export class TranscriptPgliteDatabase {
  readonly db = new PGlite();
  /** Set true to make every repository call fail like a stopped Postgres. */
  down = false;

  static async create(): Promise<TranscriptPgliteDatabase> {
    const database = new TranscriptPgliteDatabase();
    await database.db.exec(`
      CREATE TABLE conversation_history (id text PRIMARY KEY, thread_id text, log_file text);
      CREATE TABLE agent_job_tasks (job_id text NOT NULL, task_index integer NOT NULL, thread_id text, agent_id text);
      CREATE TABLE conversation_messages (
        id text PRIMARY KEY, conversation_id text NOT NULL, seq bigint NOT NULL, role text NOT NULL, content text,
        tool_name text, tool_call_id text, tool_result jsonb, created_at timestamptz NOT NULL, deleted_at timestamptz
      );
    `);
    await database.db.exec(createAgentTranscriptTables);
    await database.db.exec(boundAgentTranscriptStorage);
    await database.db.exec(addHeartbeatHistoryTags);
    await AgentTranscriptStorageDeltasMigration.up({
      query: (sql: string) => database.db.query(sql),
    } as never);
    return database;
  }

  /** The client AgentTranscriptRepository takes (query + transaction). */
  writeClient() {
    return {
      query: async(sql: string, params: unknown[] = []) => {
        this.failIfDown();
        return (await this.db.query(sql, params)).rows;
      },
      transaction: async<T>(callback: (client: QueryClient) => Promise<T>) => {
        this.failIfDown();
        await this.db.exec('BEGIN');
        try {
          const result = await callback({ query: (sql, params = []) => this.db.query(sql, params as unknown[]) });
          await this.db.exec('COMMIT');
          return result;
        } catch (error) {
          await this.db.exec('ROLLBACK');
          throw error;
        }
      },
    };
  }

  /** The client the history query repositories take (query + withStatementTimeout). */
  readClient() {
    return {
      query: async(sql: string, params: unknown[] = []) => {
        this.failIfDown();
        return (await this.db.query(sql, params)).rows;
      },
      withStatementTimeout: <T>(_ms: number, callback: () => Promise<T>) => callback(),
    };
  }

  repository(): AgentTranscriptRepository {
    return new AgentTranscriptRepository(this.writeClient() as never);
  }

  async rawEvents(threadId: string): Promise<Record<string, any>[]> {
    const rows = await this.db.query<{ raw_event: Record<string, any> }>(
      'SELECT raw_event FROM agent_transcript_messages WHERE thread_id = $1 ORDER BY id',
      [threadId],
    );
    return rows.rows.map(row => row.raw_event);
  }

  async rowCount(threadId: string): Promise<number> {
    return (await this.db.query<{ count: number }>('SELECT count(*)::int AS count FROM agent_transcript_messages WHERE thread_id = $1', [threadId])).rows[0].count;
  }

  close(): Promise<void> {
    return this.db.close();
  }

  private failIfDown(): void {
    if (this.down) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
  }
}
