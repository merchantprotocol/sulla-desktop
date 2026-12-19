// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { hashRoutineDefinition } from '../models/WorkflowModel';

export interface WorkflowProjectionClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface PublishedWorkflowProjectionInput {
  slug:        string;
  name:        string;
  description: string;
  version:     string;
  manifest:    Record<string, unknown>;
  fileId:      string;
  versionId:   string;
}

/** Projects an approved Files workflow manifest into the runtime workflows table. */
export class PublishedWorkflowProjectionRepository {
  async upsert(client: WorkflowProjectionClient, input: PublishedWorkflowProjectionInput): Promise<void> {
    const contentHash = hashRoutineDefinition(input.manifest);
    const projected = await client.query(
      `INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind,use_case_file_id,use_case_version_id,content_hash)
        VALUES($1,$2,$3,$4,'production',$5,TRUE,'user',$6,$7,$8)
        ON CONFLICT(id) DO UPDATE SET
          name=EXCLUDED.name,
          description=EXCLUDED.description,
          version=EXCLUDED.version,
          status='production',
          definition=EXCLUDED.definition,
          enabled=TRUE,
          source_kind='user',
          user_edited=FALSE,
          use_case_file_id=EXCLUDED.use_case_file_id,
          use_case_version_id=EXCLUDED.use_case_version_id,
          content_hash=EXCLUDED.content_hash,
          updated_at=NOW()
        WHERE NOT COALESCE(workflows.system,FALSE)
          AND workflows.source_kind <> 'system'
          AND NOT (workflows.source_kind='marketplace' AND COALESCE(workflows.user_edited,FALSE))
        RETURNING id`,
      [
        input.slug,
        input.name,
        input.description,
        input.version,
        JSON.stringify(input.manifest),
        input.fileId,
        input.versionId,
        contentHash,
      ],
    );

    if (projected.rows.length) return;

    const existing = await client.query('SELECT system,source_kind,user_edited FROM workflows WHERE id=$1', [input.slug]);
    const row = existing.rows[0] as { system?: boolean; source_kind?: string; user_edited?: boolean } | undefined;
    const reason = row?.system || row?.source_kind === 'system'
      ? 'is a locked system routine'
      : row?.source_kind === 'marketplace' && row.user_edited
        ? 'has owner edits to its marketplace definition'
        : 'changed during activation';
    throw new Error(`workflows/${ input.slug } ${ reason } and was preserved; the approved Files version was not applied`);
  }
}
