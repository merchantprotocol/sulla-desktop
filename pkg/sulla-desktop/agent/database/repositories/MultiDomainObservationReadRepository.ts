// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { postgresClient } from '../PostgresClient';
import type {
  MultiDomainObservationInstallerListInput,
  MultiDomainObservationListInput,
  MultiDomainObservationRecord,
  MultiDomainObservationSearchInput,
} from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationRecordMapper, type MultiDomainObservationRecordRow } from './MultiDomainObservationRecordMapper';
import { SeededDomainObservationRepository } from './SeededDomainObservationRepository';

export interface MultiDomainObservationQueryDatabase {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
}

/** Read-only domain-memory lookups. Current revisions of active observations unless asked otherwise. */
export class MultiDomainObservationReadRepository {
  constructor(
    private readonly database: MultiDomainObservationQueryDatabase = postgresClient,
    private readonly mapper = new MultiDomainObservationRecordMapper(),
  ) {}

  /** Every word must appear in the sentence (case-insensitive), or the query is an exact observation/revision id. */
  async search(input: MultiDomainObservationSearchInput): Promise<MultiDomainObservationRecord[]> {
    const patterns = input.query.split(/\s+/).filter(Boolean)
      .map(word => `%${ word.replace(/[\\%_]/g, match => `\\${ match }`) }%`);
    const rows = await this.database.query<MultiDomainObservationRecordRow>(`${ this.mapper.select }
      WHERE r.domain = ANY($1::text[]) AND r.scope = 'global'
        AND ($2::boolean OR r.is_current)
        AND ($3::boolean OR o.status = 'active')
        AND (r.content ILIKE ALL($4::text[]) OR r.observation_id::text = $5 OR r.revision_id::text = $5)
      ORDER BY r.is_current DESC, o.updated_at DESC, r.revision_number DESC
      LIMIT $6`,
    [[...input.domains], input.includeHistory, input.includeArchived, patterns, input.query.toLowerCase(), input.limit]);
    return rows.map(row => this.mapper.toRecord(row));
  }

  /** Newest-updated first; current revisions only. */
  async list(input: MultiDomainObservationListInput): Promise<MultiDomainObservationRecord[]> {
    const rows = await this.database.query<MultiDomainObservationRecordRow>(`${ this.mapper.select }
      WHERE r.domain = ANY($1::text[]) AND r.scope = 'global' AND r.is_current
        AND ($2::boolean OR o.status = 'active')
        AND ($3::text IS NULL OR r.level = $3)
        AND ($4::text IS NULL OR r.source_conversation_id = $4)
        AND (NOT $7::boolean OR NOT ${ SeededDomainObservationRepository.INSTALLER_REVISION_SQL })
      ORDER BY o.updated_at DESC, r.observation_id
      LIMIT $5 OFFSET $6`,
    [[...input.domains], input.includeArchived, input.level ?? null, input.sourceConversationId ?? null, input.limit, input.offset,
      input.excludeInstallerRows === true]);
    return rows.map(row => this.mapper.toRecord(row));
  }

  /**
   * Active current revisions the memory seed or a memory pack authored (see SeededDomainObservationRepository),
   * newest-updated first. Uses the current-revision domain index; the installer predicate filters within it.
   */
  async listInstallerAuthored(input: MultiDomainObservationInstallerListInput): Promise<MultiDomainObservationRecord[]> {
    const rows = await this.database.query<MultiDomainObservationRecordRow>(`${ this.mapper.select }
      WHERE r.domain = ANY($1::text[]) AND r.scope = 'global' AND r.is_current AND o.status = 'active'
        AND ${ SeededDomainObservationRepository.INSTALLER_REVISION_SQL }
      ORDER BY o.updated_at DESC, r.observation_id
      LIMIT $2`,
    [[...input.domains], input.limit]);
    return rows.map(row => this.mapper.toRecord(row));
  }

  /** Every revision of one observation, oldest first. */
  async history(observationId: string): Promise<MultiDomainObservationRecord[]> {
    const rows = await this.database.query<MultiDomainObservationRecordRow>(`${ this.mapper.select }
      WHERE r.observation_id = $1::uuid
      ORDER BY r.revision_number ASC`, [observationId]);
    return rows.map(row => this.mapper.toRecord(row));
  }
}
