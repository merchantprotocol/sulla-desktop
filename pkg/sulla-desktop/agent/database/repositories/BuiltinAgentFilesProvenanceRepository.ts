// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BUILTIN_AGENT_RENAMES } from '../../../shared/agentJobNames';
import { postgresClient } from '../PostgresClient';

export interface BuiltinAgentFilesProvenanceSqlClient {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = any>(sql: string, params?: unknown[]): Promise<T | null>;
}

export type BuiltinFilesLinkProvenance =
  | { kind: 'ledger-export' }
  | { kind: 'pre-ledger-export' }
  | { kind: 'files-published' };

interface ExportLedgerRow {
  package_key:       string;
  anchor_file_id:    string | null;
  anchor_version_id: string | null;
  completed_at:      string | Date | null;
}

interface UseCaseFilesStateRow {
  initial_export_completed_at: string | Date | null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPERSEDED_ARTIFACT_HASH = 'builtin-refresh-superseded';

/**
 * Classifies whether an agent row's Sulla Files link (`use_case_file_id` +
 * `use_case_version_id`) came from the automatic Postgres-to-Files export or
 * from an explicit Files publication, and records superseded pre-ledger
 * auto-exports so `SullaUseCaseFiles` does not overwrite a refreshed built-in
 * with its stale exported `agent.json`.
 */
export class BuiltinAgentFilesProvenanceRepository {
  constructor(private readonly db: BuiltinAgentFilesProvenanceSqlClient = postgresClient) {}

  async classifyFilesLink(slug: string, fileId: string, versionId: string): Promise<BuiltinFilesLinkProvenance> {
    const packageKeys = this.agentPackageKeys(slug);
    let ledgerRows: ExportLedgerRow[];
    try {
      ledgerRows = await this.db.query<ExportLedgerRow>(
        `SELECT package_key, anchor_file_id::text AS anchor_file_id, anchor_version_id::text AS anchor_version_id, completed_at
         FROM use_case_files_export_ledger
         WHERE package_key = ANY($1::text[])`,
        [packageKeys],
      );
    } catch (error) {
      if (this.isMissingRelationError(error)) return { kind: 'files-published' };
      throw error;
    }

    if (ledgerRows.some(row => row.completed_at != null && row.anchor_file_id === fileId && row.anchor_version_id === versionId)) {
      return { kind: 'ledger-export' };
    }
    // Any other ledger row (incomplete export or a different anchor file/version) means the
    // link is either mid-export or a newer Files publication after the initial export.
    if (ledgerRows.length > 0) return { kind: 'files-published' };

    // Pre-0186 installs completed initialExport() before use_case_files_export_ledger existed.
    let state: UseCaseFilesStateRow | null;
    try {
      state = await this.db.queryOne<UseCaseFilesStateRow>(
        'SELECT initial_export_completed_at FROM use_case_files_state WHERE singleton = TRUE',
        [],
      );
    } catch (error) {
      if (this.isMissingRelationError(error)) return { kind: 'files-published' };
      throw error;
    }

    return state?.initial_export_completed_at ? { kind: 'pre-ledger-export' } : { kind: 'files-published' };
  }

  /**
   * Record a superseded pre-0186 auto-export in `use_case_files_export_ledger` so
   * `SullaUseCaseFiles.projectPublishedRuntimePackages` skips the stale exported
   * version via `isExportedVersion`, while any newer published Files version still
   * activates normally.
   */
  async recordSupersededExport(slug: string, fileId: string, versionId: string): Promise<void> {
    if (!UUID_PATTERN.test(fileId) || !UUID_PATTERN.test(versionId)) return;
    for (const packageKey of this.agentPackageKeys(slug)) {
      try {
        await this.db.query(
          `INSERT INTO use_case_files_export_ledger (package_key, artifact_hash, anchor_file_id, anchor_version_id, completed_at)
           VALUES ($1, $2, $3::uuid, $4::uuid, NOW())
           ON CONFLICT (package_key) DO NOTHING`,
          [packageKey, SUPERSEDED_ARTIFACT_HASH, fileId, versionId],
        );
      } catch (error) {
        if (this.isMissingRelationError(error)) return;
        throw error;
      }
    }
  }

  /**
   * Read the unnormalized database row so `BuiltinAgentHasher.matchesLegacyRawHash`
   * can verify a pre-`sha256-v2:` row before `AgentModelCategoryPolicy` rewrites
   * `provider`, `model`, `model_slot`, `model_priority`, and `config.modelChoice`.
   */
  async findRawDefinitionById(id: string): Promise<Record<string, unknown> | null> {
    return this.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM agent_definitions WHERE id = $1 LIMIT 1',
      [id],
    );
  }

  agentPackageKeys(slug: string): string[] {
    const keys = new Set<string>([`agents/${ slug }`]);
    const rename = BUILTIN_AGENT_RENAMES.find(([previous, canonical]) => previous === slug || canonical === slug);
    if (rename) {
      keys.add(`agents/${ rename[0] }`);
      keys.add(`agents/${ rename[1] }`);
    }
    return [...keys];
  }

  private isMissingRelationError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const candidate = error as { code?: unknown; message?: unknown };
    if (candidate.code === '42P01') return true;
    const message = typeof candidate.message === 'string' ? candidate.message : '';
    return /relation ["']?(?:use_case_files_export_ledger|use_case_files_state)["']? does not exist/i.test(message);
  }
}
