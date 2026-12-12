// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PostgresClient } from '../../../database/PostgresClient';
import { up as createMultiDomainObservationStorage } from '../../../database/migrations/0191_create_multi_domain_observation_storage';
import { MultiDomainObservationReadRepository } from '../../../database/repositories/MultiDomainObservationReadRepository';
import { MultiDomainObservationRepository } from '../../../database/repositories/MultiDomainObservationRepository';
import type {
  MultiDomainObservationCommittedSource,
  MultiDomainObservationCommittedSourcePort,
  MultiDomainObservationExtractor,
  MultiDomainObservationProposal,
  MultiDomainObservationSourceRevocation,
} from '../../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationWriter } from '../../../memory/MultiDomainObservationWriter';

const databaseUrl = process.env.SULLA_TEST_DATABASE_URL ?? '';
const dbDescribe = databaseUrl ? describe : process.env.CI ? describe : describe.skip;
const scope = {
  subjectId: 'subject-writer-spec', agentId: 'agent-writer-spec', workspaceId: 'workspace-writer-spec',
  authEpoch: 'auth-writer-spec', authorityRef: 'authority-writer-spec',
};

const source = (id: string, committedAt: string, evidenceSuffix = id): MultiDomainObservationCommittedSource => {
  const content = `Synthetic evidence ${ evidenceSuffix } confirms the project status.`;
  return {
    sourceId: id, sourceKind: 'conversation_user_turn', threadId: `thread-${ id }`, turnId: `turn-${ id }`,
    actor: { id: 'actor-writer-spec', label: 'Synthetic actor' }, scopes: [scope],
    evidence: [{
      id: `evidence-${ evidenceSuffix }`, sourceId: id, reference: `message-${ id }#0:${ content.length }`,
      sha256: createHash('sha256').update(content).digest('hex'), originRole: 'user', verified: true, content,
    }],
    committedAt,
    eligibility: {
      committed: true, successful: true, finalUserTurn: true, analyzableUserInput: true,
      includeObservations: true, workflowExcluded: true, supportSessionExcluded: true,
      intermediateTurn: false, toolOnly: false, retryOnly: false, aborted: false, compactionOnly: false,
    },
  };
};

const proposal = (sourceValue: MultiDomainObservationCommittedSource, statement = 'The synthetic project is ready for verification.'): MultiDomainObservationProposal => ({
  operation: 'upsert', domain: 'projects', scope, claimSubject: 'synthetic project', claimPredicate: 'verification status',
  statement, priority: true, context: 'Synthetic project lifecycle.', assertion: 'fact',
  provenance: 'Synthetic committed user evidence.', evidenceIds: [sourceValue.evidence[0].id],
});

class SyntheticSourcePort implements MultiDomainObservationCommittedSourcePort {
  readonly sources = new Map<string, MultiDomainObservationCommittedSource>();
  readonly revocations = new Map<string, MultiDomainObservationSourceRevocation>();
  async resolveCommittedSuccessfulSource(id: string) { return this.sources.get(id) ?? null }
  async resolveCommittedRevocation(id: string) { return this.revocations.get(id) ?? null }
}

class SyntheticExtractor implements MultiDomainObservationExtractor {
  readonly version = 'synthetic-v1';
  failures = 0;
  constructor(private readonly build: (value: MultiDomainObservationCommittedSource) => readonly MultiDomainObservationProposal[]) {}
  async extract(value: MultiDomainObservationCommittedSource) {
    if (this.failures > 0) { this.failures--; throw new Error('synthetic worker outage') }
    return this.build(value);
  }
}

