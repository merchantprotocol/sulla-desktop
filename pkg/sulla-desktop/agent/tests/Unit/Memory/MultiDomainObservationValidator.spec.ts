// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type {
  MultiDomainObservationCommittedSource,
  MultiDomainObservationDomain,
  MultiDomainObservationProposal,
  MultiDomainObservationScopeGrant,
} from '../../../memory/MultiDomainObservationContracts';
import {
  MultiDomainObservationValidationError,
  MultiDomainObservationValidator,
} from '../../../memory/MultiDomainObservationValidator';

const scope: MultiDomainObservationScopeGrant = {
  subjectId: 'subject-synthetic',
  agentId: 'agent-synthetic',
  workspaceId: 'workspace-synthetic',
  authEpoch: 'auth-epoch-synthetic',
  authorityRef: 'authority-synthetic',
};

const evidenceContent = 'The synthetic operator prefers concise status updates.';
const source = (overrides: Partial<MultiDomainObservationCommittedSource> = {}): MultiDomainObservationCommittedSource => ({
  sourceId: 'source-synthetic',
  sourceKind: 'conversation_user_turn',
  threadId: 'thread-synthetic',
  turnId: 'turn-synthetic',
  actor: { id: 'actor-synthetic', label: 'Synthetic operator' },
  scopes: [scope],
  evidence: [{
    id: 'evidence-synthetic',
    sourceId: 'source-synthetic',
    reference: 'message-synthetic#0:57',
    sha256: createHash('sha256').update(evidenceContent).digest('hex'),
    originRole: 'user',
    verified: true,
    content: evidenceContent,
  }],
  committedAt: '2026-12-11T20:00:00.000Z',
  eligibility: {
    committed: true,
    successful: true,
    finalUserTurn: true,
    analyzableUserInput: true,
    includeObservations: true,
    workflowExcluded: true,
    supportSessionExcluded: true,
    intermediateTurn: false,
    toolOnly: false,
    retryOnly: false,
    aborted: false,
    compactionOnly: false,
  },
  ...overrides,
});

const proposal = (
  domain: MultiDomainObservationDomain = 'human',
  overrides: Partial<MultiDomainObservationProposal> = {},
): MultiDomainObservationProposal => ({
  operation: 'upsert',
  domain,
  scope,
  claimSubject: 'synthetic operator',
  claimPredicate: 'prefers response style',
  statement: 'The synthetic operator prefers concise status updates.',
  priority: false,
  context: 'Response formatting preference.',
  assertion: 'fact',
  provenance: 'Synthetic committed user turn.',
  evidenceIds: ['evidence-synthetic'],
  ...overrides,
});

const expectCode = (action: () => unknown, code: string) => {
  try {
    action();
    throw new Error(`Expected validation error ${ code }`);
  } catch (error) {
    expect(error).toBeInstanceOf(MultiDomainObservationValidationError);
    expect((error as MultiDomainObservationValidationError).code).toBe(code);
  }
};

