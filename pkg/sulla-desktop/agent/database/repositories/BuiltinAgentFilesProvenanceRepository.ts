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

/**
 * Result of inspecting a built-in row's Files link against
 * `use_case_files_export_ledger`. Returning `ledger-export` or
 * `pre-ledger-export` only means the ledger has not proven the link to be a
 * newer post-ledger Files publication; `builtin_hash` mismatch (and
 * `user_edited`) in the seeder/refresh policy is the real guard against
 * overwriting human Files publications, not the `ledger-export` label.
 */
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
 * Inspects an agent row's Sulla Files link (`use_case_file_id` +
 * `use_case_version_id`) against `use_case_files_export_ledger`, and records
 * superseded pre-ledger auto-exports so `SullaUseCaseFiles` does not overwrite
 * a refreshed built-in with its stale exported `agent.json`.
 *
 * `builtin_hash` mismatch (and `user_edited`) in `seedBuiltinAgents` /
 * `BuiltinAgentRefreshPolicy` — not the `ledger-export` or `pre-ledger-export`
 * classification returned here — is the real guard against overwriting human
 * Files publications.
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

    // Matching a completed ledger anchor means the link is not a newer post-ledger Files
    // publication. The real guard against overwriting human Files publications or edits is
    // builtin_hash mismatch (and user_edited) downstream, not this `ledger-export` label.
    if (ledgerRows.some(row => row.completed_at != null && row.anchor_file_id === fileId && row.anchor_version_id === versionId)) {
      return { kind: 'ledger-export' };
    }
    // Any other ledger row (incomplete export or a different anchor file/version) means the
    // link is either mid-export or a newer Files publication after the initial export.
    if (ledgerRows.length > 0) return { kind: 'files-published' };

    // Pre-0186 installs completed initialExport() before use_case_files_export_ledger existed,
    // so the ledger cannot distinguish an untouched auto-export from a pre-0186 human Files
    // publication. Returning `pre-ledger-export` only permits hash verification downstream,
    // where builtin_hash mismatch (and user_edited) is the real guard against overwriting
    // human Files publications.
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
   * Atomically record a superseded pre-0186 auto-export in
   * `use_case_files_export_ledger` across all alias package keys for `slug` so
   * `SullaUseCaseFiles.projectPublishedRuntimePackages` skips the stale exported
   * version via `isExportedVersion`, while any newer published Files version still
   * activates normally.
   */
  async recordSupersededExport(slug: string, fileId: string, versionId: string): Promise<void> {
    if (!UUID_PATTERN.test(fileId) || !UUID_PATTERN.test(versionId)) return;
    const packageKeys = this.agentPackageKeys(slug);
    const params: unknown[] = [packageKeys[0], SUPERSEDED_ARTIFACT_HASH, fileId, versionId, ...packageKeys.slice(1)];
    const values = packageKeys
      .map((_, index) => `($${ index === 0 ? 1 : index + 4 }, $2, $3::uuid, $4::uuid, NOW())`)
      .join(', ');
    try {
      await this.db.query(
        `INSERT INTO use_case_files_export_ledger (package_key, artifact_hash, anchor_file_id, anchor_version_id, completed_at)
         VALUES ${ values }
         ON CONFLICT (package_key) DO NOTHING`,
        params,
      );
    } catch (error) {
      if (this.isMissingRelationError(error)) return;
      throw error;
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
