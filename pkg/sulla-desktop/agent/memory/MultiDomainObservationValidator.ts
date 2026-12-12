// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import type {
  MultiDomainObservationCommittedSource,
  MultiDomainObservationEvidence,
  MultiDomainObservationProposal,
  MultiDomainObservationScopeGrant,
} from './MultiDomainObservationContracts';

export class MultiDomainObservationValidationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MultiDomainObservationValidationError';
  }
}

/** Enforces source eligibility and prevents unverified or assistant/tool text becoming a user assertion. */
export class MultiDomainObservationValidator {
  static readonly MAX_PROPOSALS = 128;
  static readonly MAX_STATEMENT_LENGTH = 2_000;

  validateSource(expectedSourceId: string, source: MultiDomainObservationCommittedSource): void {
    this.requireText(expectedSourceId, 'source_id');
    if (source.sourceId !== expectedSourceId || source.sourceKind !== 'conversation_user_turn') {
      throw new MultiDomainObservationValidationError('source_identity_mismatch', 'Source identity does not match the requested durable source');
    }
    for (const [key, value] of Object.entries(source.eligibility)) {
      if (key === 'intermediateTurn' || key === 'toolOnly' || key === 'retryOnly' || key === 'aborted' || key === 'compactionOnly') {
        if (value !== false) throw new MultiDomainObservationValidationError('source_ineligible', `Source is not eligible: ${ key }`);
      } else if (value !== true) {
        throw new MultiDomainObservationValidationError('source_ineligible', `Source is not eligible: ${ key }`);
      }
    }
    this.requireText(source.threadId, 'thread_id');
    this.requireText(source.turnId, 'turn_id');
    this.requireText(source.actor.id, 'actor_id');
    this.requireText(source.actor.label, 'actor_label');
    if (!this.isCanonicalUtc(source.committedAt)) {
      throw new MultiDomainObservationValidationError('source_time_invalid', 'Committed source time must be canonical UTC ISO-8601');
    }
    if (!source.scopes.length) throw new MultiDomainObservationValidationError('scope_missing', 'A source must carry at least one explicit authorized scope');
    for (const scope of source.scopes) this.validateScopeGrant(scope);
    const scopeKeys = source.scopes.map(scope => `${ scope.subjectId }\u0000${ scope.agentId }\u0000${ scope.workspaceId ?? '' }\u0000${ scope.authEpoch }\u0000${ scope.authorityRef }`);
    if (new Set(scopeKeys).size !== scopeKeys.length) throw new MultiDomainObservationValidationError('scope_duplicate', 'Source scope grants must be unique');
    if (!source.evidence.length) throw new MultiDomainObservationValidationError('evidence_missing', 'A source must carry verified user evidence');
    const evidenceIds = new Set<string>();
    for (const evidence of source.evidence) {
      this.validateEvidence(expectedSourceId, evidence);
      if (evidenceIds.has(evidence.id)) throw new MultiDomainObservationValidationError('evidence_duplicate', 'Source evidence identifiers must be unique');
      evidenceIds.add(evidence.id);
    }
  }

  validateProposals(
    source: MultiDomainObservationCommittedSource,
    proposals: readonly MultiDomainObservationProposal[],
  ): readonly MultiDomainObservationProposal[] {
    if (proposals.length > MultiDomainObservationValidator.MAX_PROPOSALS) {
      throw new MultiDomainObservationValidationError('proposal_limit', 'Extractor returned more than the allowed proposal limit');
    }
    const evidenceById = new Map(source.evidence.map(evidence => [evidence.id, evidence]));
    return proposals.map(proposal => {
      this.validateScopeGrant(proposal.scope);
      if (!source.scopes.some(scope => this.sameScope(scope, proposal.scope))) {
        throw new MultiDomainObservationValidationError('scope_not_authorized', 'Observation scope is not explicitly authorized by its durable source');
      }
      this.requireText(proposal.claimSubject, 'claim_subject');
      this.requireText(proposal.claimPredicate, 'claim_predicate');
      this.requireText(proposal.context, 'context');
      this.requireText(proposal.provenance, 'provenance');
      if (proposal.evidenceIds.length === 0) throw new MultiDomainObservationValidationError('evidence_missing', 'Every observation must cite verified evidence');
      if (new Set(proposal.evidenceIds).size !== proposal.evidenceIds.length) {
        throw new MultiDomainObservationValidationError('evidence_duplicate', 'An observation cannot cite the same evidence identifier more than once');
      }
      for (const evidenceId of proposal.evidenceIds) {
        const evidence = evidenceById.get(evidenceId);
        if (!evidence || evidence.sourceId !== source.sourceId || evidence.originRole !== 'user' || evidence.verified !== true) {
          throw new MultiDomainObservationValidationError('evidence_not_in_source', 'Observation evidence must be verified user evidence belonging to this source');
        }
      }
      if (proposal.operation === 'remove') {
        if (proposal.statement !== null || proposal.assertion !== 'retirement') {
          throw new MultiDomainObservationValidationError('retirement_invalid', 'A tombstone requires a retirement assertion and no statement');
        }
      } else {
        if (proposal.statement === null || proposal.assertion === 'retirement') {
          throw new MultiDomainObservationValidationError('assertion_invalid', 'An upsert requires a fact or inference statement');
        }
        this.validateStandaloneSentence(proposal.statement);
      }
      return { ...proposal, evidenceIds: [...proposal.evidenceIds] };
    });
  }