describe('MultiDomainObservationValidator durable writer boundary', () => {
  // Story: Jonathon can store eligible observations in each of the eight memory domains so that the restored writer does not silently omit a domain.
  // Asked: 2026-12-11 · Source: C durable writer assignment and approved multi-domain memory feature brief.
  // Catches: a supported domain being rejected or its proposal being changed at the writer boundary.
  it('accepts standalone proposals for all eight requested domains', () => {
    const domains: MultiDomainObservationDomain[] = [
      'agent', 'business', 'environment', 'human', 'observation', 'projects', 'skills', 'world',
    ];
    const validator = new MultiDomainObservationValidator();
    const committed = source();

    validator.validateSource(committed.sourceId, committed);
    const accepted = validator.validateProposals(committed, domains.map(domain => proposal(domain)));

    expect(accepted.map(item => item.domain)).toEqual(domains);
  });

  // Story: Jonathon's durable memory only learns from committed successful final user turns so that aborted, failed, tool, retry, workflow, or support input cannot become trusted memory.
  // Asked: 2026-12-11 · Source: C durable writer assignment and approved multi-domain memory feature brief.
  // Catches: an uncommitted or failed source passing the public validator.
  it.each([
    ['committed', false],
    ['successful', false],
    ['finalUserTurn', false],
    ['aborted', true],
    ['toolOnly', true],
  ] as const)('rejects an ineligible source when %s is %s', (field, value) => {
    const committed = source({ eligibility: { ...source().eligibility, [field]: value } });
    expectCode(() => new MultiDomainObservationValidator().validateSource(committed.sourceId, committed), 'source_ineligible');
  });

  // Story: Jonathon's durable memory preserves exact trusted provenance so that foreign source identity or evidence cannot be attributed to his committed turn.
  // Asked: 2026-12-11 · Source: C durable writer assignment and approved multi-domain memory feature brief.
  // Catches: source substitution or evidence from another source being accepted.
  it('rejects foreign source identity and foreign evidence', () => {
    const validator = new MultiDomainObservationValidator();
    expectCode(() => validator.validateSource('different-source', source()), 'source_identity_mismatch');

    const committed = source();
    expectCode(
      () => validator.validateProposals(committed, [proposal('human', { evidenceIds: ['evidence-from-elsewhere'] })]),
      'evidence_not_in_source',
    );
  });

  // Story: Jonathon's durable memory remains isolated to authority-backed subject, agent, workspace, and auth epoch scopes so that model-proposed scope changes cannot leak data.
  // Asked: 2026-12-11 · Source: C durable writer assignment and approved multi-domain memory feature brief.
  // Catches: an extractor proposal escaping the durable source's explicit scope grant.
  it('rejects a proposal outside the committed source scope', () => {
    const committed = source();
    expectCode(
      () => new MultiDomainObservationValidator().validateProposals(committed, [proposal('projects', {
        scope: { ...scope, subjectId: 'foreign-subject' },
      })]),
      'scope_not_authorized',
    );
  });

  // Story: Jonathon can distinguish remembered facts from inferences and explicit retirements so that uncertain conclusions are not presented as facts and corrections can remove an old head.
  // Asked: 2026-12-11 · Source: C durable writer assignment and approved multi-domain memory feature brief.
  // Catches: fact/inference labels being collapsed or a retirement carrying a fabricated replacement statement.
  it('preserves fact and inference assertions and requires a statement-free retirement', () => {
    const committed = source();
    const accepted = new MultiDomainObservationValidator().validateProposals(committed, [
      proposal('human', { assertion: 'fact' }),
      proposal('world', { assertion: 'inference', statement: 'The synthetic launch may occur after verification.' }),
      proposal('projects', { operation: 'remove', assertion: 'retirement', statement: null }),
    ]);

    expect(accepted.map(item => item.assertion)).toEqual(['fact', 'inference', 'retirement']);
    expectCode(
      () => new MultiDomainObservationValidator().validateProposals(committed, [proposal('human', {
        operation: 'remove', assertion: 'retirement', statement: 'An old fact remains visible.',
      })]),
      'retirement_invalid',
    );
  });

  // Story: Jonathon can revoke a committed source without affecting another source so that stale or withdrawn evidence stops being authoritative.
  // Asked: 2026-12-11 · Source: C durable writer assignment and approved multi-domain memory feature brief.
  // Catches: a revocation for a foreign source or with a non-canonical event time being accepted.
  it('validates revocation identity and canonical occurrence time', () => {
    const validator = new MultiDomainObservationValidator();
    validator.validateRevocation('source-synthetic', {
      sourceId: 'source-synthetic',
      revocationId: 'revocation-synthetic',
      actorId: 'actor-synthetic',
      reason: 'Synthetic correction.',
      occurredAt: '2026-12-11T20:01:00.000Z',
    });

    expectCode(() => validator.validateRevocation('source-synthetic', {
      sourceId: 'foreign-source', revocationId: 'revocation-synthetic', actorId: 'actor-synthetic',
      reason: 'Synthetic correction.', occurredAt: '2026-12-11T20:01:00.000Z',
    }), 'revocation_source_mismatch');
    expectCode(() => validator.validateRevocation('source-synthetic', {
      sourceId: 'source-synthetic', revocationId: 'revocation-synthetic', actorId: 'actor-synthetic',
      reason: 'Synthetic correction.', occurredAt: '2026-12-11T20:01:00Z',
    }), 'revocation_time_invalid');
  });
});
