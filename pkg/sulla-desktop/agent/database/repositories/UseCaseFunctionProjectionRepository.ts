// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient } from '../PostgresClient';
import type { StoredFile } from '../models/MarketplaceArtifactModel';

export interface PublishedFunctionProjection {
  slug: string;
  fileId: string;
  versionId: string;
  name: string;
  description: string;
  manifest: Record<string, any>;
  runtime: string;
  files: Record<string, StoredFile>;
  version: string;
}

interface FunctionProjectionState {
  use_case_file_id: string | null;
  use_case_version_id: string | null;
  enabled: boolean;
  source_kind: string;
  content_matches: boolean;
}

/** Compares the stored function fields with the published Files version. */
export class UseCaseFunctionProjectionRepository {
  constructor(private readonly db: Pick<typeof postgresClient, 'queryOne'> = postgresClient) {}

  async isCurrent(input: PublishedFunctionProjection): Promise<boolean> {
    const row = await this.db.queryOne<FunctionProjectionState>(`
      SELECT use_case_file_id,use_case_version_id,enabled,source_kind,
        use_case_file_id IS NOT DISTINCT FROM $2::uuid
          AND use_case_version_id IS NOT DISTINCT FROM $3::uuid
          AND name IS NOT DISTINCT FROM $4::text
          AND description IS NOT DISTINCT FROM $5::text
          AND manifest IS NOT DISTINCT FROM $6::jsonb
          AND runtime IS NOT DISTINCT FROM $7::text
          AND files IS NOT DISTINCT FROM $8::jsonb
          AND version IS NOT DISTINCT FROM $9::text AS content_matches
      FROM function_definitions WHERE slug=$1`,
    [input.slug, input.fileId, input.versionId, input.name, input.description, JSON.stringify(input.manifest), input.runtime,
      JSON.stringify(input.files), input.version]);

    return row?.enabled === true && row.source_kind === 'user' && row.use_case_file_id === input.fileId &&
      row.use_case_version_id === input.versionId && row.content_matches === true;
  }
}
