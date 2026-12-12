// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  MultiDomainObservationDomain,
  MultiDomainObservationProposal,
  MultiDomainObservationScopeGrant,
} from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationRepositoryError } from './MultiDomainObservationErrors';
import type {
  MultiDomainObservationCheckpoint,
  MultiDomainObservationStoredProposal,
} from './MultiDomainObservationStorageContracts';

/** Parses durable, untrusted JSONB checkpoints into bounded allowlisted DTOs. */
export class MultiDomainObservationCheckpointParser {
  parse(value: unknown): MultiDomainObservationCheckpoint {
    let parsed: unknown;
    try {
      parsed = typeof value === 'string' ? JSON.parse(value) : value;
    } catch {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Observation job checkpoint is malformed', false);
    }
    if (!this.isRecord(parsed)) throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Observation job checkpoint is malformed', false);
    const phase = parsed.phase;
    const nextIndex = parsed.nextIndex;
    if (!Number.isSafeInteger(nextIndex) || (nextIndex as number) < 0) {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Observation job checkpoint index is malformed', false);
    }
    if (phase === 'pending') {
      if (nextIndex !== 0) throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Pending checkpoint cannot have an apply index', false);
      return { phase: 'pending', nextIndex: 0 };
    }
    if (phase !== 'apply' || !Array.isArray(parsed.proposals) || parsed.proposals.length > 128 ||
      typeof parsed.extractorVersion !== 'string' || !parsed.extractorVersion.trim() || parsed.extractorVersion.length > 200 ||
      (nextIndex as number) > parsed.proposals.length) {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Observation apply checkpoint is malformed', false);
    }
    return {
      phase: 'apply',
      nextIndex: nextIndex as number,
      extractorVersion: parsed.extractorVersion,
      proposals: parsed.proposals.map(proposal => this.sanitizeStoredProposal(proposal)),
    };
  }

  private sanitizeStoredProposal(value: unknown): MultiDomainObservationStoredProposal {
    if (!this.isRecord(value) || !this.isRecord(value.proposal)) {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Stored observation proposal is malformed', false);
    }
    const source = value.proposal;
    const domain = source.domain;
    if (!['agent', 'business', 'environment', 'human', 'observation', 'projects', 'skills', 'world'].includes(String(domain))) {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Stored observation domain is invalid', false);
    }
    const scope = this.parseScopeGrant(source.scope);
    const claimSubject = this.boundedText(source.claimSubject, 500);
    const claimPredicate = this.boundedText(source.claimPredicate, 500);
    const context = this.boundedText(source.context, 1_000);
    const provenance = this.boundedText(source.provenance, 1_000);
    const evidenceIds = this.boundedTextList(source.evidenceIds, 128, 500);
    if (!evidenceIds.length || new Set(evidenceIds).size !== evidenceIds.length || typeof source.priority !== 'boolean') {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Stored observation evidence or priority is invalid', false);
    }
    const base = { domain: domain as MultiDomainObservationDomain, scope, claimSubject, claimPredicate, priority: source.priority, context, provenance, evidenceIds };
    let proposal: MultiDomainObservationProposal;
    if (source.disposition === 'support' && source.operation === 'upsert' && typeof source.statement === 'string' && source.targetRevisionId === undefined) {
      proposal = { ...base, disposition: 'support', operation: 'upsert', statement: this.boundedText(source.statement, 2_000) };
    } else if (source.disposition === 'correction' && source.operation === 'upsert' && typeof source.statement === 'string') {
      proposal = {
        ...base,
        disposition: 'correction',
        operation: 'upsert',
        statement: this.boundedText(source.statement, 2_000),
        targetRevisionId: this.uuidText(source.targetRevisionId),
      };
    } else if (source.disposition === 'retirement' && source.operation === 'remove' && source.statement === null) {
      proposal = { ...base, disposition: 'retirement', operation: 'remove', statement: null, targetRevisionId: this.uuidText(source.targetRevisionId) };
    } else {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Stored observation disposition is invalid', false);
    }
    const claimIdentity = this.boundedText(value.claimIdentity, 128);
    if (!/^[a-f0-9]{64}$/i.test(claimIdentity)) throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Stored claim identity is invalid', false);
    const expectedHeadRevision = value.expectedHeadRevision === null ? null : this.uuidText(value.expectedHeadRevision);
    if (proposal.disposition !== 'support' && expectedHeadRevision !== proposal.targetRevisionId) {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Correction/retirement CAS must equal its exact target', false);
    }
    return {
      proposal,
      claimIdentity,
      claimId: this.uuidText(value.claimId),
      revisionId: this.uuidText(value.revisionId),
      expectedHeadRevision,
    };
  }

  parseScopeGrant(value: unknown): MultiDomainObservationScopeGrant {
    if (!this.isRecord(value)) throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Persisted source grant is malformed', false);
    const subjectId = this.boundedText(value.subjectId, 500);
    const agentId = this.boundedText(value.agentId, 500);
    const workspaceId = value.workspaceId === null || value.workspaceId === undefined ? undefined : this.boundedText(value.workspaceId, 500);
    const authEpoch = this.boundedText(value.authEpoch, 500);
    const authorityRef = this.boundedText(value.authorityRef, 500);
    const grantFence = this.boundedText(value.grantFence, 40);
    if (!/^[1-9][0-9]*$/.test(grantFence)) throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Persisted source grant fence is malformed', false);
    return { subjectId, agentId, ...(workspaceId === undefined ? {} : { workspaceId }), authEpoch, authorityRef, grantFence };
  }

  private boundedText(value: unknown, maximum: number): string {
    if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Stored observation field is missing or exceeds its bound', false);
    }
    return value;
  }

  private boundedTextList(value: unknown, maximumCount: number, maximumLength: number): string[] {
    if (!Array.isArray(value) || value.length > maximumCount) {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Stored observation list exceeds its bound', false);
    }
    return value.map(item => this.boundedText(item, maximumLength));
  }

  private uuidText(value: unknown): string {
    const text = this.boundedText(value, 36);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) {
      throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Stored observation identifier is invalid', false);
    }
    return text;
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}