dbDescribe('MultiDomainObservationWriter with isolated Postgres', () => {
  let fixture: Pool;
  let database: PostgresClient;
  const sources = new SyntheticSourcePort();
  let repository: MultiDomainObservationRepository;
  let reader: MultiDomainObservationReadRepository;

  const fixtureQuery = async<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<T[]> =>
    (await fixture.query(sql, values)).rows as T[];

  beforeAll(async() => {
    fixture = new Pool({ connectionString: databaseUrl });
    const provisioner = await fixture.connect();
    try {
      await provisioner.query('BEGIN');
      await provisioner.query('SET LOCAL search_path=public');
      await provisioner.query(createMultiDomainObservationStorage);
      await provisioner.query('COMMIT');
    } catch (error) {
      await provisioner.query('ROLLBACK');
      throw error;
    } finally { provisioner.release() }

    process.env.SULLA_DATABASE_URL = databaseUrl;
    database = new PostgresClient();
    await database.initialize();
    const preflight = await database.queryOne<{
      current_database: string; current_user: string; current_schema: string;
      sources: string | null; clock: string | null;
    }>(`
      SELECT current_database(), current_user, current_schema(),
        to_regclass('multi_domain_observation_sources')::text AS sources,
        to_regclass('multi_domain_observation_clock')::text AS clock
    `);
    const [fixtureIdentity] = await fixtureQuery<{ current_database: string; current_user: string }>(
      'SELECT current_database(), current_user',
    );
    expect(preflight).toEqual({
      ...fixtureIdentity,
      current_schema: 'public',
      sources: 'multi_domain_observation_sources',
      clock: 'multi_domain_observation_clock',
    });
    repository = new MultiDomainObservationRepository(database);
    reader = new MultiDomainObservationReadRepository(database);
  }, 60_000);

  afterAll(async() => {
    await database.end();
    await fixture.end();
  });

  // Story: Jonathon's durable writer retries the same queued source after a worker failure while lease fencing prevents an expired worker from committing it twice.
  // Asked: 2026-12-11 · Source: C durable writer assignment and approved multi-domain memory acceptance.
  // Catches: a transient extraction failure losing the job, changing its identity, or an old lease remaining valid after reclaim.
  it('retries the same job after worker failure and fences the expired lease', async() => {
    const committed = source('source-retry', '2026-12-11T20:10:00.000Z');
    sources.sources.set(committed.sourceId, committed);
    const extractor = new SyntheticExtractor(value => [proposal(value)]);
    extractor.failures = 1;
    const writer = new MultiDomainObservationWriter(repository, sources, extractor, undefined, () => new Date('2026-12-11T20:20:00.000Z'));
    const queued = await writer.enqueueCommittedSource(committed.sourceId, 'same-ingest-key');

    expect(await writer.processNext('worker-failed')).toMatchObject({ status: 'retry', jobId: queued.jobId });
    await fixtureQuery(`UPDATE multi_domain_observation_jobs SET next_attempt_at=now() - interval '1 second' WHERE job_id=$1`, [queued.jobId]);
    const stale = await repository.claimNext('worker-stale', 60_000);
    expect(stale?.jobId).toBe(queued.jobId);
    await fixtureQuery(`UPDATE multi_domain_observation_jobs SET lease_until=now() - interval '1 second' WHERE job_id=$1`, [queued.jobId]);
    const replacement = await repository.claimNext('worker-replacement', 60_000);

    expect(replacement).toMatchObject({ jobId: queued.jobId, fence: String(Number(stale!.fence) + 1) });
    expect(await repository.renewLease(stale!, 60_000)).toBe(false);
    expect(await repository.fail(stale!, { retryable: true, code: 'stale', retryAt: new Date() })).toBe('lease-lost');
    await repository.fail(replacement!, { retryable: true, code: 'handoff', retryAt: new Date('2000-01-01T00:00:00.000Z') });

    expect(await writer.processNext('worker-retry')).toMatchObject({ status: 'completed', jobId: queued.jobId, applied: 1 });
    expect(await fixtureQuery(`SELECT job_id FROM multi_domain_observation_jobs WHERE source_id=$1`, [committed.sourceId])).toHaveLength(1);
  });

  // Story: Jonathon's durable writer merges repeat delivery of the same evidence instead of creating duplicate facts.
  // Asked: 2026-12-11 · Source: C durable writer assignment and approved multi-domain memory acceptance.
  // Catches: a retry under a new ingest key producing another revision or another visible claim for identical evidence.
  it('merges repeated evidence delivery into one revision and one visible fact', async() => {
    const committed = source('source-repeat', '2026-12-11T20:30:00.000Z');
    sources.sources.set(committed.sourceId, committed);
    const writer = new MultiDomainObservationWriter(repository, sources, new SyntheticExtractor(value => [proposal(value)]));

    await writer.enqueueCommittedSource(committed.sourceId, 'delivery-one');
    expect(await writer.processNext('worker-repeat-one')).toMatchObject({ status: 'completed', applied: 1 });
    await writer.enqueueCommittedSource(committed.sourceId, 'delivery-two');
    expect(await writer.processNext('worker-repeat-two')).toMatchObject({ status: 'no-op', applied: 0, ignored: 1 });

    const revisions = await fixtureQuery(`SELECT revision_id FROM multi_domain_observation_revisions WHERE source_id=$1`, [committed.sourceId]);
    const snapshot = await reader.snapshot(scope);
    expect(revisions).toHaveLength(1);
    expect(snapshot.rows.filter(row => row.source.id === committed.sourceId)).toHaveLength(1);
  });

  // Story: Jonathon's explicit corrections use expected-head compare-and-set so concurrent stale observations cannot overwrite the authoritative revision.
  // Asked: 2026-12-11 · Source: C durable writer assignment and approved multi-domain memory acceptance.
  // Catches: two plans built from the same head both becoming current, losing correction history or duplicating the claim.
  it('allows only one concurrent correction plan to win expected-head CAS', async() => {
    const first = source('source-cas-first', '2026-12-11T20:40:00.000Z');
    const second = source('source-cas-second', '2026-12-11T20:41:00.000Z');
    sources.sources.set(first.sourceId, first);
    sources.sources.set(second.sourceId, second);
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve });
    const extractor = new SyntheticExtractor(asyncSource => {
      arrivals++;
      if (arrivals === 2) release();
      return [proposal(asyncSource, `The synthetic project status came from ${ asyncSource.sourceId }.`)];
    });
    const originalExtract = extractor.extract.bind(extractor);
    extractor.extract = async value => { const result = originalExtract(value); await barrier; return result };
    const writer = new MultiDomainObservationWriter(repository, sources, extractor);
    await writer.enqueueCommittedSource(first.sourceId, 'cas-first');
    await writer.enqueueCommittedSource(second.sourceId, 'cas-second');

    const results = await Promise.all([writer.processNext('worker-cas-one'), writer.processNext('worker-cas-two')]);
    expect(results.map(result => result.applied).sort()).toEqual([0, 1]);
    expect(results.map(result => result.ignored).sort()).toEqual([0, 1]);
    const claims = await fixtureQuery(`SELECT claim_id, head_revision_id FROM multi_domain_observation_claims
      WHERE subject_id=$1 AND agent_id=$2 AND workspace_id=$3 AND auth_epoch=$4 AND domain='projects'`,
    [scope.subjectId, scope.agentId, scope.workspaceId, scope.authEpoch]);
    expect(claims).toHaveLength(1);
    expect(await fixtureQuery(`SELECT revision_id FROM multi_domain_observation_revisions WHERE source_id=ANY($1::text[])`, [[first.sourceId, second.sourceId]])).toHaveLength(1);
  });

  // Story: Jonathon's durable writer merges separate verified evidence for the same fact within one extraction so that retry-safe deduplication does not discard provenance.
  // Asked: 2026-12-11 · Source: C durable writer assignment; independent review finding on same-batch distinct evidence.
  // Catches: two same-identity proposals capturing one expected head, with the second conflicting after the first and losing its evidence link.
  it('retains both evidence IDs from same-batch proposals for one canonical claim', async() => {
    const committed = source('source-batch-evidence', '2026-12-11T20:45:00.000Z', 'batch-one');
    const secondContent = 'Synthetic evidence batch two independently confirms the project status.';
    const secondEvidence = {
      id: 'evidence-batch-two', sourceId: committed.sourceId, reference: `message-${ committed.sourceId }#100:${ secondContent.length }`,
      sha256: createHash('sha256').update(secondContent).digest('hex'), originRole: 'user' as const, verified: true as const, content: secondContent,
    };
    const withBothEvidence: MultiDomainObservationCommittedSource = {
      ...committed, evidence: [...committed.evidence, secondEvidence],
    };
    sources.sources.set(withBothEvidence.sourceId, withBothEvidence);
    const writer = new MultiDomainObservationWriter(repository, sources, new SyntheticExtractor(value => [
      proposal(value),
      { ...proposal(value), evidenceIds: [secondEvidence.id] },
    ]));

    await writer.enqueueCommittedSource(withBothEvidence.sourceId, 'same-batch-distinct-evidence');
    await writer.processNext('worker-batch-evidence');

    const claims = await fixtureQuery<{ claim_id: string }>(`SELECT claim_id::text AS claim_id FROM multi_domain_observation_claims
      WHERE subject_id=$1 AND agent_id=$2 AND workspace_id=$3 AND auth_epoch=$4 AND domain='projects' AND claim_subject='synthetic project'`,
    [scope.subjectId, scope.agentId, scope.workspaceId, scope.authEpoch]);
    expect(claims).toHaveLength(1);
    const evidence = await fixtureQuery<{ evidence_id: string }>(`SELECT evidence_id FROM multi_domain_observation_claim_evidence
      WHERE claim_id=$1::uuid AND source_id=$2 ORDER BY evidence_id`, [claims[0].claim_id, withBothEvidence.sourceId]);
    expect(evidence.map(row => row.evidence_id)).toEqual([committed.evidence[0].id, secondEvidence.id].sort());
    expect((await reader.snapshot(scope)).rows.filter(row => row.id === claims[0].claim_id)).toHaveLength(1);
  });

  // Story: Jonathon's revoked evidence cannot reappear through an earlier delta cursor, while unrelated scopes and nonrevoked observations keep their normal delta behavior.
  // Asked: 2026-12-11 · Source: exact writer fix verification brief for revoked historical upserts.
  // Catches: a delta from before revocation disclosing revoked statement text, or revocation forcing resets outside its trusted scope.
  it('resets a delta containing a now-revoked upsert without changing other scopes', async() => {
    const revoked = source('source-revoked-delta', '2026-12-11T20:46:00.000Z');
    const otherScope = {
      ...scope, subjectId: 'subject-writer-other-scope', authorityRef: 'authority-writer-other-scope',
    };
    const otherBase = source('source-nonrevoked-delta', '2026-12-11T20:47:00.000Z');
    const other: MultiDomainObservationCommittedSource = { ...otherBase, scopes: [otherScope] };
    const revokedStatement = 'Revoked synthetic text must never be disclosed by a historical delta.';
    const otherStatement = 'Nonrevoked synthetic text remains visible in its own scope.';
    sources.sources.set(revoked.sourceId, revoked);
    sources.sources.set(other.sourceId, other);
    const extractor = new SyntheticExtractor(value => [
      { ...proposal(value, value.sourceId === revoked.sourceId ? revokedStatement : otherStatement), scope: value.scopes[0] },
    ]);
    const writer = new MultiDomainObservationWriter(repository, sources, extractor);
    const revokedBefore = await reader.snapshot(scope);
    const otherBefore = await reader.snapshot(otherScope);

    await writer.enqueueCommittedSource(revoked.sourceId, 'revoked-delta-delivery');
    expect(await writer.processNext('worker-revoked-delta')).toMatchObject({ status: 'completed', applied: 1 });
    await writer.enqueueCommittedSource(other.sourceId, 'nonrevoked-delta-delivery');
    expect(await writer.processNext('worker-nonrevoked-delta')).toMatchObject({ status: 'completed', applied: 1 });
    sources.revocations.set(revoked.sourceId, {
      sourceId: revoked.sourceId, revocationId: 'revocation-delta-synthetic', actorId: 'actor-writer-spec',
      reason: 'Synthetic delta source was withdrawn.', occurredAt: '2026-12-11T20:48:00.000Z',
    });
    expect(await writer.revokeCommittedSource(revoked.sourceId)).toEqual({ revoked: true, tombstones: 1 });

    const revokedChanges = await reader.changes(scope, { epoch: revokedBefore.epoch, after: revokedBefore.watermark });
    expect(revokedChanges).toMatchObject({ resetRequired: true, changes: [] });
    expect(JSON.stringify(revokedChanges)).not.toContain(revokedStatement);

    const otherChanges = await reader.changes(otherScope, { epoch: otherBefore.epoch, after: otherBefore.watermark });
    expect(otherChanges).toMatchObject({ resetRequired: false });
    expect(otherChanges.changes).toHaveLength(1);
    expect(otherChanges.changes[0]).toMatchObject({ kind: 'upsert', row: { statement: otherStatement } });
  });

  // Story: Jonathon's revoked source disappears from current visibility before recall ranking can use it.
  // Asked: 2026-12-11 · Source: C durable writer assignment and approved multi-domain memory acceptance.
  // Catches: a revoked source remaining in snapshots or passing the authoritative current-revision check.
  it('removes a revoked source from snapshot and current visibility', async() => {
    const committed = source('source-revoke', '2026-12-11T20:50:00.000Z');
    sources.sources.set(committed.sourceId, committed);
    const writer = new MultiDomainObservationWriter(repository, sources, new SyntheticExtractor(value => [proposal(value)]));
    await writer.enqueueCommittedSource(committed.sourceId, 'revoke-delivery');
    await writer.processNext('worker-revoke');
    const before = await reader.snapshot(scope);
    const row = before.rows.find(item => item.source.id === committed.sourceId)!;
    expect(row).toBeDefined();
    expect(await reader.current(scope, { epoch: before.epoch, revisions: [{ id: row.id, revision: row.revision }] })).toMatchObject({
      resetRequired: false, visible: [{ id: row.id, revision: row.revision }],
    });

    sources.revocations.set(committed.sourceId, {
      sourceId: committed.sourceId, revocationId: 'revocation-synthetic', actorId: 'actor-writer-spec',
      reason: 'Synthetic source was corrected.', occurredAt: '2026-12-11T20:51:00.000Z',
    });
    expect(await writer.revokeCommittedSource(committed.sourceId)).toEqual({ revoked: true, tombstones: 1 });

    expect((await reader.snapshot(scope)).rows.some(item => item.id === row.id)).toBe(false);
    expect(await reader.current(scope, { epoch: before.epoch, revisions: [{ id: row.id, revision: row.revision }] })).toMatchObject({
      resetRequired: false, visible: [],
    });
  });
});
