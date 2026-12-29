// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { newerBuiltinAgentSlug } from '../../shared/agentJobNames';
import {
  BuiltinAgentFilesProvenanceRepository,
  type BuiltinFilesLinkProvenance,
} from '../database/repositories/BuiltinAgentFilesProvenanceRepository';
import { AgentAwarenessDefaults } from '../services/AgentAwarenessDefaults';
import {
  BuiltinAgentHasher,
  matchesKnownLegacyRoutingPrompt,
  type BuiltinManagedContent,
  type GitIdentity,
} from './index';

import type { AgentDefinition } from '../database/models/AgentDefinitionModel';

export interface BuiltinRefreshResolution {
  /** True when the row's Files link came from an auto-export rather than an explicit Files publish. */
  filesLinkIsShippedExport:    boolean;
  /** True when a refreshed row needs a ledger entry so SullaUseCaseFiles skips its stale pre-0186 export. */
  needsSupersededExportRecord: boolean;
  /** True when a legacy 'sha256:' row's unnormalized content matches its stored hash or a known predecessor. */
  matchesUntouchedLegacySeed:  boolean;
}

/**
 * Resolves whether an installed built-in row is genuinely customized by the human
 * (via editor, SQL, or an explicit Sulla Files publication) or is an untouched
 * shipped built-in that should refresh to match `builtin-agents.json`.
 */
export class BuiltinAgentRefreshPolicy {
  constructor(
    private readonly provenance: BuiltinAgentFilesProvenanceRepository = new BuiltinAgentFilesProvenanceRepository(),
  ) {}

  async resolve(
    row: AgentDefinition | null,
    content: BuiltinManagedContent,
    home: string,
    git: GitIdentity,
  ): Promise<BuiltinRefreshResolution> {
    if (!row || !row.is_builtin) {
      return { filesLinkIsShippedExport: false, needsSupersededExportRecord: false, matchesUntouchedLegacySeed: false };
    }

    let filesLinkIsShippedExport = false;
    let needsSupersededExportRecord = false;
    if (row.use_case_file_id && row.use_case_version_id) {
      if (row.user_edited === true) {
        return { filesLinkIsShippedExport: false, needsSupersededExportRecord: false, matchesUntouchedLegacySeed: false };
      }
      const link: BuiltinFilesLinkProvenance = await this.provenance.classifyFilesLink(
        row.slug,
        row.use_case_file_id,
        row.use_case_version_id,
      );
      if (link.kind === 'files-published') {
        return { filesLinkIsShippedExport: false, needsSupersededExportRecord: false, matchesUntouchedLegacySeed: false };
      }
      filesLinkIsShippedExport = true;
      needsSupersededExportRecord = link.kind === 'pre-ledger-export';
    }

    let matchesUntouchedLegacySeed = false;
    if (
      row.user_edited !== true
      && row.builtin_hash?.startsWith('sha256:')
      && this.hasUnmodifiedLegacyAgentAwareness(row, content)
      && BuiltinAgentHasher.hashManagedContent(row) !== BuiltinAgentHasher.hashManagedContent(content)
    ) {
      if (matchesKnownLegacyRoutingPrompt(row, home, git)) {
        matchesUntouchedLegacySeed = true;
      } else {
        const raw = await this.provenance.findRawDefinitionById(row.id);
        matchesUntouchedLegacySeed = BuiltinAgentHasher.matchesLegacyRawHash(raw, row.builtin_hash);
      }
    }

    return { filesLinkIsShippedExport, needsSupersededExportRecord, matchesUntouchedLegacySeed };
  }

  async recordSupersededExportIfNeeded(row: AgentDefinition, resolution: BuiltinRefreshResolution): Promise<void> {
    if (!resolution.needsSupersededExportRecord || !row.use_case_file_id || !row.use_case_version_id) return;
    await this.provenance.recordSupersededExport(row.slug, row.use_case_file_id, row.use_case_version_id);
  }

  /**
   * Legacy `sha256:` hashes (`LEGACY_V1_FIELDS`) predate `agent_awareness` and do
   * not cover it. Require `row.agent_awareness` to still equal the current bundle
   * value or the default that migration `0172_agent_awareness_setting.ts` seeded
   * for this built-in slug (`DEFAULT TRUE`, with `DEFAULT_OFF_AGENT_SLUGS` and
   * their legacy rename aliases backfilled to `FALSE`); otherwise treat the row
   * as human-edited and keep it.
   */
  private hasUnmodifiedLegacyAgentAwareness(row: AgentDefinition, content: BuiltinManagedContent): boolean {
    const canonicalSlug = newerBuiltinAgentSlug(row.slug) ?? row.slug;
    const seededDefault = AgentAwarenessDefaults.defaultAgentAwareness({
      slug:       canonicalSlug,
      is_builtin: row.is_builtin,
      config:     row.config,
    });
    return row.agent_awareness === content.agent_awareness || row.agent_awareness === seededDefault;
  }
}
