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
  static readonly MAX_SCOPES = 32;
  static readonly MAX_STATEMENT_LENGTH = 2_000;
  static readonly MAX_EVIDENCE_IDS = 128;
  static readonly MAX_LABEL_LENGTH = 500;
  static readonly MAX_CONTEXT_LENGTH = 1_000;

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
    if (source.scopes.length > MultiDomainObservationValidator.MAX_SCOPES) {
      throw new MultiDomainObservationValidationError('scope_limit', 'A source exceeds the allowed scope grant bound');
    }
    for (const scope of source.scopes) this.validateScopeGrant(scope);
    const scopeKeys = source.scopes.map(scope => `${ scope.subjectId }\u0000${ scope.agentId }\u0000${ scope.workspaceId ?? '' }\u0000${ scope.authEpoch }\u0000${ scope.authorityRef }\u0000${ scope.grantFence }`);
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
      this.requireBoundedText(proposal.claimSubject, 'claim_subject', MultiDomainObservationValidator.MAX_LABEL_LENGTH);
      this.requireBoundedText(proposal.claimPredicate, 'claim_predicate', MultiDomainObservationValidator.MAX_LABEL_LENGTH);
      this.requireBoundedText(proposal.context, 'context', MultiDomainObservationValidator.MAX_CONTEXT_LENGTH);
      this.requireBoundedText(proposal.provenance, 'provenance', MultiDomainObservationValidator.MAX_CONTEXT_LENGTH);
      if (typeof proposal.priority !== 'boolean' ||
        !['agent', 'business', 'environment', 'human', 'observation', 'projects', 'skills', 'world'].includes(proposal.domain)) {
        throw new MultiDomainObservationValidationError('proposal_invalid', 'Observation domain and priority must be valid');
      }
      if (proposal.evidenceIds.length === 0) throw new MultiDomainObservationValidationError('evidence_missing', 'Every observation must cite verified evidence');
      if (proposal.evidenceIds.length > MultiDomainObservationValidator.MAX_EVIDENCE_IDS) {
        throw new MultiDomainObservationValidationError('evidence_limit', 'Observation evidence exceeds the allowed bound');
      }
      if (new Set(proposal.evidenceIds).size !== proposal.evidenceIds.length) {
        throw new MultiDomainObservationValidationError('evidence_duplicate', 'An observation cannot cite the same evidence identifier more than once');
      }
      for (const evidenceId of proposal.evidenceIds) {
        const evidence = evidenceById.get(evidenceId);
        if (!evidence || evidence.sourceId !== source.sourceId || evidence.originRole !== 'user' || evidence.verified !== true) {
          throw new MultiDomainObservationValidationError('evidence_not_in_source', 'Observation evidence must be verified user evidence belonging to this source');
        }
      }
      if (proposal.disposition === 'retirement') {
        if (proposal.operation !== 'remove' || proposal.statement !== null) {
          throw new MultiDomainObservationValidationError('retirement_invalid', 'A retirement must be a tombstone with no statement');
        }
        this.validateTargetRevision(proposal.targetRevisionId);
      } else if (proposal.disposition === 'correction') {
        if (proposal.operation !== 'upsert' || proposal.statement === null) {
          throw new MultiDomainObservationValidationError('assertion_invalid', 'A correction requires an upsert statement');
        }
        this.validateTargetRevision(proposal.targetRevisionId);
        this.validateStandaloneSentence(proposal.statement);
      } else if (proposal.disposition === 'support') {
        if (proposal.operation !== 'upsert' || proposal.statement === null || proposal.targetRevisionId !== undefined) {
          throw new MultiDomainObservationValidationError('assertion_invalid', 'Support requires an untargeted upsert statement');
        }
        this.validateStandaloneSentence(proposal.statement);
      } else {
        throw new MultiDomainObservationValidationError('assertion_invalid', 'Observation disposition is invalid');
      }
      const scope = {
        subjectId: proposal.scope.subjectId,
        agentId: proposal.scope.agentId,
        ...(proposal.scope.workspaceId === undefined ? {} : { workspaceId: proposal.scope.workspaceId }),
        authEpoch: proposal.scope.authEpoch,
        authorityRef: proposal.scope.authorityRef,
        grantFence: proposal.scope.grantFence,
      };
      const base = {
        domain: proposal.domain,
        scope,
        claimSubject: proposal.claimSubject.trim(),
        claimPredicate: proposal.claimPredicate.trim(),
        priority: proposal.priority === true,
        context: proposal.context.trim(),
        provenance: proposal.provenance.trim(),
        evidenceIds: [...proposal.evidenceIds],
      };
      if (proposal.disposition === 'retirement') {
        return { ...base, disposition: 'retirement', operation: 'remove', statement: null, targetRevisionId: proposal.targetRevisionId };
      }
      if (proposal.disposition === 'correction') {
        return { ...base, disposition: 'correction', operation: 'upsert', statement: proposal.statement, targetRevisionId: proposal.targetRevisionId };
      }
      return { ...base, disposition: 'support', operation: 'upsert', statement: proposal.statement };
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
    this.requireBoundedText(scope.subjectId, 'scope_subject_id', MultiDomainObservationValidator.MAX_LABEL_LENGTH);
    this.requireBoundedText(scope.agentId, 'scope_agent_id', MultiDomainObservationValidator.MAX_LABEL_LENGTH);
    this.requireBoundedText(scope.authEpoch, 'scope_auth_epoch', MultiDomainObservationValidator.MAX_LABEL_LENGTH);
    this.requireBoundedText(scope.authorityRef, 'scope_authority_ref', MultiDomainObservationValidator.MAX_LABEL_LENGTH);
    if (scope.workspaceId !== undefined) this.requireBoundedText(scope.workspaceId, 'scope_workspace_id', MultiDomainObservationValidator.MAX_LABEL_LENGTH);
    if (typeof scope.grantFence !== 'string' || !/^[1-9][0-9]*$/.test(scope.grantFence)) {
      throw new MultiDomainObservationValidationError('scope_fence_invalid', 'Current durable scope grant fence is required');
    }
  }

  private sameScope(left: MultiDomainObservationScopeGrant, right: MultiDomainObservationScopeGrant): boolean {
    return left.subjectId === right.subjectId && left.agentId === right.agentId &&
      (left.workspaceId ?? '') === (right.workspaceId ?? '') && left.authEpoch === right.authEpoch &&
      left.authorityRef === right.authorityRef && left.grantFence === right.grantFence;
  }

  private validateTargetRevision(value: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      throw new MultiDomainObservationValidationError('target_revision_invalid', 'Corrections and retirements must name an exact revision id');
    }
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

  private requireBoundedText(value: string, label: string, limit: number): void {
    this.requireText(value, label);
    if (value.trim().length > limit) {
      throw new MultiDomainObservationValidationError('field_too_long', `${ label } exceeds its allowed bound`);
    }
  }
}
