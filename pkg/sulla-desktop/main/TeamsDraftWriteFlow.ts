// SPDX-License-Identifier: GPL-2.0-or-later

import type { TeamsDraftReceipt, TeamsDraftWrite } from '../shared/teamsEdit';
import type { TeamsAgentDraftWriter } from './TeamsAgentDraftWriter';

interface IndexedAgent {
  slug: string;
  status: string;
  source_kind: string;
  use_case_file_id?: string | null;
  use_case_version_id?: string | null;
}

/** The renderer can propose changes, but only the indexed, owner-managed manifest is writable. */
export class TeamsDraftWriteFlow {
  constructor(
    private readonly findAgent: (slug: string) => Promise<IndexedAgent | null>,
    private readonly canManage: (fileId: string) => Promise<boolean>,
    private readonly writer: Pick<TeamsAgentDraftWriter, 'write'>,
    private readonly draftFailure: (error: unknown) => TeamsDraftReceipt,
  ) {}

  async write(input: TeamsDraftWrite): Promise<TeamsDraftReceipt> {
    const failed = (message: string): TeamsDraftReceipt => ({ status: 'failed', message, retryable: false });
    if (!input || typeof input.slug !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(input.slug)
        || !input.head?.publishedVersionId || input.head.expectedVersionId !== input.head.publishedVersionId
        || !input.changes || (input.changes.enabled !== undefined && input.changes.enabled !== true)
        || (input.changes.canCall !== undefined && (!Array.isArray(input.changes.canCall)
          || !input.changes.canCall.length || input.changes.canCall.includes('*')))) {
      return failed('Invalid Teams draft edit.');
    }
    try {
      const row = await this.findAgent(input.slug);
      if (!row?.use_case_file_id || row.slug !== input.slug || row.source_kind !== 'local' || row.status === 'archive') {
        return failed('This agent has no active Files manifest to edit.');
      }
      if (row.use_case_version_id !== input.head.publishedVersionId) return failed('The agent publication changed. Reload Teams before editing.');
      if (!await this.canManage(row.use_case_file_id)) return failed('You do not have permission to manage this Teams manifest.');
      return await this.writer.write({
        source: { slug: row.slug, fileId: row.use_case_file_id, publishedVersionId: row.use_case_version_id },
        expectedVersionId: input.head.expectedVersionId,
        idempotencyKey: input.idempotencyKey,
        changes: input.changes,
      });
    } catch (error) {
      return this.draftFailure(error);
    }
  }
}
