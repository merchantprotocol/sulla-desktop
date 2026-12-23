// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type UseCaseExportKind = 'agent'|'skill'|'routine'|'function'|'recipe';

export interface UseCaseExportCandidate {
  kind: UseCaseExportKind;
  slug: string;
  updated_at: string | Date;
  use_case_file_id: string | null;
}

export interface UseCaseFilesExportRecord {
  package_key: string;
  artifact_hash: string;
  anchor_file_id: string | null;
  anchor_version_id: string | null;
  completed_at: string | null;
}

export interface UseCaseFilesLinkedPackage {
  type: 'agents'|'skills'|'workflows'|'functions'|'recipes';
  slug: string;
}

export interface UseCaseFilesMigrationSqlClient {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = any>(sql: string, params?: unknown[]): Promise<T | null>;
}

const EXPORT_TABLES: Record<UseCaseExportKind, { table: string; column: string }> = {
  agent:   { table: 'agent_definitions', column: 'slug' },
  skill:   { table: 'skill_definitions', column: 'slug' },
  routine: { table: 'workflows', column: 'id' },
  function:{ table: 'function_definitions', column: 'slug' },
  recipe:  { table: 'recipe_definitions', column: 'slug' },
};

/** Owns SQL for one-time export provenance and Files-linked runtime reconciliation. */
export class UseCaseFilesMigrationRepository {
  constructor(private readonly db: UseCaseFilesMigrationSqlClient) {}

  listExportCandidates(): Promise<UseCaseExportCandidate[]> {
    return this.db.query<UseCaseExportCandidate>(`
      SELECT kind,slug,updated_at,use_case_file_id FROM (
        SELECT 'agent'::text AS kind,slug,updated_at,use_case_file_id FROM agent_definitions WHERE status <> 'archive'
        UNION ALL SELECT 'skill'::text,slug,updated_at,use_case_file_id FROM skill_definitions WHERE deleted_at IS NULL
        UNION ALL SELECT 'routine'::text,id,updated_at,use_case_file_id FROM workflows WHERE status <> 'archive'
        UNION ALL SELECT 'function'::text,slug,updated_at,use_case_file_id FROM function_definitions WHERE TRUE
        UNION ALL SELECT 'recipe'::text,slug,updated_at,use_case_file_id FROM recipe_definitions WHERE TRUE
      ) AS candidates ORDER BY kind,slug`);
  }

  listExportRecords(): Promise<UseCaseFilesExportRecord[]> {
    return this.db.query<UseCaseFilesExportRecord>(`SELECT package_key,artifact_hash,anchor_file_id,anchor_version_id,completed_at
      FROM use_case_files_export_ledger ORDER BY package_key`);
  }

