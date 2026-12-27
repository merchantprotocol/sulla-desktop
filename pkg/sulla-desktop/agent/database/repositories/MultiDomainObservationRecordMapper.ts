// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  MultiDomainObservationDomain,
  MultiDomainObservationLevel,
  MultiDomainObservationProvenance,
  MultiDomainObservationRecord,
  MultiDomainObservationStatus,
} from '../../memory/MultiDomainObservationContracts';

export interface MultiDomainObservationRecordRow {
  observation_id: string;
  revision_id: string;
  revision_number: number;
  is_current: boolean;
  domain: MultiDomainObservationDomain;
  scope: 'global';
  status: MultiDomainObservationStatus;
  content: string;
  level: MultiDomainObservationLevel;
  basis: string | null;
  source_thread_id: string | null;
  source_conversation_id: string | null;
  source_agent_id: string | null;
  source_channel_id: string | null;
  from_seq: string | null;
  to_seq: string | null;
  evidence: string | null;
  evidence_count: number;
  supersedes_revision_id: string | null;
  written_by: string;
  created_at: Date | string;
}

/** Owns the one SELECT shape for a revision joined to its observation, and maps rows to records. */
export class MultiDomainObservationRecordMapper {
  /** Callers append WHERE/ORDER/LIMIT. Aliases: r = revision, o = observation. */
  readonly select = `
    SELECT r.observation_id::text AS observation_id, r.revision_id::text AS revision_id, r.revision_number,
           r.is_current, r.domain, r.scope, o.status, r.content, r.level, r.basis,
           r.source_thread_id, r.source_conversation_id, r.source_agent_id, r.source_channel_id,
           r.from_seq::text AS from_seq, r.to_seq::text AS to_seq, r.evidence,
           (CASE WHEN r.source_conversation_id IS NULL THEN 0 ELSE 1 END)
             + (SELECT count(*) FROM multi_domain_observation_evidence e WHERE e.observation_id = r.observation_id)::int AS evidence_count,
           r.supersedes_revision_id::text AS supersedes_revision_id, r.written_by, r.created_at
      FROM multi_domain_observation_revisions r
      JOIN multi_domain_observations o ON o.observation_id = r.observation_id`;

  toRecord(row: MultiDomainObservationRecordRow): MultiDomainObservationRecord {
    const provenance = this.mapProvenance(row);
    return {
      observationId:        row.observation_id,
      revisionId:           row.revision_id,
      revisionNumber:       Number(row.revision_number),
      isCurrent:            row.is_current === true,
      domain:               row.domain,
      scope:                row.scope,
      status:               row.status,
      content:              row.content,
      level:                row.level,
      basis:                row.basis,
      provenance,
      source:               provenance
        ? { kind: 'conversation', conversationId: provenance.sourceConversationId }
        : { kind: 'manual' },
      evidenceCount:        Number(row.evidence_count),
      supersedesRevisionId: row.supersedes_revision_id,
      writtenBy:            row.written_by,
      createdAt:            new Date(row.created_at).toISOString(),
    };
  }

  private mapProvenance(row: MultiDomainObservationRecordRow): MultiDomainObservationProvenance | null {
    if (
      row.source_conversation_id === null
      || row.source_thread_id === null
      || row.from_seq === null
      || row.to_seq === null
      || row.evidence === null
    ) {
      return null;
    }
    return {
      sourceThreadId:       row.source_thread_id,
      sourceConversationId: row.source_conversation_id,
      ...(row.source_agent_id ? { sourceAgentId: row.source_agent_id } : {}),
      ...(row.source_channel_id ? { sourceChannelId: row.source_channel_id } : {}),
      fromSeq:              String(row.from_seq),
      toSeq:                String(row.to_seq),
      evidence:             row.evidence,
    };
  }
}
