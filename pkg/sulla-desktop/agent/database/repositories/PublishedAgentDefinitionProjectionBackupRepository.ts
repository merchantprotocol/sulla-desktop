// SPDX-License-Identifier: GPL-2.0-or-later
import type { PoolClient } from 'pg';

import { postgresClient } from '../PostgresClient';

export interface ExistingAgentProjection {
  id: string;
  source_kind: string;
  removed_from_editor: boolean;
  use_case_file_id: string | null;
  use_case_version_id: string | null;
  updated_at: string;
}

export interface ProjectionBackupDatabase {
  transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T>;
}

export interface ProjectionTarget {
  agent: ExistingAgentProjection;
  fileId: string;
  versionId: string;
}

/** A restored projection is intentionally fenced until a new Files version is published. */
export class ProjectionRollbackProtected extends Error {
  constructor() { super('This exact Files version was rolled back; publish a new version before projecting it again.') }
}

/** Transaction-bound before-images for local agent rows projected from published Files versions. */
export class PublishedAgentDefinitionProjectionBackupRepository {
  constructor(private readonly database: ProjectionBackupDatabase = postgresClient) {}

  async captureBeforeProjection(client: PoolClient, target: ProjectionTarget): Promise<boolean> {
    const selected = await client.query<ExistingAgentProjection & { before_image: Record<string, unknown> }>(
      `SELECT a.id,a.source_kind,a.config @> '{"removedFromEditor":true}'::jsonb AS removed_from_editor,
              a.use_case_file_id,a.use_case_version_id,a.updated_at::text AS updated_at,to_jsonb(a) AS before_image
         FROM agent_definitions a WHERE a.id=$1 FOR UPDATE`,
      [target.agent.id],
    );
    const current = selected.rows[0];
    if (!current || current.updated_at !== target.agent.updated_at || current.source_kind !== target.agent.source_kind ||
        current.use_case_file_id !== target.agent.use_case_file_id || current.use_case_version_id !== target.agent.use_case_version_id ||
        current.removed_from_editor || !['local', 'user'].includes(current.source_kind)) {
      throw new Error(`Agent ${ target.agent.id } changed during activation; the newer definition was preserved`);
    }
    if (current.use_case_file_id === target.fileId && current.use_case_version_id === target.versionId) return false;

    // Keep the same agent→backup lock order as restoreProjection. A rollback must not race an
    // activation into erasing its fence or recreating the rejected projection.
    const previous = await client.query<{restored_at:string|null}>(
      `SELECT restored_at::text AS restored_at FROM agent_definition_projection_backups
        WHERE agent_definition_id=$1 AND projected_file_id=$2 AND projected_version_id=$3 FOR UPDATE`,
      [target.agent.id, target.fileId, target.versionId],
    );
    if (previous.rows[0]?.restored_at) throw new ProjectionRollbackProtected();

    await client.query(
      `INSERT INTO agent_definition_projection_backups
         (agent_definition_id,projected_file_id,projected_version_id,before_image)
       VALUES($1,$2,$3,$4::jsonb)
       ON CONFLICT(agent_definition_id,projected_file_id,projected_version_id) DO UPDATE
         SET before_image=EXCLUDED.before_image,captured_at=now(),projected_updated_at=NULL,restored_at=NULL`,
      [target.agent.id, target.fileId, target.versionId, JSON.stringify(current.before_image)],
    );
    return true;
  }

  async markProjected(client: PoolClient, target: ProjectionTarget): Promise<void> {
    await client.query(
      `UPDATE agent_definition_projection_backups b
          SET projected_updated_at=a.updated_at
         FROM agent_definitions a
        WHERE b.agent_definition_id=$1 AND b.projected_file_id=$2 AND b.projected_version_id=$3
          AND a.id=b.agent_definition_id`,
      [target.agent.id, target.fileId, target.versionId],
    );
  }

  /**
   * Restore only if this projection is still the current row revision; later owner edits win.
   * This is intentionally row-only: modelRouting worker bindings live separately and remain
   * unchanged. Owners can edit that binding in Studio → Agents → [agent] → Model; Preferences →
   * AI Models changes shared defaults, not an individual worker binding.
   *
   * The only row-recovery entry point is this exact (agentId, fileId, versionId) repository call;
   * there is no UI, IPC, or CLI rollback command. The projection before-image does not contain
   * workerBindings or their provenance, so current state cannot establish whether the prior route
   * was never explicit, owner-owned, or an earlier file-owned route; exact effective-route rollback
   * is not safe or available. Studio → Agents → [agent] → Model can still apply a new desired route
   * or explicitly return this exact agent to shared routing through modelRouter's token/revision
   * CAS, preserving a newer edit. That is a safe owner-directed change, not restoration of an
   * unknown prior route; the restored row's model_choice alone is not authoritative while a binding
   * remains active.
   */
  async restoreProjection(agentId: string, fileId: string, versionId: string): Promise<boolean> {
    return this.database.transaction(async(client) => {
      // Lock in the same order as captureBeforeProjection: agent first, backup second.
      const agent = await client.query<{id:string}>('SELECT id FROM agent_definitions WHERE id=$1 FOR UPDATE', [agentId]);
      if (!agent.rows.length) return false;
      const selected = await client.query<{ before_image: Record<string, unknown>; projected_updated_at: string | null }>(
        `SELECT before_image,projected_updated_at::text AS projected_updated_at FROM agent_definition_projection_backups
          WHERE agent_definition_id=$1 AND projected_file_id=$2 AND projected_version_id=$3 FOR UPDATE`,
        [agentId, fileId, versionId],
      );
      const backup = selected.rows[0];
      if (!backup?.projected_updated_at) return false;

      const restored = await client.query(
        `UPDATE agent_definitions AS current SET
            (name,description,system_prompt,soul_content,allowed_tools,skill_refs,routine_refs,status,enabled,
             config,prompt_content,goals_content,prompt_files,provider,model,model_slot,when_to_call,when_not_to_call,
             send,returns,cost_tier,can_call,front_door,use_case_file_id,use_case_version_id,agent_awareness,model_choice,updated_at)
          = (source.name,source.description,source.system_prompt,source.soul_content,source.allowed_tools,source.skill_refs,
             source.routine_refs,source.status,source.enabled,source.config,source.prompt_content,source.goals_content,
             source.prompt_files,source.provider,source.model,source.model_slot,source.when_to_call,source.when_not_to_call,
             source.send,source.returns,source.cost_tier,source.can_call,source.front_door,source.use_case_file_id,
             source.use_case_version_id,source.agent_awareness,source.model_choice,source.updated_at)
         FROM jsonb_populate_record(NULL::agent_definitions,$1::jsonb) AS source
        WHERE current.id=$2 AND current.use_case_file_id=$3 AND current.use_case_version_id=$4
          AND current.updated_at=$5::timestamptz
        RETURNING current.id`,
        [JSON.stringify(backup.before_image), agentId, fileId, versionId, backup.projected_updated_at],
      );
      if (!restored.rows.length) return false;
      await client.query(
        `UPDATE agent_definition_projection_backups SET restored_at=now()
          WHERE agent_definition_id=$1 AND projected_file_id=$2 AND projected_version_id=$3`,
        [agentId, fileId, versionId],
      );
      return true;
    });
  }
}