  async beginExport(packageKey: string, artifactHash: string, resetIfFilesAbsent: boolean): Promise<void> {
    const record = await this.db.queryOne<{ package_key: string }>(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash)
      VALUES($1,$2)
      ON CONFLICT(package_key) DO UPDATE SET artifact_hash=EXCLUDED.artifact_hash,anchor_file_id=NULL,anchor_version_id=NULL,completed_at=NULL,updated_at=NOW()
      WHERE use_case_files_export_ledger.artifact_hash=EXCLUDED.artifact_hash OR $3
      RETURNING package_key`, [packageKey, artifactHash, resetIfFilesAbsent]);
    if (!record) throw new Error('the database package changed after its partial Files export began');
  }

  async linkExportedVersion(kind: UseCaseExportKind, slug: string, expectedUpdatedAt: string | Date,
    fileId: string, versionId: string): Promise<void> {
    const source = EXPORT_TABLES[kind];
    const linked = await this.db.query<{ id: string }>(`UPDATE ${ source.table }
      SET use_case_file_id=$2::uuid,use_case_version_id=$3::uuid
      WHERE ${ source.column }=$1 AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $4::timestamptz)
        AND (use_case_file_id IS NULL OR (use_case_file_id=$2::uuid AND (use_case_version_id IS NULL OR use_case_version_id=$3::uuid)))
      RETURNING ${ source.column } AS id`, [slug, fileId, versionId, expectedUpdatedAt]);
    if (linked.length) return;

    const current = await this.db.queryOne<{ use_case_file_id: string | null; use_case_version_id: string | null }>(
      `SELECT use_case_file_id,use_case_version_id FROM ${ source.table } WHERE ${ source.column }=$1`, [slug]);
    if (current?.use_case_file_id === fileId && current.use_case_version_id === versionId) return;
    throw new Error('the database row changed while its Files version was being exported');
  }

  async markExportCompleted(packageKey: string, artifactHash: string, fileId: string, versionId: string): Promise<void> {
    const updated = await this.db.query<{ package_key: string }>(`UPDATE use_case_files_export_ledger
      SET anchor_file_id=$3::uuid,anchor_version_id=$4::uuid,completed_at=COALESCE(completed_at,NOW()),updated_at=NOW()
      WHERE package_key=$1 AND artifact_hash=$2 RETURNING package_key`, [packageKey, artifactHash, fileId, versionId]);
    if (!updated.length) throw new Error('the resumable Files export record changed before completion');
  }

  /**
   * Record a newer runtime row exported as a Files draft beside a stale published version. The
   * completed entry names the published anchor version it answers, so restarts skip it until
   * a different version is published; the runtime row is intentionally left unlinked.
   */
  async recordRuntimeDraftExport(packageKey: string, artifactHash: string, fileId: string, publishedVersionId: string): Promise<void> {
    await this.db.query(`INSERT INTO use_case_files_export_ledger(package_key,artifact_hash,anchor_file_id,anchor_version_id,completed_at)
      VALUES($1,$2,$3::uuid,$4::uuid,NOW())
      ON CONFLICT(package_key) DO UPDATE SET artifact_hash=EXCLUDED.artifact_hash,anchor_file_id=EXCLUDED.anchor_file_id,
        anchor_version_id=EXCLUDED.anchor_version_id,completed_at=NOW(),updated_at=NOW()`, [packageKey, artifactHash, fileId, publishedVersionId]);
  }

  async hasIncompleteExport(packageKey: string): Promise<boolean> {
    const row = await this.db.queryOne<{ present: boolean }>(`SELECT TRUE AS present FROM use_case_files_export_ledger
      WHERE package_key=$1 AND completed_at IS NULL`, [packageKey]);
    return row?.present === true;
  }

  async deleteIncompleteExport(packageKey: string): Promise<void> {
    await this.db.query(`DELETE FROM use_case_files_export_ledger WHERE package_key=$1 AND completed_at IS NULL`, [packageKey]);
  }

  async isExportedVersion(packageKey: string, fileId: string, versionId: string): Promise<boolean> {
    const row = await this.db.queryOne<{ present: boolean }>(`SELECT TRUE AS present FROM use_case_files_export_ledger
      WHERE package_key=$1 AND completed_at IS NOT NULL AND anchor_file_id=$2::uuid AND anchor_version_id=$3::uuid`, [packageKey, fileId, versionId]);
    return row?.present === true;
  }

  async listMissingLinkedWorkflows(active: ReadonlySet<string>): Promise<string[]> {
    const activeIds = [...active].filter(key => key.startsWith('workflows/')).map(key => key.slice('workflows/'.length));
    const rows = await this.db.query<{ id: string }>(`SELECT id FROM workflows
      WHERE use_case_file_id IS NOT NULL AND NOT (id=ANY($1::text[])) ORDER BY id`, [activeIds]);
    return rows.map(row => row.id);
  }

  /** Resolve prior package identities for journaled Files ids, including files moved out of Use Cases. */
  async listLinkedPackages(fileIds: readonly string[]): Promise<UseCaseFilesLinkedPackage[]> {
    const validIds = [...new Set(fileIds)].filter(id => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id));
    if (!validIds.length) return [];
    return this.db.query<UseCaseFilesLinkedPackage>(`
      SELECT type,slug FROM (
        SELECT 'agents'::text AS type,slug FROM agent_definitions WHERE use_case_file_id=ANY($1::uuid[])
        UNION ALL SELECT 'skills'::text,slug FROM skill_definitions WHERE use_case_file_id=ANY($1::uuid[])
        UNION ALL SELECT 'workflows'::text,id AS slug FROM workflows WHERE use_case_file_id=ANY($1::uuid[])
        UNION ALL SELECT 'functions'::text,slug FROM function_definitions WHERE use_case_file_id=ANY($1::uuid[])
        UNION ALL SELECT 'recipes'::text,slug FROM recipe_definitions WHERE use_case_file_id=ANY($1::uuid[])
      ) AS linked ORDER BY type,slug`, [validIds]);
  }

  async disableMissing(active: ReadonlySet<string>, retiredAgentSlugs: readonly string[]): Promise<void> {
    const activeSlugs = (prefix: string) => [...active].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
    await this.db.query(`UPDATE agent_definitions SET enabled=FALSE,status='archive',updated_at=NOW()
      WHERE use_case_file_id IS NOT NULL
        AND (slug=ANY($1::text[]) OR NOT (slug=ANY($2::text[])))`,
    [retiredAgentSlugs, activeSlugs('agents/')]);
    await this.db.query(`UPDATE skill_definitions SET enabled=FALSE,deleted_at=COALESCE(deleted_at,NOW()),updated_at=NOW()
      WHERE use_case_file_id IS NOT NULL AND NOT (slug=ANY($1::text[]))`, [activeSlugs('skills/')]);
    await this.db.query(`UPDATE workflows SET enabled=FALSE,status='archive',updated_at=NOW()
      WHERE use_case_file_id IS NOT NULL AND NOT (id=ANY($1::text[]))`, [activeSlugs('workflows/')]);
    for (const [table, type] of [['function_definitions','functions'],['recipe_definitions','recipes']] as const) {
      await this.db.query(`UPDATE ${ table } SET enabled=FALSE,use_case_version_id=NULL,updated_at=NOW()
        WHERE use_case_file_id IS NOT NULL AND NOT (slug=ANY($1::text[]))`, [activeSlugs(`${ type }/`)]);
    }
  }

  /** Disable one Files-owned package without reconciling or touching any sibling packages. */
  async disablePackage(kind: UseCaseExportKind, slug: string): Promise<boolean> {
    let changed: { slug: string }[];
    if (kind === 'agent') {
      changed = await this.db.query<{ slug: string }>(`UPDATE agent_definitions SET enabled=FALSE,status='archive',updated_at=NOW()
        WHERE slug=$1 AND use_case_file_id IS NOT NULL AND (enabled=TRUE OR status <> 'archive') RETURNING slug`, [slug]);
    } else if (kind === 'skill') {
      changed = await this.db.query<{ slug: string }>(`UPDATE skill_definitions SET enabled=FALSE,deleted_at=COALESCE(deleted_at,NOW()),updated_at=NOW()
        WHERE slug=$1 AND use_case_file_id IS NOT NULL AND (enabled=TRUE OR deleted_at IS NULL) RETURNING slug`, [slug]);
    } else if (kind === 'routine') {
      changed = await this.db.query<{ slug: string }>(`UPDATE workflows SET enabled=FALSE,status='archive',updated_at=NOW()
        WHERE id=$1 AND use_case_file_id IS NOT NULL AND (enabled=TRUE OR status <> 'archive') RETURNING id AS slug`, [slug]);
    } else {
      const table = kind === 'function' ? 'function_definitions' : 'recipe_definitions';
      changed = await this.db.query<{ slug: string }>(`UPDATE ${ table } SET enabled=FALSE,use_case_version_id=NULL,updated_at=NOW()
        WHERE slug=$1 AND use_case_file_id IS NOT NULL AND (enabled=TRUE OR use_case_version_id IS NOT NULL) RETURNING slug`, [slug]);
    }
    return changed.length > 0;
  }

  async listActiveMemoryPackSkills(): Promise<string[]> {
    const rows = await this.db.query<{ slug: string }>(`SELECT slug FROM skill_definitions
      WHERE enabled=TRUE AND deleted_at IS NULL AND use_case_version_id IS NOT NULL AND frontmatter->>'memory_pack'='true'`);
    return rows.map(row => row.slug);
  }
}
