// SPDX-License-Identifier: GPL-2.0-or-later
import { postgresClient } from '../PostgresClient';
import type { PublishedAgentRow } from './RenamedAgentPublicationRepository';

export interface PublishedAgentProjectionStateDatabase {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = unknown>(sql: string, params?: unknown[]): Promise<T | null>;
}

/** Persistence boundary for startup projection eligibility and its retry error state. */
export class PublishedAgentProjectionStateRepository {
  constructor(private readonly database: PublishedAgentProjectionStateDatabase = postgresClient) {}

  async initialExportCompleted(): Promise<boolean> {
    const state = await this.database.queryOne<{initial_export_completed_at:string|null}>(
      'SELECT initial_export_completed_at FROM use_case_files_state WHERE singleton=TRUE');
    return Boolean(state?.initial_export_completed_at);
  }

  findAgentBySlug(slug: string): Promise<PublishedAgentRow | null> {
    return this.database.queryOne<PublishedAgentRow>(
      `SELECT id,source_kind,config @> '{"removedFromEditor":true}'::jsonb AS removed_from_editor,
              use_case_file_id,use_case_version_id FROM agent_definitions WHERE slug=$1`, [slug]);
  }

  async clearLastError(): Promise<void> {
    await this.database.query('UPDATE use_case_files_state SET last_error=NULL WHERE singleton=TRUE');
  }

  async recordLastError(message: string): Promise<void> {
    await this.database.query('UPDATE use_case_files_state SET last_error=$1 WHERE singleton=TRUE', [message]);
  }
}