  validateRevocation(sourceId: string, revocation: { sourceId: string; revocationId: string; actorId: string; reason: string; occurredAt: string }): void {
    if (revocation.sourceId !== sourceId) throw new MultiDomainObservationValidationError('revocation_source_mismatch', 'Revocation does not belong to the requested source');
    this.requireText(revocation.revocationId, 'revocation_id');
    this.requireText(revocation.actorId, 'revocation_actor_id');
    this.requireText(revocation.reason, 'revocation_reason');
    if (!this.isCanonicalUtc(revocation.occurredAt)) throw new MultiDomainObservationValidationError('revocation_time_invalid', 'Revocation time must be canonical UTC ISO-8601');
  }

  private validateEvidence(sourceId: string, evidence: MultiDomainObservationEvidence): void {
    this.requireText(evidence.id, 'evidence_id');
    this.requireText(evidence.reference, 'evidence_reference');
    this.requireText(evidence.content, 'evidence_content');
    if (evidence.sourceId !== sourceId || evidence.originRole !== 'user' || evidence.verified !== true) {
      throw new MultiDomainObservationValidationError('evidence_untrusted', 'Assistant/tool assertions and unverified evidence cannot be written as user observations');
    }
    if (!/^[a-f0-9]{64}$/i.test(evidence.sha256)) {
      throw new MultiDomainObservationValidationError('evidence_hash_invalid', 'Verified evidence must have a SHA-256 digest');
    }
    const contentHash = createHash('sha256').update(evidence.content, 'utf8').digest('hex');
    if (contentHash !== evidence.sha256.toLowerCase()) {
      throw new MultiDomainObservationValidationError('evidence_hash_mismatch', 'Exact evidence content does not match its durable reference digest');
    }
  }

  private validateScopeGrant(scope: MultiDomainObservationScopeGrant): void {
    this.requireText(scope.subjectId, 'scope_subject_id');
    this.requireText(scope.agentId, 'scope_agent_id');
    this.requireText(scope.authEpoch, 'scope_auth_epoch');
    this.requireText(scope.authorityRef, 'scope_authority_ref');
    if (scope.workspaceId !== undefined) this.requireText(scope.workspaceId, 'scope_workspace_id');
  }

  private sameScope(left: MultiDomainObservationScopeGrant, right: MultiDomainObservationScopeGrant): boolean {
    return left.subjectId === right.subjectId && left.agentId === right.agentId &&
      (left.workspaceId ?? '') === (right.workspaceId ?? '') && left.authEpoch === right.authEpoch && left.authorityRef === right.authorityRef;
  }

  private validateStandaloneSentence(value: string): void {
    const sentence = value.trim();
    this.requireText(sentence, 'statement');
    if (sentence.length > MultiDomainObservationValidator.MAX_STATEMENT_LENGTH || /[\r\n\u2028\u2029]/.test(sentence)) {
      throw new MultiDomainObservationValidationError('statement_not_standalone', 'Observation statements must be one bounded standalone sentence');
    }
    if (!/[.!?]["'’”)]?$/.test(sentence) || /[.!?]["'’”)]?\s+\S/.test(sentence.slice(0, -1))) {
      throw new MultiDomainObservationValidationError('statement_not_standalone', 'Observation statements must contain one complete sentence');
    }
  }

  private isCanonicalUtc(value: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value;
  }

  private requireText(value: string, label: string): void {
    if (typeof value !== 'string' || !value.trim()) {
      throw new MultiDomainObservationValidationError('required_text_missing', `${ label } is required`);
    }
  }
}
